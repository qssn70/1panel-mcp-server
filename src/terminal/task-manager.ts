import { randomUUID } from 'node:crypto';
import type { TerminalTaskInfo } from '../types/terminal.js';
import type { Redactor } from '../security/redactor.js';
import type { ReadOptions } from './output.js';
import type { CommandOptions, RunningCommand, TerminalSessionManager } from './session-manager.js';
import type { Target } from './transport.js';

interface Task {
  info: TerminalTaskInfo;
  run: RunningCommand;
  error?: string;
}

export class TerminalTaskManager {
  readonly #tasks = new Map<string, Task>();
  constructor(private readonly sessions: TerminalSessionManager, private readonly redactor: Redactor) {}

  async startTask(panelId: string, target: Target, command: string, options: CommandOptions = {}) {
    const createdAt = Date.now();
    const run = await this.sessions.runCommand(panelId, target, command, {
      ...options, timeoutMs: options.timeoutMs ?? 24 * 60 * 60 * 1000,
    });
    const id = randomUUID();
    const task: Task = {
      run, info: {
        id, panelId, target: this.redactor.redact(target).value as Target,
        sessionId: run.id, status: 'running', createdAt, cursor: 0,
      },
    };
    this.#tasks.set(id, task);
    void run.done.then(({ status, exitCode, error }) => {
      task.info.status = status;
      task.info.finishedAt = Date.now();
      if (exitCode !== undefined) task.info.exitCode = exitCode;
      if (error) task.error = error;
      // 每个面板只保留最近完成的 32 份输出，不淘汰运行中的任务。
      const finished = [...this.#tasks.values()].filter(t => t.info.panelId === panelId && t.info.finishedAt)
        .sort((a, b) => b.info.finishedAt! - a.info.finishedAt!);
      for (const old of finished.slice(32)) this.#tasks.delete(old.info.id);
    });
    return this.#summary(task);
  }

  #summary({ info, run, error }: Task) {
    return {
      ...info, cursor: run.output.cursor, durationMs: (info.finishedAt ?? Date.now()) - info.createdAt,
      ...(error && { error }),
    };
  }

  #find(panelId: string, id: string) {
    const task = this.#tasks.get(id);
    if (!task || task.info.panelId !== panelId) throw new Error('终端任务不存在或已回收');
    return task;
  }

  getTaskStatus(panelId: string, id: string, options: ReadOptions = {}) {
    const task = this.#find(panelId, id);
    return { ...this.#summary(task), ...task.run.output.read(options) };
  }

  async cancelTask(panelId: string, id: string) {
    const task = this.#find(panelId, id);
    task.run.cancel();
    await task.run.done;
    return this.#summary(task);
  }

  listTasks(panelId: string) {
    return [...this.#tasks.values()].filter(t => t.info.panelId === panelId).map(t => this.#summary(t));
  }

  async close() {
    const tasks = [...this.#tasks.values()];
    for (const task of tasks) task.run.cancel();
    await Promise.all(tasks.map(task => task.run.done));
    this.#tasks.clear();
  }
}
