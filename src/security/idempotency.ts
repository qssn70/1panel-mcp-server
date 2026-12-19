import { hashArgs, type Operation } from './approval.js';

interface Cached<T> { hash: string; expires: number; value: T }

export class IdempotencyStore<T> {
  private readonly running = new Set<string>();
  private readonly cache = new Map<string, Cached<T>>();
  constructor(private readonly ttlSeconds: number, private readonly now = Date.now) {}

  async run(op: Operation, execute: () => Promise<T>, shouldCache: (value: T) => boolean = () => true) {
    for (const [key, entry] of this.cache) if (entry.expires <= this.now()) this.cache.delete(key);
    const explicit = op.args.idempotency_key;
    const hash = hashArgs(op.args);
    const key = JSON.stringify([op.toolName, op.panelIds, explicit === undefined ? ['args', hash] : ['key', explicit]]);
    if (this.running.has(key)) {
      throw new Error(explicit === undefined ? '相同写操作正在执行中，请勿重复提交' : '同幂等键请求正在执行中，请勿重复提交');
    }
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.hash !== hash) throw new Error('幂等键已绑定其他参数，请使用新键');
      return { value: cached.value, cached: true };
    }
    // 同步占位后才允许消费审批。未通过门禁抛出的错误不会写入结果缓存。
    this.running.add(key);
    try {
      const value = await execute();
      if (explicit !== undefined && shouldCache(value)) {
        this.cache.set(key, { hash, value, expires: this.now() + this.ttlSeconds * 1000 });
      }
      return { value, cached: false };
    } finally { this.running.delete(key); }
  }
}
