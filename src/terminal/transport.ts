import { EventEmitter } from 'node:events';
import type { TerminalSessionInfo, TerminalTarget } from '../types/terminal.js';

export type Target = TerminalTarget & { user?: string; from?: 'local' | 'remote'; databaseType?: string };
export type TransportState = TerminalSessionInfo['status'];

export interface TerminalTransport {
  readonly remoteSessionId: string | undefined;
  connect(): Promise<void>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(listener: (text: string) => void): () => void;
  onClose(listener: () => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  getState(): TransportState;
}

export abstract class Transport implements TerminalTransport {
  remoteSessionId: string | undefined;
  protected state: TransportState = 'connecting';
  protected readonly events = new EventEmitter<{ data: [string]; close: []; failure: [Error]; ready: [] }>();

  abstract connect(): Promise<void>;
  abstract write(data: string): void;
  abstract resize(cols: number, rows: number): void;
  abstract close(): void;

  getState() { return this.state; }
  onData(listener: (text: string) => void) {
    this.events.on('data', listener);
    return () => this.events.off('data', listener);
  }
  onClose(listener: () => void) {
    this.events.on('close', listener);
    return () => this.events.off('close', listener);
  }
  onError(listener: (error: Error) => void) {
    this.events.on('failure', listener);
    return () => this.events.off('failure', listener);
  }

  protected ready() {
    return new Promise<void>((resolve, reject) => {
      this.events.once('ready', () => {
        this.events.off('failure', reject);
        resolve();
      });
      this.events.once('failure', reject);
    });
  }

  protected finish(error?: Error) {
    if (this.state === 'closed' || this.state === 'failed') return;
    if (!error && this.state === 'connecting') error = new Error('终端建立前连接已关闭');
    this.state = error ? 'failed' : 'closed';
    if (error) this.events.emit('failure', error);
    this.events.emit('close');
    this.events.removeAllListeners();
  }
}
