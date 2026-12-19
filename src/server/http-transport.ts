import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { isLoopback } from '../types/config.js';
import type { OnePanelMcpServer } from './mcp-server.js';

const digest = (text: string) => createHash('sha256').update(text).digest();

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function localRequest(req: IncomingMessage) {
  const host = /^(\[::1\]|localhost|[0-9.]+)(?::(\d{1,5}))?$/i.exec(req.headers.host ?? '');
  if (!host || !isLoopback(host[1]!) || Number(host[2]) > 65535) return false;
  if (!req.headers.origin) return true;
  try {
    const origin = new URL(req.headers.origin);
    return ['http:', 'https:'].includes(origin.protocol) && isLoopback(origin.hostname);
  } catch { return false; }
}

interface HttpSession {
  transport: NodeStreamableHTTPServerTransport;
  lastActiveAt: number;
  activePosts: number;
}

export async function startHttpTransport(app: OnePanelMcpServer, {
  sessionIdleTimeoutMs = 30 * 60_000, maxSessions = 256,
} = {}) {
  if (![sessionIdleTimeoutMs, maxSessions].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('HTTP 会话空闲超时及会话上限必须为正整数');
  }
  const { host, port, path, auth_token, allow_remote_http, stateless } = app.config.server;
  const local = isLoopback(host);
  if (!local && (!allow_remote_http || !auth_token)) throw new Error('非回环监听必须开启 allow_remote_http 并设置 auth_token');
  const expected = auth_token && digest('Bearer ' + auth_token);
  const sessions = new Map<string, HttpSession>();
  const connections = new Set<NodeStreamableHTTPServerTransport>();

  function expireIdle() {
    const cutoff = Date.now() - sessionIdleTimeoutMs;
    for (const [id, session] of sessions) {
      if (session.activePosts || session.lastActiveAt > cutoff) continue;
      sessions.delete(id);
      void session.transport.close().catch(() => app.logger.warn('空闲会话关闭失败'));
    }
  }

  // 不回收正在执行工具的 POST。空闲的 SSE 长连接仍须遵守会话超时。
  function touch(session: HttpSession, req: IncomingMessage, res: ServerResponse) {
    session.lastActiveAt = Date.now();
    if (req.method !== 'POST') return;
    session.activePosts++;
    res.once('close', () => {
      session.activePosts--;
      session.lastActiveAt = Date.now();
    });
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (local && !localRequest(req)) return json(res, 403, { error: '拒绝非回环 Host 或 Origin' });
    if (expected && !timingSafeEqual(expected, digest(req.headers.authorization ?? ''))) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return json(res, 401, { error: '需要有效的 Bearer 令牌' });
    }
    const route = req.url?.split('?')[0];
    if (route === '/healthz' && req.method === 'GET') {
      return json(res, 200, { ok: true, panels: app.redactor.redact(app.panelManager.listPanels()).value });
    }
    if (route !== path) return json(res, 404, { error: '路径不存在' });
    if (!stateless) expireIdle();
    const id = req.headers['mcp-session-id'];
    if (!stateless && id !== undefined) {
      const existing = typeof id === 'string' && sessions.get(id);
      if (!existing) return json(res, 404, { error: '会话不存在或已关闭' });
      touch(existing, req, res);
      return existing.transport.handleRequest(req, res);
    }
    // 计入尚在初始化的连接，避免并发 initialize 同时通过上限检查。
    if (!stateless && connections.size >= maxSessions) {
      return json(res, 429, { error: 'HTTP 会话已达上限，请关闭闲置会话后重试' });
    }

    const server = app.createServer();
    const transport = new NodeStreamableHTTPServerTransport({
      enableJsonResponse: true,
      sessionIdGenerator: stateless ? undefined : randomUUID,
      onsessioninitialized: id => {
        const session = { transport, lastActiveAt: Date.now(), activePosts: 0 };
        sessions.set(id, session);
        touch(session, req, res);
      },
      onsessionclosed: session => { sessions.delete(session); },
    });
    connections.add(transport);
    server.onclose = () => {
      connections.delete(transport);
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    res.once('close', () => {
      if (stateless || !transport.sessionId || !res.writableFinished || res.statusCode >= 400) {
        void server.close().catch(() => app.logger.warn('传输关闭失败'));
      }
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }

  const server = createServer((req, res) => {
    res.once('finish', () => {
      if (!server.listening) setImmediate(() => server.closeIdleConnections());
    });
    void handle(req, res).catch(() => {
      app.logger.warn('MCP HTTP 请求处理失败');
      if (res.headersSent) res.destroy();
      else json(res, 500, { error: '服务内部错误' });
    });
  });
  server.listen(port, host.replace(/^\[(.*)\]$/, '$1'));
  await once(server, 'listening');
  const sweep = stateless ? undefined : setInterval(expireIdle, Math.min(sessionIdleTimeoutMs, 60_000)).unref();
  let closing: Promise<void> | undefined;
  async function shutdown() {
    clearInterval(sweep);
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    // 先结束长连接，让已提交的 POST（尤其是写操作）在关闭会话前正常返回。
    for (const transport of connections) transport.closeStandaloneSSEStream();
    const force = setTimeout(() => server.closeAllConnections(), 30_000);
    try { await stopped; } finally { clearTimeout(force); }
    await Promise.allSettled(Array.from(connections, transport => transport.close()));
  }
  return { server, close: () => closing ??= shutdown().finally(app.close) };
}
