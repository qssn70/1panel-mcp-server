import { createServer, request, type Server } from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { Tool } from '@modelcontextprotocol/server';
import { configSchema } from '../../src/types/config.js';
import type { ToolDefinition } from '../../src/types/tool.js';
import { MultiPanelManager } from '../../src/panel/manager.js';
import { Redactor } from '../../src/security/redactor.js';
import { Logger } from '../../src/utils/logger.js';
import { createOnePanelMcpServer, startHttpTransport, startStdioTransport } from '../../src/server/index.js';

const read: ToolDefinition = {
  name: 'site_detail', module: 'site', description: '查询网站详情.', searchHint: 'site website detail',
  requiresPanel: true, permission: 'readonly', riskLevel: 'low', isWrite: false,
  inputSchema: { type: 'object', properties: { panel_id: { type: 'string', minLength: 1, pattern: '\\S' },
    id: { type: 'string' }, full: { type: 'boolean' } }, required: ['id'], additionalProperties: false },
  httpSpec: { method: 'GET', path: '/sites/{id}', pathParams: ['id'], queryParams: ['full'],
    bodyMode: 'none', responseMode: 'json' },
};
const write: ToolDefinition = {
  ...read, name: 'site_change', description: '修改网站配置.', searchHint: 'site change update',
  permission: 'admin', riskLevel: 'high', isWrite: true,
  inputSchema: { type: 'object', properties: { password: { type: 'string' } }, required: ['password'], additionalProperties: false },
  httpSpec: { method: 'POST', path: '/sites', pathParams: [], queryParams: [], bodyMode: 'json', responseMode: 'json' },
};

const auth = { Authorization: 'Bearer private-http-token' };
const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
function url(server: Server) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('未监听 TCP');
  return 'http://127.0.0.1:' + address.port;
}

function application(panelUrl: string, file_path: string, stateless: boolean, catalog: ToolDefinition[] = []) {
  const config = configSchema.parse({
    server: { transport: 'http', stateless, path: '/rpc', auth_token: 'private-http-token' },
    panels: [{ id: 'primary', name: '主面板', url: panelUrl, api_key: 'panel-secret', protected: true },
      { id: 'other', name: '备面板', url: panelUrl, api_key: 'backup-secret' }],
    security: { audit: file_path ? { file_path } : { enabled: false } }, tools: { max_permission: 'maintenance', deny_tools: ['hidden'] },
  });
  config.server.port = 0;
  const panelManager = new MultiPanelManager(config.panels);
  return createOnePanelMcpServer({ config, panelManager, redactor: new Redactor(), logger: new Logger(),
    generatedTools: [read, write, { ...read, name: 'hidden' }, ...catalog],
    extraTools: {
      definitions: [{ ...read, name: 'extra_echo', requiresPanel: false, inputSchema: {}, description: '查询扩展状态.' }],
      handlers: new Map([['extra_echo', async () => ({ ok: true, data: '扩展正常' })]]),
    },
  });
}

it.each([true, false])('Streamable HTTP 端到端，stateless=%s', async stateless => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-'));
  const path = join(dir, 'audit.jsonl');
  const writes: unknown[] = [];
  const urls: string[] = [];
  let active = 0, peak = 0;
  const mock = createServer(async (req, res) => {
    urls.push(req.url!);
    if (req.method === 'POST') {
      let text = '';
      for await (const part of req) text += part;
      writes.push(JSON.parse(text));
    } else {
      peak = Math.max(peak, ++active);
      await delay(40);
      active--;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, data: { ok: true, password: 'private-value',
      note: 'panel-secret private-http-token', token: 'sensitive-data' } }));
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const app = application(url(mock), path, stateless);
  const transport = await startHttpTransport(app);
  const base = url(transport.server);
  const endpoint = base + '/rpc';
  let session: string | null = null;
  let id = 0;
  const headers = () => ({ ...auth, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
    'MCP-Protocol-Version': init.protocolVersion, ...(session && { 'Mcp-Session-Id': session }) });
  async function rpc(method: string, params = {}) {
    const response = await fetch(endpoint, {
      method: 'POST', headers: headers(), body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    if (method === 'initialize') session = response.headers.get('mcp-session-id');
    const data = await response.json();
    expect(response.status).toBe(200);
    expect(data).not.toHaveProperty('error');
    return data.result;
  }
  async function call(name: string, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, error: result.isError as boolean };
  }
  try {
    expect((await fetch(endpoint, { method: 'POST' })).status).toBe(401);
    expect((await fetch(base + '/healthz', { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401);
    const badHost = request(base + '/healthz', { headers: { ...auth, Host: 'attacker.invalid' } });
    badHost.end();
    const [badResponse] = await once(badHost, 'response');
    badResponse.resume();
    expect(badResponse.statusCode).toBe(403);
    const health = await fetch(base + '/healthz', { headers: auth });
    expect(health.status).toBe(200);
    expect(await health.text()).not.toMatch(/secret|api_key|private-http-token/);
    expect((await rpc('initialize', init)).capabilities).toHaveProperty('tools');
    expect(Boolean(session)).toBe(!stateless);
    const notification = await fetch(endpoint, { method: 'POST', headers: headers(),
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    expect(notification.status).toBe(202);
    const tools: Tool[] = (await rpc('tools/list')).tools;
    const descriptor = tools.find(t => t.name === read.name)!;
    expect(descriptor._meta?.['anthropic/searchHint']).toBe(read.searchHint);
    expect(descriptor.description).toBe('查询网站详情.');
    expect(descriptor.inputSchema).toEqual(read.inputSchema);
    expect(tools.map(t => t.name)).not.toContain('hidden');
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[A-Za-z][A-Za-z0-9_.-]{0,39}$/);
      expect(tool.description).toMatch(/^[^.]{1,59}\./);
      expect(tool.description).toMatch(/[\u4e00-\u9fff]/);
      expect(tool._meta?.['anthropic/searchHint']).toBeTruthy();
      expect(tool.inputSchema.type).toBe('object');
    }
    expect((await call('extra_echo')).text).toBe('扩展正常');
    const args = { panel_id: 'primary', id: 'a/b', full: true };
    const pair = await Promise.all([call(read.name, args), call(read.name, args)]);
    expect(peak).toBe(2);
    expect(urls).toContain('/api/v2/sites/a%2Fb?full=true');
    for (const result of pair) {
      expect(result.error).toBe(false);
      expect(result.text).toContain('[REDACTED]');
      expect(result.text).not.toMatch(/private-value|panel-secret|sensitive-data|private-http-token/);
    }
    expect((await call(write.name, { password: 'private-value' })).text).toMatch(/primary.*other/);
    const change = { panel_id: 'primary', password: 'private-value', idempotency_key: 'once' };
    const pending = await call(write.name, change);
    expect(pending.error).toBe(true);
    expect(pending.text).toContain('受保护');
    const approval_id = pending.text.match(/apr_[a-f0-9]{12}/)?.[0];
    expect(approval_id).toBeTruthy();
    expect((await call('approval_list_pending')).text).toContain(approval_id);
    expect((await call(write.name, { ...change, approval_id })).text).toContain('尚未批准');
    expect((await call('approval_approve', { approval_id })).error).toBe(false);
    expect(writes).toHaveLength(0);
    const result = await call(write.name, { ...change, approval_id });
    expect(result.error).toBe(false);
    expect(result.text).toContain('[REDACTED]');
    expect(result.text).not.toMatch(/private-value|panel-secret|sensitive-data|private-http-token/);
    expect((await call(write.name, { ...change, approval_id })).text).toContain('命中幂等缓存');
    expect(writes).toEqual([{ password: 'private-value' }]);
    const log = await readFile(path, 'utf8');
    expect(log).toContain('"outcome":"pending"');
    expect(log).toContain('"outcome":"success"');
    expect(log).not.toMatch(/private-value|panel-secret|private-http-token/);
    const audit = await call('audit_query', { tool_name: write.name, panel_id: 'primary', limit: 1 });
    expect(JSON.parse(audit.text)).toMatchObject([{ outcome: 'success', approvalId: approval_id }]);
    if (!stateless) {
      expect((await fetch(endpoint, { method: 'DELETE', headers: headers() })).status).toBe(200);
      expect((await fetch(endpoint, { method: 'POST', headers: headers() })).status).toBe(404);
    }
  } finally {
    await transport.close();
    await new Promise<void>(resolve => mock.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

it('拒绝未经显式授权的非回环监听', async () => {
  const app = application('http://127.0.0.1', '', true);
  app.config.server.host = '0.0.0.0';
  await expect(startHttpTransport(app)).rejects.toThrow('非回环');
  await app.panelManager.close();
});

it('stdio 通过真实 SDK 加载 850 个模拟生成工具并收发 JSON-RPC', async () => {
  const catalog = Array.from({ length: 850 }, (_, i) => ({ ...read, name: 'demo_' + i, searchHint: 'demo ' + i }));
  const app = application('http://127.0.0.1', '', true, catalog);
  const input = new PassThrough(), output = new PassThrough();
  const stdio = await startStdioTransport(app, new StdioServerTransport(input, output));
  async function send(id: number, method: string, params: object) {
    const data = once(output, 'data');
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return JSON.parse((await data)[0].toString()).result;
  }
  try {
    expect((await send(1, 'initialize', init)).capabilities).toHaveProperty('tools');
    const tools: Tool[] = (await send(2, 'tools/list', {})).tools;
    expect(tools.filter(t => t.name.startsWith('demo_'))).toHaveLength(850);
    expect(tools.find(t => t.name === 'demo_849')?._meta?.['anthropic/searchHint']).toBe('demo 849');
    expect((await send(3, 'tools/call', { name: 'extra_echo' })).content[0].text).toBe('扩展正常');
  } finally { await stdio.close(); }
});

it('HTTP 关闭时等待正在处理的工具请求完成', async () => {
  const app = application('http://127.0.0.1', '', true);
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const panel = app.panelManager.resolvePanel('primary', { isWrite: false });
  const info = panel.getInfo();
  panel.healthCheck = async () => {
    markStarted();
    await delay(40);
    return { ...info, health: 'healthy' };
  };
  const transport = await startHttpTransport(app);
  try {
    const reply = fetch(url(transport.server) + '/rpc', {
      method: 'POST', headers: { ...auth, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'panel_health_check', arguments: { panel_id: 'primary' } } }),
    });
    await started;
    const stopped = transport.close();
    const response = await reply;
    expect((await response.json()).result.content[0].text).toContain('healthy');
    await stopped;
  } finally { await transport.close(); }
});

it('有状态 HTTP 并发初始化受上限约束，闲置会话定时关闭并归还名额', async () => {
  const app = application('http://127.0.0.1', '', false);
  const close = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, 'close');
  const service = await startHttpTransport(app, { sessionIdleTimeoutMs: 250, maxSessions: 1 });
  const post = (id?: string) => fetch(url(service.server) + '/rpc', {
    method: 'POST', headers: {
      ...auth, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      ...(id && { 'Mcp-Session-Id': id, 'MCP-Protocol-Version': init.protocolVersion }),
    },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: id ? 'tools/list' : 'initialize', params: id ? {} : init }),
  });
  try {
    const responses = await Promise.all([post(), post()]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 429]);
    const id = responses.find(r => r.ok)!.headers.get('mcp-session-id')!;
    expect(id).toBeTruthy();
    expect((await post(id)).status).toBe(200);
    // 不发送额外请求也必须真正关闭 SDK 传输。
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 2000 });
    expect((await post(id)).status).toBe(404);
    expect((await post()).status).toBe(200);
  } finally { await service.close(); }
});
