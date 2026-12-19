import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { MultiPanelManager } from '../../src/panel/manager.js';
import { panelConfigSchema } from '../../src/types/config.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.reverse()) await close();
  cleanups.length = 0;
});

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('未取得测试端口');
  return 'http://127.0.0.1:' + address.port;
}

function panel(url: string, id = 'a', overrides: Record<string, unknown> = {}) {
  return panelConfigSchema.parse({
    id, name: '测试-' + id, url, api_key: 'fixture-only-' + id, key_id: 'key-' + id,
    tags: [id, 'all'], ...overrides,
  });
}

function client(url: string, overrides: Record<string, unknown> = {}) {
  const manager = new MultiPanelManager([panel(url, 'a', overrides)]);
  cleanups.push(() => manager.close());
  return manager.resolvePanel(undefined, { isWrite: true });
}

function success(res: ServerResponse, data: unknown = { ok: true }) {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ code: 200, message: 'success', data }));
}

const get = { method: 'GET', path: '/test' } as const;
const post = { method: 'POST', path: '/update', body: { id: 1 } } as const;

describe('多面板路由与请求', () => {
  it('传递实时签名、路径、查询和 JSON，WS 地址不含凭据', async () => {
    const url = await serve(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      success(res, { headers: req.headers, path: req.url, body });
    });
    const api = client(url + '/gateway/api/v2/', { signature_version: 'hmac-sha256' });
    const { data } = await api.request<{ headers: Record<string, string>; path: string; body: string }>({
      ...post, query: { q: 'a+b', filter: [1, 2], empty: undefined },
    });
    const ts = data.headers['1panel-timestamp'];
    expect(Math.abs(Date.now() / 1000 - Number(ts))).toBeLessThan(5);
    expect(data.headers).toMatchObject({
      '1panel-token': createHmac('sha256', 'fixture-only-a').update('1panel:' + ts).digest('hex'),
      '1panel-key-id': 'key-a', '1panel-signature-version': 'hmac-sha256', 'content-type': 'application/json',
    });
    expect(data.path).toBe('/gateway/api/v2/update?q=a%2Bb&filter=1&filter=2');
    expect(data.body).toBe('{"id":1}');
    expect(api.buildWsUrl('/hosts/terminal/local', { cols: 120 })).toBe(
      url.replace('http:', 'ws:') + '/gateway/api/v2/hosts/terminal/local?cols=120');
    await expect(api.request({ ...get, path: '/../escape' })).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it('多面板写操作、未知和空 ID 均不回退，列表不泄露凭据', async () => {
    const url = 'https://example.test';
    const manager = new MultiPanelManager([
      panel(url, 'a', { default: true, name: '名称含 fixture-only-a' }), panel(url, 'b', { api_version: 'v1' }),
    ]);
    expect(() => manager.resolvePanel(undefined, { isWrite: true })).toThrow('panel_id');
    expect(() => manager.resolvePanel('c', { isWrite: false })).toThrow('未找到');
    expect(() => manager.resolvePanel('', { isWrite: true })).toThrow('未找到');
    expect(manager.resolvePanel(undefined, { isWrite: false }).getInfo().id).toBe('a');
    expect(JSON.stringify(manager.listPanels())).not.toMatch(/fixture-only|api_key|key_id/);
    expect(manager.listPanels()[0]?.name).toBe('名称含 [REDACTED]');
    expect(manager.getPanelsByFilter({ panelIds: ['a'], tags: ['b'] })).toHaveLength(0);
    expect(manager.getPanelsByFilter({ panelIds: [] })).toHaveLength(0);
    expect(manager.getPanelsByFilter({ tags: ['all'] })).toHaveLength(2);
    const legacy = manager.resolvePanel('b', { isWrite: true });
    await expect(legacy.request(post)).rejects.toThrow('1Panel v1 适配器尚未实现，当前版本仅完整支持 1Panel v2');
    expect((await manager.healthCheck('b')).health).toBe('unsupported');
  });

  it.each([
    [401, 'ErrApiConfigIPInvalid', '白名单'],
    [200, 'ErrApiConfigKeyTimeInvalid', 'NTP'],
    [200, 'ErrApiConfigStatus', '未开启'],
    [401, 'ErrApiConfigStatusInvalid', '未开启'],
    [200, '调用 API 接口 IP 不在白名单: <nil>', '出口 IP'],
    [200, 'Invalid API timestamp: <nil>', '时钟同步'],
    [403, 'invalid Origin', 'Sec-Fetch-Site'],
  ] as const)('诊断 HTTP %i %s，不回显响应正文', async (status, message, hint) => {
    const api = client(await serve((_, res) => {
      res.statusCode = status;
      res.end(JSON.stringify({ code: 401, message: message + ' fixture-only-a' }));
    }));
    await expect(api.request(get)).rejects.toThrow(hint);
    expect(api.getInfo().lastError).not.toContain('fixture-only');
    expect(api.getInfo().circuit).toBe('closed');
  });

  it('HTTP 500、业务 500、写型 GET 和超时不自动重试，返回结果未知', async () => {
    let count = 0;
    const url = await serve((req, res) => {
      count++;
      if (req.url?.endsWith('timeout')) return;
      res.statusCode = req.url?.endsWith('biz') ? 200 : req.method === 'GET' ? 503 : 500;
      res.end(JSON.stringify({ code: 500, message: 'failed' }));
    });
    const message = '请求结果未知，为防重复执行未自动重试，请先查询状态核实';
    for (const options of [post, { ...post, path: '/biz' }, { ...get, isWrite: true }, { ...post, path: '/timeout', timeoutMs: 150 }]) {
      await expect(client(url).request(options)).rejects.toMatchObject({
        resultUnknown: true, message: expect.stringContaining(message),
      });
    }
    expect(count).toBe(4);
  });

  it('只读 GET 遇断连和 503 后恢复，持续 502 最多三次，500 不重试', async () => {
    let count = 0;
    const api = client(await serve((req, res) => {
      count++;
      if (count === 1) return req.socket.destroy();
      if (count === 3) return success(res);
      res.statusCode = count === 2 ? 503 : req.url?.endsWith('error') ? 500 : 502;
      res.end('upstream unavailable');
    }));
    await expect(api.request(get)).resolves.toMatchObject({ data: { ok: true } });
    expect(count).toBe(3);
    await expect(api.request(get)).rejects.toMatchObject({ status: 502 });
    expect(count).toBe(6);
    await expect(api.request({ ...get, path: '/error' })).rejects.toMatchObject({ status: 500 });
    expect(count).toBe(7);
  });

  it('不跟随重定向转发认证头或重发写操作', async () => {
    let visits = 0;
    const other = await serve((_, res) => { visits++; success(res); });
    const api = client(await serve((_, res) => { res.writeHead(307, { location: other }); res.end(); }));
    await expect(api.request(post)).rejects.toMatchObject({ status: 307 });
    expect(visits).toBe(0);
  });

  it('A 面板离线熔断不影响 B，并在冷却后自动恢复', async () => {
    let now = 0;
    let calls = 0;
    let offline = true;
    const a = await serve((req, res) => {
      calls++;
      if (offline) req.socket.destroy();
      else success(res);
    });
    const b = await serve((req, res) => success(res, req.url));
    const manager = new MultiPanelManager([panel(a), panel(b, 'b')], {
      threshold: 1, cooldownMs: 50, now: () => now,
    });
    const [bad, good] = await manager.healthCheckAll();
    expect(bad).toMatchObject({ health: 'unhealthy', circuit: 'open', active: 0 });
    expect(good).toMatchObject({ health: 'healthy', circuit: 'closed', lastError: null });
    const api = manager.resolvePanel('a', { isWrite: false });
    await expect(api.request(get)).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
    expect(calls).toBe(3);
    expect((await manager.resolvePanel('b', { isWrite: false }).request(get)).data).toBe('/api/v2/test');
    now = 51;
    offline = false;
    expect((await manager.healthCheck('a'))).toMatchObject({ health: 'healthy', circuit: 'closed', lastError: null });
    expect(calls).toBe(4);
  });

  it('每个面板独立限流，等待中取消的写请求不发出', async () => {
    const active = new Map<string, number>();
    const peak = new Map<string, number>();
    let received = 0;
    let totalPeak = 0;
    const url = await serve(async (req, res) => {
      received++;
      const key = String(req.headers['1panel-key-id']);
      const n = (active.get(key) ?? 0) + 1;
      active.set(key, n);
      peak.set(key, Math.max(n, peak.get(key) ?? 0));
      totalPeak = Math.max(totalPeak, [...active.values()].reduce((a, b) => a + b));
      await delay(50);
      active.set(key, active.get(key)! - 1);
      success(res);
    });
    const manager = new MultiPanelManager([
      panel(url, 'a', { max_concurrency: 1 }), panel(url, 'b', { max_concurrency: 2 }),
    ]);
    const [a, b] = manager.getPanelsByFilter();
    const requests = Array.from({ length: 4 }, () => [a!.request(get), b!.request(get)]).flat();
    const control = new AbortController();
    const queued = a!.request({ ...post, signal: control.signal });
    expect(a!.getInfo()).toMatchObject({ active: 1, queued: 4 });
    control.abort();
    await expect(queued).rejects.toMatchObject({ code: 'CANCELLED', resultUnknown: false });
    await Promise.all(requests);
    expect(received).toBe(8);
    expect(Object.fromEntries(peak)).toEqual({ 'key-a': 1, 'key-b': 2 });
    expect(totalPeak).toBe(3);
    expect(a!.getInfo()).toMatchObject({ active: 0, queued: 0 });
  });
});

describe('文件传输', () => {
  it('multipart 上传保留字段、文件名及文件字节', async () => {
    const api = client(await serve(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      success(res, { type: req.headers['content-type'], raw });
    }));
    const { data } = await api.uploadFile<{ raw: string; type: string }>({
      path: '/files/upload', file: Buffer.from('upload-fixture'), filename: 'demo.txt', fields: { path: '/tmp' },
    });
    expect(data.type).toMatch(/^multipart\/form-data; boundary=/);
    expect(data.raw).toContain('name="path"\r\n\r\n/tmp');
    expect(data.raw).toContain('name="file"; filename="demo.txt"');
    expect(data.raw).toContain('upload-fixture');
  });

  it('文本和二进制均返回 base64，拒绝超限的定长和分块响应', async () => {
    const api = client(await serve((req, res) => {
      res.setHeader('content-disposition', "attachment; filename*=UTF-8''%E6%B5%8B.txt");
      res.setHeader('content-type', 'text/plain');
      if (req.url?.endsWith('/chunk')) res.write('abc');
      res.end(Buffer.from([0, 255, 128]));
    }));
    for (const responseMode of ['text', 'binary'] as const) {
      expect(await api.downloadFile({ ...get, responseMode })).toEqual({
        size: 3, base64: 'AP+A', contentType: 'text/plain', filename: '测.txt',
      });
    }
    await expect(api.downloadFile({ ...get, maxBytes: 2 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(api.downloadFile({ ...get, maxBytes: 4, path: '/chunk' })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('下载遇 HTTP 200 业务错误不将其编码成文件', async () => {
    const api = client(await serve((_, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 401, message: 'ErrApiConfigKeyTimeInvalid' }));
    }));
    await expect(api.downloadFile(get)).rejects.toThrow('NTP');
  });
});

it.each([
  [200, 401, 'API 接口密钥错误'],
  [200, 401, 'Unauthorized'],
  [401, 401, 'Unauthorized'],
  [200, 400, 'ErrApiConfigKeyInvalid'],
] as const)('HTTP %i 业务码 %i %s 仅对 HMAC 增加旧版签名提示', async (status, code, message) => {
  const versions: unknown[] = [];
  const url = await serve((req, res) => {
    versions.push(req.headers['1panel-signature-version']);
    res.writeHead(status).end(JSON.stringify({ code, message: message + ' private-canary' }));
  });
  const hint = '若目标 1Panel 版本低于 v2.6，请将 signature_version 设为 md5';
  const hmac = client(url, { signature_version: 'hmac-sha256' });
  await expect(hmac.request(get)).rejects.toThrow(hint);
  expect(hmac.getInfo().lastError).toContain(hint);
  expect(hmac.getInfo().lastError).not.toContain('private-canary');
  const standard = client(url);
  await expect(standard.request(get)).rejects.toThrow();
  expect(standard.getInfo().lastError).not.toContain(hint);
  expect(versions).toEqual(['hmac-sha256', 'md5']);
});
