import { randomUUID } from 'node:crypto';
import type { TerminalOutput } from './output.js';

export const commandGuidance = ' 手动模式下命令执行均需审批，维护模式下安全查询命令直接执行。请结合参数和目标评估 rm、dd 等命令，确有高危风险时设 require_approval: true 并填写 risk_reason 申请用户审批。';

/** 仅在独立行匹配开始标记，排除 PTY 回显。保留可能跨帧的标记前缀。 */
export class CommandStream {
  readonly #id = randomUUID().replaceAll('-', '');
  readonly #start = '__MCP_START_' + this.#id + '__';
  readonly #exit = '__MCP_EXIT_' + this.#id + '_';
  #started = false;
  #pending = '';

  constructor(private readonly output: TerminalOutput) {}

  wrap(command: string) {
    if (!command.trim() || command.includes('\0')) throw new Error('请输入有效命令');
    // 子 shell 隔离 exit、重定向和 set -e，额外换行将无末尾换行的输出与退出标记分开。
    const quoted = command.replaceAll("'", "'\\''");
    return `printf '\\n${this.#start}\\n'; sh -c '${quoted}'; printf '\\n${this.#exit}%s__\\n' "$?"\r`;
  }

  push(chunk: string): number | undefined {
    this.#pending += chunk;
    if (!this.#started) {
      const start = new RegExp('(?:^|\\n)' + this.#start + '\\r?\\n').exec(this.#pending);
      if (!start) {
        this.#pending = this.#pending.slice(-this.#start.length - 3);
        return;
      }
      this.#pending = this.#pending.slice(start.index + start[0].length);
      this.#started = true;
    }
    const exit = new RegExp('(?:^|\\r?\\n)' + this.#exit + '(\\d{1,3})__').exec(this.#pending);
    if (exit) {
      this.output.append(this.#pending.slice(0, exit.index));
      this.#pending = '';
      return Number(exit[1]);
    }
    const last = this.#pending.lastIndexOf('\n');
    const tail = this.#pending.slice(last + 1);
    const possibleMarker = this.#exit.startsWith(tail) ||
      (tail.startsWith(this.#exit) && tail.length < this.#exit.length + 5);
    let keep = this.#pending.endsWith('\r') ? 1 : 0;
    if (possibleMarker) keep = tail.length + (last < 0 ? 0 : this.#pending[last - 1] === '\r' ? 2 : 1);
    this.output.append(this.#pending.slice(0, this.#pending.length - keep));
    this.#pending = keep ? this.#pending.slice(-keep) : '';
  }

  flush() {
    if (this.#started) this.output.append(this.#pending);
    this.#pending = '';
  }
}
