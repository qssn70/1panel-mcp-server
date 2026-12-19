import type { AppConfig } from '../types/config.js';
import { PanelApiError } from '../types/panel.js';
import { defaults } from '../config/defaults.js';

export interface BatchTarget { targetId: string; targetName: string }
export interface BatchOptions {
  max_concurrency?: number;
  continue_on_error?: boolean;
  fail_fast?: boolean;
  timeout_ms?: number;
  signal?: AbortSignal;
}

export interface BatchResult<T> extends BatchTarget {
  ok: boolean;
  data?: T;
  error?: string;
  resultUnknown?: boolean;
  skipped?: boolean;
}

/** 目标已响应但业务失败时，仍保留诊断数据。 */
export class BatchFailure<T> {
  constructor(readonly error: string, readonly data: T) {}
}

export async function runBatch<T extends BatchTarget, R>(
  targets: readonly T[], execute: (target: T, signal: AbortSignal) => Promise<R | BatchFailure<R>>,
  options: BatchOptions = {}, config: AppConfig['batch'] = defaults.batch,
) {
  const started = Date.now();
  const concurrency = options.max_concurrency ?? config.default_max_concurrency;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('并发数必须为正整数');
  const failFast = options.fail_fast || !(options.continue_on_error ?? config.default_continue_on_error);
  let next = 0, failed = 0, succeeded = 0;
  const results: BatchResult<R>[] = targets.map(({ targetId, targetName }) =>
    ({ targetId, targetName, ok: false, skipped: true, error: '未执行' }));

  async function worker() {
    while (next < targets.length && !(failFast && failed) && !options.signal?.aborted) {
      const index = next++;
      const target = targets[index]!;
      const { targetId, targetName } = target;
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      const timer = options.timeout_ms && setTimeout(() => controller.abort(), options.timeout_ms);
      try {
        const cancelled = new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(new PanelApiError(
            controller.signal.aborted ? '目标执行超时，请先核实状态' : '已取消，请先核实状态',
            'ABORTED', undefined, true)), { once: true });
        });
        const data = await Promise.race([execute(target, signal), cancelled]);
        if (data instanceof BatchFailure) {
          results[index] = { targetId, targetName, ok: false, error: data.error, data: data.data };
          failed++;
        } else {
          results[index] = { targetId, targetName, ok: true, data };
          succeeded++;
        }
      } catch (error) {
        results[index] = { targetId, targetName, ok: false,
          error: error instanceof Error ? error.message : '目标操作失败',
          ...(error instanceof PanelApiError && error.resultUnknown ? { resultUnknown: true } : {}) };
        failed++;
      } finally { if (timer) clearTimeout(timer); }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return { total: targets.length, succeeded, failed, skipped: targets.length - succeeded - failed,
    durationMs: Date.now() - started, results };
}
