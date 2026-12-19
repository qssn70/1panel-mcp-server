import { PanelApiError, type CircuitBreakerState } from '../types/panel.js';

export interface CircuitOptions {
  threshold?: number;
  cooldownMs?: number;
  now?: () => number;
}

export class CircuitBreaker {
  #failures = 0;
  #generation = 0;
  #retryAt: number | null = null;
  #probing = false;
  readonly #threshold: number;
  readonly #cooldown: number;
  readonly #now: () => number;

  constructor({ threshold = 3, cooldownMs = 30_000, now = Date.now }: CircuitOptions = {}) {
    if (!Number.isSafeInteger(threshold) || threshold < 1 || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new RangeError('熔断阈值或冷却时间无效');
    }
    this.#threshold = threshold;
    this.#cooldown = cooldownMs;
    this.#now = now;
  }

  get state(): CircuitBreakerState {
    if (this.#retryAt === null) return 'closed';
    return this.#now() < this.#retryAt ? 'open' : 'half_open';
  }

  assertAvailable() {
    if (this.state === 'open' || this.#probing) {
      throw new PanelApiError('面板已熔断，请稍后重试', 'CIRCUIT_OPEN');
    }
  }

  // 每个逻辑请求计一次，熔断前发出的旧请求不得覆盖新的探测结果。
  begin() {
    this.assertAvailable();
    this.#probing = this.state === 'half_open';
    const generation = this.#generation;
    return (outcome: 'failure' | 'success' | 'ignore') => {
      if (generation !== this.#generation) return false;
      this.#probing = false;
      if (outcome === 'success') {
        this.#failures = 0;
        this.#retryAt = null;
      } else if (outcome === 'failure' && ++this.#failures >= this.#threshold) {
        this.#retryAt = this.#now() + this.#cooldown;
        this.#generation++;
      }
      return true;
    };
  }
}
