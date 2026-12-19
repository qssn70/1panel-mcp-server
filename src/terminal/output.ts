import type { Redactor } from '../security/redactor.js';
import { RingBuffer } from './ring-buffer.js';
import { stripAnsi } from './ansi.js';

export interface ReadOptions {
  cursor?: number;
  maxChars?: number;
  stripAnsi?: boolean;
}

const beginKey = /-----BEGIN (?:[A-Z0-9 -]+ )?PRIVATE KEY-----/i;
const endKey = /-----END (?:[A-Z0-9 -]+ )?PRIVATE KEY-----/i;

// 先对完整行脱敏，再覆盖旧数据或按游标截取。跨帧、跨页的 PEM 不依赖头部仍在环内。
export class TerminalOutput {
  readonly #ring: RingBuffer;
  #pending = '';
  #inKey = false;

  constructor(private readonly redactor: Redactor, private readonly capacity: number,
    private readonly limit: number) {
    this.#ring = new RingBuffer(capacity);
  }

  #clean(text: string) {
    const clean = (s: string) => this.redactor.redactText(s).replace(
      /(["']?\b(?:password|passwd|api[_-]?key|secret|token|passphrase|privatekey)["']?\s*[:=]\s*)("[^"]*"?|'[^']*'?|[^\s,;]+)/gi,
      '$1[REDACTED]');
    const plain = stripAnsi(text);
    if (plain !== text) {
      const redacted = clean(plain);
      if (plain !== redacted) return redacted;
    }
    return clean(text);
  }

  append(chunk: string) {
    const lines = (this.#pending + chunk).split('\n');
    this.#pending = lines.pop()!;
    for (let line of lines) {
      if (this.#inKey) {
        const end = endKey.exec(stripAnsi(line));
        if (!end) continue;
        line = end.input.slice(end.index + end[0].length);
        this.#inKey = false;
      }
      const plain = stripAnsi(line);
      if (beginKey.test(plain) && !endKey.test(plain)) this.#inKey = true;
      this.#ring.append(this.#clean(line) + '\n');
    }
    if (this.#pending.length > Math.max(4096, this.capacity)) {
      if (beginKey.test(stripAnsi(this.#pending))) this.#inKey = true;
      if (!this.#inKey) this.#ring.append(this.#clean(this.#pending));
      this.#pending = '';
    }
  }

  // 已完成的任务只保留脱敏后的环形缓冲区。
  seal() {
    if (!this.#inKey && this.#pending) this.#ring.append(this.#clean(this.#pending));
    this.#pending = '';
  }

  get cursor() {
    return this.#ring.cursor + (this.#inKey ? 0 : Buffer.byteLength(this.#clean(this.#pending)));
  }

  read(options: ReadOptions = {}) {
    const page = this.#ring.read(options.cursor, Math.min(this.limit, options.maxChars ?? this.limit),
      options.stripAnsi ?? true, this.#inKey ? '' : this.#clean(this.#pending));
    return { ...page, output: this.redactor.redactText(page.output) };
  }
}
