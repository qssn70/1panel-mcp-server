import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { MultiPanelManager } from '../../src/panel/manager.js';
import { Redactor } from '../../src/security/redactor.js';
import { TerminalSessionManager } from '../../src/terminal/index.js';
import { configSchema } from '../../src/types/config.js';

const mock = vi.hoisted(() => ({ connect: vi.fn(), setWindow: vi.fn(), end: vi.fn() }));
vi.mock('ssh2', () => ({
  Client: class extends EventEmitter {
    connect(options: unknown) {
      mock.connect(options);
      queueMicrotask(() => this.emit('ready'));
    }
    shell(_: unknown, cb: (err: null, channel: PassThrough) => void) {
      cb(null, Object.assign(new PassThrough(), { stderr: new PassThrough(), setWindow: mock.setWindow }));
    }
    end() { mock.end(); }
  },
}));

const password = 'password-CANARY';
const privateKey = 'privateKey-CANARY';
const passPhrase = 'passPhrase-CANARY';
const host = {
  user: 'ops', addr: 'example.test', authMode: 'password', rememberPassword: true,
  password, privateKey, passPhrase,
};
const target = { mode: 'ssh', hostId: 41 } as const;
const direct = { transport: 'ssh' } as const;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.clearAllMocks();
});

function setup(global = false, enabled = false, url = 'http://localhost') {
  const config = configSchema.parse({
    panels: [{ id: 'p', name: '面板', api_key: 'panel-test-api-key', url, ssh_fallback: { enabled, default_port: 2222 } }],
    terminal: { ssh_fallback_enabled: global },
  });
  const panels = new MultiPanelManager(config.panels);
  const panel = panels.resolvePanel('p', { isWrite: true });
  const request = vi.spyOn(panel, 'request').mockResolvedValue({ status: 200, code: 200, message: '', data: host });
  const manager = new TerminalSessionManager(config, panels, new Redactor());
  cleanup.push(async () => { manager.close(); await panels.close(); });
  return { request, manager };
}

it.each([[false, false], [true, false], [false, true]])('双重开关 %s/%s 未全部开启，禁止读取凭据', async (global, enabled) => {
  const { manager, request } = setup(global, enabled);
  await expect(manager.openSession('p', target, direct)).rejects.toThrow('未启用');
  expect(request).not.toHaveBeenCalled();
  expect(mock.connect).not.toHaveBeenCalled();
});

it('非 SSH 目标不能启用直连', async () => {
  const { manager, request } = setup(true, true);
  await expect(manager.openSession('p', { mode: 'local' }, direct)).rejects.toThrow('仅远程');
  expect(request).not.toHaveBeenCalled();
});

it.each(['password', 'key'])('凭据仅用于 ssh2 的 %s 连接，复用统一输入、输出与窗口接口', async authMode => {
  const { manager, request } = setup(true, true);
  request.mockResolvedValue({ status: 200, code: 200, message: '', data: { ...host, authMode } });
  const info = await manager.openSession('p', target, direct);
  expect(request).toHaveBeenCalledWith({ method: 'POST', path: '/hosts/info', body: { id: 41 }, isWrite: false });
  expect(info.transport).toBe('ssh');
  const credentials = mock.connect.mock.calls[0]![0];
  expect(credentials).toMatchObject({
    username: host.user, host: host.addr, port: 2222,
    ...(authMode === 'password' ? { password } : { privateKey, passphrase: passPhrase }),
  });
  expect(credentials).not.toHaveProperty(authMode === 'password' ? 'privateKey' : 'password');
  expect(JSON.stringify([info, manager.listSessions('p')])).not.toMatch(/CANARY/);
  const echo = await manager.sendInput('p', info.id, 'echo hello', { key: 'enter', waitMs: 5 });
  expect(echo.output).toBe('echo hello\r');
  manager.resizeSession('p', info.id, 120, 50);
  expect(mock.setWindow).toHaveBeenCalledWith(50, 120, 0, 0);
  manager.closeSession('p', info.id);
  expect(mock.end).toHaveBeenCalledOnce();
});

it.each([
  [{ rememberPassword: false }, '未保存'],
  [{ authMode: 'passwordless' }, '免密'],
  [{ password: '' }, '密码或私钥'],
] as const)('拒绝无法直连的主机 %j', async (change, message) => {
  const { manager, request } = setup(true, true);
  request.mockResolvedValue({ status: 200, code: 200, message: '', data: { ...host, ...change } });
  await expect(manager.openSession('p', target, direct)).rejects.toThrow(message);
  expect(mock.connect).not.toHaveBeenCalled();
  expect(manager.listSessions('p')).toEqual([]);
});

it('面板读取和 SSH 连接异常不向错误、日志和列表转发原始凭据', async () => {
  const { manager, request } = setup(true, true);
  const log = vi.spyOn(process.stderr, 'write');
  const unsafe = new Error([password, privateKey, passPhrase].join(' '));
  request.mockRejectedValueOnce(unsafe);
  mock.connect.mockImplementationOnce(() => { throw unsafe; });
  for (const expected of ['读取 SSH 主机配置失败', 'SSH 直连失败']) {
    const error = await manager.openSession('p', target, direct).catch(e => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(expected);
    expect(error.stack).not.toMatch(/CANARY/);
    expect(error.cause).toBeUndefined();
    expect(manager.listSessions('p')).toEqual([]);
  }
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/CANARY/);
});

it.each([
  [502, 502, true], [403, 403, false], [404, 404, true], [404, 403, false],
] as const)('WebSocket 新端点 %i、经典端点 %i 时仅代理不可用允许 SSH 兜底', async (status, classicStatus, fallback) => {
  const paths: string[] = [];
  const http = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    paths.push(url.pathname);
    res.writeHead(url.pathname === '/api/v2/hosts/terminal' ? classicStatus : status).end();
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  cleanup.push(async () => { http.close(); await once(http, 'close'); });
  const addr = http.address();
  if (!addr || typeof addr === 'string') throw new Error('监听失败');
  const { manager, request } = setup(true, true, 'http://127.0.0.1:' + addr.port);
  const result = manager.openSession('p', target);
  if (fallback) {
    await expect(result).resolves.toMatchObject({ transport: 'ssh' });
    expect(request).toHaveBeenCalledTimes(1);
  } else {
    await expect(result).rejects.toThrow('鉴权');
    expect(request).not.toHaveBeenCalled();
  }
  expect(paths).toEqual(status === 404
    ? ['/api/v2/hosts/terminal/ssh', '/api/v2/hosts/terminal'] : ['/api/v2/hosts/terminal/ssh']);
});
