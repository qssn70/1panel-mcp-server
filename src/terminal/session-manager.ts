import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { MultiPanelManager } from '../panel/manager.js';
import type { Redactor } from '../security/redactor.js';
import type { AppConfig } from '../types/config.js';
import type { TerminalExecResult, TerminalSessionInfo } from '../types/terminal.js';
import { CommandStream } from './command.js';
import { TerminalOutput, type ReadOptions } from './output.js';
import { SshFallback } from './ssh-fallback.js';
import type { Target, TerminalTransport } from './transport.js';
import { TerminalWsClient, WsUnavailableError } from './ws-client.js';

export interface SessionOptions {
  cols?: number;
  rows?: number;
  transport?: 'auto' | 'ws' | 'ssh';
}

export interface CommandOptions extends SessionOptions, Omit<ReadOptions, 'cursor'> {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const keys = { ctrl_c: '\x03', ctrl_d: '\x04', ctrl_z: '\x1a', enter: '\r' };
export interface InputOptions extends ReadOptions {
  key?: keyof typeof keys;
  waitMs?: number;
}

interface Session {
  info: TerminalSessionInfo;
  channel: TerminalTransport;
  output: TerminalOutput;
  timer?: NodeJS.Timeout;
  error?: string;
}

interface CommandEnd {
  status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  exitCode?: number;
  error?: string;
}

export interface RunningCommand {
  id: string;
  output: TerminalOutput;
  done: Promise<CommandEnd>;
  cancel(): void;
}

export class TerminalSessionManager {
  readonly #sessions = new Map<string, Session>();
  readonly #channels = new Map<string, { panelId: string; channel: TerminalTransport }>();
  #closed = false;

  constructor(private readonly config: AppConfig, private readonly panels: Pick<MultiPanelManager, 'resolvePanel'>,
    private readonly redactor: Redactor) {
    redactor.registerSecrets([...config.panels.map(panel => panel.api_key), config.server.auth_token ?? '']);
  }

  #output() {
    return new TerminalOutput(this.redactor, this.config.terminal.ring_buffer_bytes, this.config.server.max_output_chars);
  }

  async #acquire(panelId: string, target: Target, options: SessionOptions, output?: TerminalOutput, signal?: AbortSignal) {
    if (this.#closed) throw new Error('终端管理器已关闭');
    const panel = this.panels.resolvePanel(panelId, { isWrite: true });
    const config = this.config.panels.find(p => p.id === panelId);
    if (!config || config.api_version !== 'v2') throw new Error('终端仅支持已配置的 1Panel v2 面板');
    const terminal = this.config.terminal;
    const cols = options.cols ?? terminal.default_cols;
    const rows = options.rows ?? terminal.default_rows;
    const id = randomUUID();
    const ssh = () => {
      if (target.mode !== 'ssh') throw new Error('仅远程 SSH 主机支持直连');
      return new SshFallback(panel, target.hostId, { terminal, fallback: config.ssh_fallback, cols, rows, ...(signal && { signal }) });
    };
    const connect = async (channel: TerminalTransport) => {
      // 在第一次 await 前占位，避免并发打开超限。首帧后的重放可在同一轮事件到达。
      if (signal?.aborted) throw new Error('命令已取消或超时');
      const count = [...this.#channels.values()].filter(c => c.panelId === panelId).length;
      if (count >= terminal.max_sessions_per_panel) throw new Error('该面板终端会话已达上限，请先关闭空闲会话');
      this.#channels.set(id, { panelId, channel });
      if (output) channel.onData(text => output.append(text));
      channel.onClose(() => this.#channels.delete(id));
      const abort = () => channel.close();
      signal?.addEventListener('abort', abort, { once: true });
      try {
        await channel.connect();
        if (this.#closed || channel.getState() === 'closed' || channel.getState() === 'failed') {
          throw new Error('终端连接已关闭');
        }
        return channel;
      } catch (error) {
        channel.close();
        throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    };
    let channel: TerminalTransport;
    try {
      channel = await connect(options.transport === 'ssh' ? ssh() : new TerminalWsClient(panel, target, {
        cols, rows, tls: config.tls, timeoutMs: config.timeout_ms, revalidateGraceMs: terminal.revalidate_grace_ms,
      }));
    } catch (error) {
      if (!(error instanceof WsUnavailableError) || this.#closed || options.transport === 'ws' ||
          target.mode !== 'ssh' || !terminal.ssh_fallback_enabled || !config.ssh_fallback.enabled) throw error;
      channel = await connect(ssh());
    }
    return { id, channel, cols, rows };
  }

  #touch(session: Session) {
    session.info.lastActiveAt = Date.now();
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      this.#sessions.delete(session.info.id);
      session.channel.close();
    }, this.config.terminal.session_idle_timeout_ms);
    session.timer.unref();
  }

  #find(panelId: string, id: string) {
    const session = this.#sessions.get(id);
    if (!session || session.info.panelId !== panelId) throw new Error('终端会话不存在或已回收');
    return session;
  }

  #info({ info, channel, output }: Session): TerminalSessionInfo {
    return {
      ...info, target: this.redactor.redact(info.target).value as Target,
      status: channel.getState(), cursor: output.cursor,
      ...(channel.remoteSessionId && { remoteSessionId: channel.remoteSessionId }),
    };
  }

  async openSession(panelId: string, target: Target, options: SessionOptions = {}) {
    const output = this.#output();
    const { id, channel, cols, rows } = await this.#acquire(panelId, target, options, output);
    const session: Session = {
      channel, output, info: {
        id, panelId, target, transport: channel instanceof SshFallback ? 'ssh' : 'ws',
        status: channel.getState(), cols, rows, createdAt: Date.now(), lastActiveAt: Date.now(), cursor: 0,
      },
    };
    channel.onError(error => { session.error = this.redactor.redactText(error.message); });
    channel.onClose(() => {
      output.seal();
      // 允许最后一次读取退出信息，同时限制已关闭会话的内存占用。
      const closed = [...this.#sessions.values()].filter(s => s.info.panelId === panelId && !this.#channels.has(s.info.id));
      while (closed.length > this.config.terminal.max_sessions_per_panel) {
        const old = closed.shift()!;
        clearTimeout(old.timer);
        this.#sessions.delete(old.info.id);
      }
    });
    this.#sessions.set(id, session);
    this.#touch(session);
    return this.#info(session);
  }

  async sendInput(panelId: string, id: string, input = '', options: InputOptions = {}) {
    const session = this.#find(panelId, id);
    const cursor = options.cursor ?? session.output.cursor;
    const data = input + (options.key ? keys[options.key] : '');
    if (!data) throw new Error('请提供输入内容或控制键');
    if (session.error) throw new Error(session.error);
    session.channel.write(data);
    this.#touch(session);
    if (options.waitMs) await delay(options.waitMs);
    return this.readOutput(panelId, id, { ...options, cursor });
  }

  readOutput(panelId: string, id: string, options: ReadOptions = {}) {
    const session = this.#find(panelId, id);
    this.#touch(session);
    return {
      ...session.output.read(options), status: session.channel.getState(),
      ...(session.error && { error: session.error }),
    };
  }

  resizeSession(panelId: string, id: string, cols: number, rows: number) {
    const session = this.#find(panelId, id);
    session.channel.resize(cols, rows);
    Object.assign(session.info, { cols, rows });
    this.#touch(session);
    return this.#info(session);
  }

  listSessions(panelId: string) {
    return [...this.#sessions.values()].filter(s => s.info.panelId === panelId &&
      this.#channels.has(s.info.id)).map(s => this.#info(s));
  }

  closeSession(panelId: string, id: string) {
    const session = this.#find(panelId, id);
    clearTimeout(session.timer);
    this.#sessions.delete(id);
    session.channel.close();
    return { id, status: 'closed' };
  }

  // 命令占用同一面板的配额，但不允许交互工具写入，也不受交互空闲计时器影响。
  async runCommand(panelId: string, target: Target, command: string, options: CommandOptions = {}): Promise<RunningCommand> {
    if (target.mode === 'container' && target.source && target.source !== 'container') {
      throw new Error('应用终端仅支持交互，请打开会话后发送输入');
    }
    if (options.signal?.aborted) throw new Error('命令已取消');
    const output = this.#output();
    const stream = new CommandStream(output);
    const wrapped = stream.wrap(command);
    const timeout = options.timeoutMs ?? this.config.terminal.default_exec_timeout_ms;
    const expired = AbortSignal.timeout(timeout);
    const signal = options.signal ? AbortSignal.any([expired, options.signal]) : expired;
    const connection = await this.#acquire(panelId, target, options, undefined, signal).catch(error => {
      if (expired.aborted) return;
      if (options.signal?.aborted) throw new Error('命令已取消');
      throw error;
    });
    if (!connection || expired.aborted) {
      connection?.channel.close();
      return {
        id: connection?.id ?? randomUUID(), output,
        done: Promise.resolve({ status: 'timed_out' }), cancel() {},
      };
    }
    const { id, channel } = connection;
    let resolve!: (result: CommandEnd) => void;
    const done = new Promise<CommandEnd>(r => { resolve = r; });
    let ended = false;
    let grace: NodeJS.Timeout | undefined;
    const finish = (result: CommandEnd) => {
      if (ended) return;
      ended = true;
      expired.removeEventListener('abort', onTimeout);
      clearTimeout(grace);
      options.signal?.removeEventListener('abort', cancel);
      stream.flush();
      output.seal();
      channel.close();
      resolve(result);
    };
    const interrupt = () => {
      try { channel.write(keys.ctrl_c); } catch { /* 连接已断开 */ }
    };
    const cancel = () => {
      if (grace || ended) return;
      expired.removeEventListener('abort', onTimeout);
      grace = setTimeout(() => finish({ status: 'cancelled' }), 250);
      interrupt();
    };
    const onTimeout = () => {
      interrupt();
      finish({ status: 'timed_out' });
    };
    expired.addEventListener('abort', onTimeout, { once: true });
    channel.onData(chunk => {
      const exitCode = stream.push(chunk);
      if (exitCode !== undefined) finish(grace ? { status: 'cancelled' }
        : { status: exitCode === 0 ? 'completed' : 'failed', exitCode });
    });
    channel.onError(error => finish(grace ? { status: 'cancelled' }
      : { status: 'failed', error: this.redactor.redactText(error.message) }));
    channel.onClose(() => finish(grace ? { status: 'cancelled' }
      : { status: 'failed', error: '终端在命令结束前关闭，执行结果未知' }));
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) finish({ status: 'cancelled' });
    else {
      try { channel.write(wrapped); }
      catch (error) {
        finish({ status: 'failed' });
        throw error;
      }
    }
    return { id, output, done, cancel };
  }

  async execCommand(panelId: string, target: Target, command: string, options: CommandOptions = {}): Promise<TerminalExecResult> {
    const start = Date.now();
    const run = await this.runCommand(panelId, target, command, options);
    const result = await run.done;
    if (result.error) throw new Error(result.error);
    if (result.status === 'cancelled') throw new Error('终端命令已取消');
    const page = run.output.read(options);
    return {
      output: page.output, exitCode: result.exitCode ?? null, durationMs: Date.now() - start,
      timedOut: result.status === 'timed_out', truncated: page.truncated || page.hasMore,
    };
  }

  close() {
    this.#closed = true;
    for (const session of this.#sessions.values()) clearTimeout(session.timer);
    this.#sessions.clear();
    for (const { channel } of this.#channels.values()) channel.close();
    this.#channels.clear();
  }
}
