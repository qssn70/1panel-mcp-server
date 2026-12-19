import { PanelApiError } from '../types/panel.js';

type Release = () => void;

export function abortError(signal: AbortSignal): PanelApiError {
  return signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
    ? new PanelApiError('面板请求超时', 'TIMEOUT')
    : new PanelApiError('面板请求已取消', 'CANCELLED');
}

export class Semaphore {
  #active = 0;
  #queue = new Set<() => void>();

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('并发上限必须为正整数');
  }

  get active() { return this.#active; }
  get queued() { return this.#queue.size; }

  acquire(signal?: AbortSignal): Promise<Release> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(abortError(signal));
      const cancel = () => {
        this.#queue.delete(grant);
        reject(abortError(signal!));
      };
      const grant = () => {
        this.#queue.delete(grant);
        signal?.removeEventListener('abort', cancel);
        this.#active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.#active--;
          this.#queue.values().next().value?.();
        });
      };
      if (this.#active < this.limit) grant();
      else {
        this.#queue.add(grant);
        signal?.addEventListener('abort', cancel, { once: true });
      }
    });
  }
}
