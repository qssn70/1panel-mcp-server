import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import type { AppConfig, PanelConfig } from '../types/config.js';
import type { PanelApiAdapter } from '../types/panel.js';
import { Transport } from './transport.js';

interface Host {
  addr: string;
  port?: number;
  user: string;
  authMode: string;
  rememberPassword?: boolean;
  password?: string;
  privateKey?: string;
  passPhrase?: string;
}

export interface SshOptions {
  terminal: AppConfig['terminal'];
  fallback: PanelConfig['ssh_fallback'];
  cols: number;
  rows: number;
  signal?: AbortSignal;
}

export class SshFallback extends Transport {
  #client: Client | undefined;
  #channel: ClientChannel | undefined;
  #timer?: NodeJS.Timeout;

  constructor(private readonly panel: PanelApiAdapter, private readonly hostId: number,
    private readonly options: SshOptions) { super(); }

  async #credentials(): Promise<ConnectConfig> {
    const { terminal, fallback } = this.options;
    if (!terminal.ssh_fallback_enabled || !fallback.enabled) {
      throw new Error('SSH 直连未启用，需同时开启全局和当前面板的 SSH 兜底配置');
    }
    if (!Number.isSafeInteger(this.hostId) || this.hostId <= 0) throw new Error('请指定有效的 SSH 主机 ID');
    let host: Host;
    try {
      host = (await this.panel.request<Host>({
        method: 'POST', path: '/hosts/info', body: { id: this.hostId }, isWrite: false,
        ...(this.options.signal && { signal: this.options.signal }),
      })).data;
    } catch { throw new Error('读取 SSH 主机配置失败，请检查主机 ID 和面板权限'); }
    if (host?.authMode === 'passwordless') throw new Error('本机免密主机只能通过面板 WebSocket 连接');
    if (host?.rememberPassword === false) throw new Error('面板未保存该主机凭据，无法 SSH 直连');
    if (!host?.addr || !host.user) throw new Error('SSH 主机地址或用户名缺失');
    const base = {
      host: host.addr, port: host.port || fallback.default_port, username: host.user,
      readyTimeout: fallback.connect_timeout_ms, keepaliveInterval: 15_000,
    };
    if (host.authMode === 'password' && host.password) return { ...base, password: host.password };
    if (['key', 'privateKey'].includes(host.authMode) && host.privateKey) {
      return { ...base, privateKey: host.privateKey, ...(host.passPhrase && { passphrase: host.passPhrase }) };
    }
    throw new Error('面板未返回可用的密码或私钥，请使用面板 WebSocket 终端');
  }

  async connect() {
    const credentials = await this.#credentials();
    if (this.state !== 'connecting' || this.#client) throw new Error('SSH 终端连接状态无效');
    const ready = this.ready();
    const failure = () => this.#stop(new Error('SSH 直连失败，请检查网络、主机认证及终端权限'));
    this.#timer = setTimeout(failure, this.options.fallback.connect_timeout_ms);
    try {
      const client = this.#client = new Client();
      client.on('error', failure);
      client.once('close', () => this.#stop());
      client.once('ready', () => {
        if (this.#client !== client) return;
        const { cols, rows } = this.options;
        try {
          client.shell({ term: 'xterm-256color', cols, rows }, (error, channel) => {
            if (error) return failure();
            if (client !== this.#client) return channel.close();
            clearTimeout(this.#timer);
            this.#channel = channel;
            channel.on('error', failure);
            channel.once('close', () => this.#stop());
            for (const stream of [channel, channel.stderr]) {
              stream.setEncoding('utf8');
              stream.on('data', (data: string) => this.events.emit('data', data));
            }
            this.state = 'active';
            this.events.emit('ready');
          });
        } catch { failure(); }
      });
      client.connect(credentials);
    } catch { failure(); }
    return ready;
  }

  write(data: string) {
    if (!this.#channel) throw new Error('SSH 终端未连接');
    try { this.#channel.write(data); }
    catch { throw new Error('SSH 终端写入失败'); }
  }

  resize(cols: number, rows: number) {
    if (!this.#channel) throw new Error('SSH 终端未连接');
    try { this.#channel.setWindow(rows, cols, 0, 0); }
    catch { throw new Error('SSH 终端窗口调整失败'); }
  }

  #stop(error?: Error) {
    clearTimeout(this.#timer);
    const client = this.#client;
    this.#channel = this.#client = undefined;
    this.finish(error);
    try { client?.end(); } catch { /* 不传播 ssh2 原始错误 */ }
  }

  close() { this.#stop(); }
}
