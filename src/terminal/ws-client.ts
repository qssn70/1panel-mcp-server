import { readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import WebSocket from 'ws';
import type { PanelConfig } from '../types/config.js';
import type { PanelApiAdapter, PanelQuery } from '../types/panel.js';
import { Transport, type Target } from './transport.js';
import { decodeFrame, encodeCmd, encodeHeartbeat, encodeResize, validateContainerCommand } from './ws-protocol.js';

export interface WsOptions {
  cols: number;
  rows: number;
  tls: PanelConfig['tls'];
  timeoutMs: number;
  revalidateGraceMs: number;
  heartbeatMs?: number;
  retryMs?: number;
}

// 只有首次连接时代理不可达才允许切换传输，不能重跑结果未知的命令。
export class WsUnavailableError extends Error {
  constructor() { super('终端 WebSocket 不可用，请检查代理和网络配置'); }
}

function targetQuery(target: Target): PanelQuery {
  if (target.mode === 'local') return {};
  if (target.mode === 'ssh') {
    if (!Number.isSafeInteger(target.hostId) || target.hostId <= 0) throw new Error('请指定有效的 SSH 主机 ID');
    return { id: target.hostId };
  }
  const { source = 'container', containerId: name } = target;
  if (!name.trim()) throw new Error('请指定容器 ID 或应用名称');
  switch (source) {
    case 'container':
      return { source, containerid: name, command: validateContainerCommand(target.command), user: target.user };
    case 'database':
      if (!target.databaseType) throw new Error('请指定数据库类型');
      return { source, database: name, databaseType: target.databaseType };
    case 'redis':
    case 'redis-cluster':
      return { source, name, from: target.from ?? 'local' };
    case 'ollama': return { source, name };
    default: throw new Error('不支持该终端来源');
  }
}

export class TerminalWsClient extends Transport {
  readonly #query: PanelQuery;
  readonly #path: string;
  readonly #decoder = new StringDecoder('utf8');
  readonly #queue: { frame: string; resize: boolean }[] = [];
  #queuedBytes = 0;
  #socket: WebSocket | undefined;
  #ca: Buffer | undefined;
  #retry?: NodeJS.Timeout;
  #deadline?: NodeJS.Timeout;
  #handshake?: NodeJS.Timeout;
  #heartbeat?: NodeJS.Timeout;
  #attempt = 0;
  #timestamp = 0;
  #lastResize: string | undefined;

  constructor(private readonly panel: PanelApiAdapter, target: Target, private readonly options: WsOptions) {
    super();
    const { cols, rows } = options;
    encodeResize(cols, rows);
    this.#query = { cols, rows, terminalPersistent: true, ...targetQuery(target) };
    this.#path = '/hosts/terminal/' + target.mode;
  }

  async connect() {
    if (this.options.tls.ca_cert_path) {
      try { this.#ca = await readFile(this.options.tls.ca_cert_path); }
      catch { throw new Error('无法读取面板 CA 证书，请检查路径和权限'); }
    }
    if (this.state !== 'connecting' || this.#socket) throw new Error('终端连接状态无效');
    const ready = this.ready();
    this.#dial();
    return ready;
  }

  #dial() {
    const query = { ...this.#query };
    if (this.remoteSessionId) {
      query.session = this.remoteSessionId;
      if (this.state === 'revalidating') query.terminalRevalidate = 1;
    }
    let socket: WebSocket;
    try {
      this.#timestamp = Math.max(this.#timestamp + 1, Math.floor(Date.now() / 1000));
      const headers = Object.fromEntries(Object.entries(this.panel.buildAuthHeaders(this.#timestamp))
        .filter(([name]) => !/^(origin|sec-fetch-site)$/i.test(name)));
      socket = new WebSocket(this.panel.buildWsUrl(this.#path, query), {
        headers, rejectUnauthorized: this.options.tls.reject_unauthorized,
        ...(this.#ca && { ca: this.#ca }), perMessageDeflate: false, maxPayload: 8 * 1024 * 1024,
      });
    } catch {
      this.#stop(new Error('无法构造终端握手，请检查面板版本及配置'));
      return;
    }
    this.#socket = socket;
    // HTTP 升级成功后仍必须在期限内收到 session。
    this.#handshake = setTimeout(() => socket.terminate(), this.options.timeoutMs);
    socket.on('error', error => {
      // TLS 校验和鉴权失败不能通过 SSH 兜底绕过。其余网络错误由 close 统一恢复。
      const status = /Unexpected server response: (\d+)/.exec(error.message)?.[1];
      if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test((error as NodeJS.ErrnoException).code ?? '') ||
          (status && !['404', '405', '426', '500', '502', '503', '504'].includes(status))) {
        if (this.#socket === socket) this.#stop(new Error('终端握手鉴权或 TLS 证书校验失败'));
      }
    });
    let missedPongs = 0;
    socket.on('pong', () => { missedPongs = 0; });
    socket.on('message', (data, binary) => {
      if (this.#socket !== socket || binary) return;
      const message = decodeFrame(data.toString(), this.#decoder);
      if (message?.type === 'session' && this.state !== 'active') {
        if (this.remoteSessionId && this.remoteSessionId !== message.id) {
          this.#stop(new Error('续租返回的会话 ID 不一致，已停止发送输入'));
          return;
        }
        clearTimeout(this.#handshake);
        clearTimeout(this.#deadline);
        this.remoteSessionId = message.id;
        this.state = 'active';
        this.#attempt = 0;
        if (this.#lastResize) socket.send(this.#lastResize);
        for (const { frame, resize } of this.#queue) {
          socket.send(frame);
          if (resize) this.#lastResize = frame;
        }
        this.#queue.length = this.#queuedBytes = 0;
        this.#heartbeat = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (missedPongs++ >= 2) return socket.terminate();
          socket.ping();
          socket.send(encodeHeartbeat());
        }, this.options.heartbeatMs ?? 20_000);
        this.events.emit('ready');
      } else if (message?.type === 'cmd' && this.state === 'active' && message.data) {
        this.events.emit('data', message.data);
      }
    });
    socket.once('close', code => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      clearTimeout(this.#handshake);
      clearInterval(this.#heartbeat);
      if (code === 4404) return this.#stop(new Error('终端会话不存在或已过期（4404）'));
      if (code === 4409) return this.#stop(new Error('终端会话已被其他客户端抢占（4409）'));
      if (code === 1000) return this.#stop();
      if (!this.remoteSessionId) return this.#stop(new WsUnavailableError());
      if (this.state === 'active') {
        this.state = code === 4410 ? 'revalidating' : 'reconnecting';
        // 整轮恢复共享一个截止时间，重试及等待首帧不会延长宽限期。
        this.#deadline = setTimeout(() => this.#stop(new Error('终端会话续租或重连超时')),
          Math.min(30_000, this.options.revalidateGraceMs));
      }
      const backoff = Math.min(2000, (this.options.retryMs ?? 100) * 2 ** this.#attempt++);
      this.#retry = setTimeout(() => this.#dial(), Math.min(backoff, this.options.revalidateGraceMs / 4));
    });
  }

  #send(frame: string, resize = false) {
    if (this.state === 'closed' || this.state === 'failed') throw new Error('终端连接已关闭');
    if (this.state === 'active' && this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(frame);
      if (resize) this.#lastResize = frame;
      return;
    }
    if (this.#queuedBytes + frame.length > 1024 * 1024) throw new Error('终端待发送队列已满');
    this.#queue.push({ frame, resize });
    this.#queuedBytes += frame.length;
  }

  write(input: string) { this.#send(encodeCmd(input)); }
  resize(cols: number, rows: number) {
    this.#send(encodeResize(cols, rows), true);
  }

  #stop(error?: Error) {
    clearInterval(this.#heartbeat);
    clearTimeout(this.#deadline);
    clearTimeout(this.#retry);
    clearTimeout(this.#handshake);
    this.#queue.length = this.#queuedBytes = 0;
    const socket = this.#socket;
    this.#socket = undefined;
    socket?.close(1000);
    this.finish(error);
  }

  close() {
    if (this.remoteSessionId && (this.state === 'revalidating' || this.state === 'reconnecting' ||
        (this.state === 'active' && this.#socket?.readyState !== WebSocket.OPEN))) {
      // 脱离期间没有已附着的 WS 可以发送 1000。
      void this.panel.request({ method: 'POST', path: '/hosts/terminal/sessions/close',
        body: { id: this.remoteSessionId }, isWrite: true }).catch(() => {});
    }
    this.#stop();
  }
}
