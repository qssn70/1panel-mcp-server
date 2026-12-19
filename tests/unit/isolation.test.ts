import { expect, it } from 'vitest';
import { Semaphore } from '../../src/panel/concurrency.js';
import { CircuitBreaker } from '../../src/panel/circuit-breaker.js';

it('等待超时或取消后不占队列，重复释放不会多放行', async () => {
  const gate = new Semaphore(1);
  const release = await gate.acquire();
  const controller = new AbortController();
  const cancelled = gate.acquire(controller.signal);
  const timeout = gate.acquire(AbortSignal.timeout(20));
  const next = gate.acquire();
  expect(gate.queued).toBe(3);
  controller.abort('private reason');
  await expect(cancelled).rejects.toMatchObject({ code: 'CANCELLED', message: '面板请求已取消' });
  await expect(timeout).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(gate.queued).toBe(1);
  release();
  release();
  const last = await next;
  expect(gate.active).toBe(1);
  last();
  expect(gate.active).toBe(0);
});

it('半开只放一个探测，过期响应不能关闭熔断器，成功后恢复', () => {
  let time = 0;
  const breaker = new CircuitBreaker({ threshold: 2, cooldownMs: 10, now: () => time });
  const old = breaker.begin();
  breaker.begin()('failure');
  breaker.begin()('success');
  breaker.begin()('failure');
  expect(breaker.state).toBe('closed');
  breaker.begin()('failure');
  expect(old('success')).toBe(false);
  expect(breaker.state).toBe('open');
  time = 10;
  expect(breaker.state).toBe('half_open');
  const probe = breaker.begin();
  expect(() => breaker.begin()).toThrow('熔断');
  probe('failure');
  expect(breaker.state).toBe('open');
  time = 20;
  breaker.begin()('success');
  expect(breaker.state).toBe('closed');
});
