import type { StringDecoder } from 'node:string_decoder';
import type { TerminalWsMessage } from '../types/terminal.js';

export function encodeCmd(input: string) {
  return JSON.stringify({ type: 'cmd', data: Buffer.from(input).toString('base64') });
}

export function encodeResize(cols: number, rows: number) {
  if (![cols, rows].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('终端尺寸无效');
  return JSON.stringify({ type: 'resize', cols, rows });
}

export function encodeHeartbeat(timestamp = Math.floor(Date.now() / 1000)) {
  return JSON.stringify({ type: 'heartbeat', timestamp });
}

// Agent 按字节读取 PTY，同一字符可能跨越多个 cmd，甚至跨越续租。
export function decodeFrame(text: string, decoder?: StringDecoder): TerminalWsMessage | null {
  try {
    const frame = JSON.parse(text);
    switch (frame?.type) {
      case 'session':
        if (typeof frame.id === 'string' && frame.id.trim()) return { type: 'session', id: frame.id };
        break;
      case 'cmd': {
        if (typeof frame.data !== 'string') return null;
        const bytes = Buffer.from(frame.data, 'base64');
        if (bytes.toString('base64') !== frame.data) return null;
        return { type: 'cmd', data: decoder ? decoder.write(bytes) : bytes.toString() };
      }
      case 'heartbeat':
        if (frame.timestamp === undefined) return { type: 'heartbeat' };
        if (Number.isFinite(frame.timestamp)) return { type: 'heartbeat', timestamp: frame.timestamp };
        break;
      case 'ai_notice':
        if (typeof frame.level === 'string' && typeof frame.message === 'string') {
          return { type: 'ai_notice', level: frame.level, message: frame.message };
        }
    }
  } catch { /* 丢弃无效帧，不回显原文 */ }
  return null;
}

export function validateContainerCommand(command: string) {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(command)) {
    throw new Error('容器启动程序必须是纯净的绝对路径，例如 /bin/sh，命令请通过终端输入发送');
  }
  return command;
}
