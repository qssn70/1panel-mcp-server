import { pageEnd, stripAnsi } from './ansi.js';

/** 游标是未清洗 ANSI 的 UTF-8 绝对字节位置，分页按 Unicode 码点计数。 */
export class RingBuffer {
  readonly #bytes: Buffer;
  #end = 0;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new RangeError('缓冲区大小无效');
    this.#bytes = Buffer.alloc(capacity);
  }

  get cursor() { return this.#end; }

  append(text: string) {
    const bytes = Buffer.from(text);
    this.#end += bytes.length;
    const tail = bytes.subarray(-this.#bytes.length);
    const start = (this.#end - tail.length) % this.#bytes.length;
    const written = tail.copy(this.#bytes, start);
    tail.copy(this.#bytes, 0, written);
  }

  read(cursor = 0, maxChars = Infinity, strip = false, pending = '') {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || !(maxChars > 0)) throw new Error('输出游标或分页大小无效');
    // 尚未换行的提示符可读，但先不提交，以便下一帧补齐敏感字段后整体脱敏。
    const suffix = Buffer.from(pending);
    const total = this.#end + suffix.length;
    const oldest = Math.max(0, total - this.#bytes.length);
    let pos = Math.min(total, Math.max(cursor, oldest));
    const start = pos % this.#bytes.length;
    const length = Math.max(0, this.#end - pos);
    const first = this.#bytes.subarray(start, start + length);
    const bytes = Buffer.concat([first, this.#bytes.subarray(0, length - first.length),
      suffix.subarray(Math.max(0, pos - this.#end))]);
    // 覆盖或调用方指定的偏移可能处于多字节字符内部。
    let offset = 0;
    while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++;
    pos += offset;
    const raw = bytes.toString('utf8', offset);
    const page = raw.slice(0, pageEnd(raw, maxChars, strip));
    const next = pos + Buffer.byteLength(page);
    return {
      output: strip ? stripAnsi(page) : page, cursor: next,
      truncated: cursor < oldest, hasMore: next < total,
    };
  }
}
