import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { MultiPanelManager } from '../../src/panel/manager.js';
import { buildAuthHeaders } from '../../src/panel/signer.js';
import { Redactor } from '../../src/security/redactor.js';
import { configSchema, type AppConfig } from '../../src/types/config.js';
import { WsUnavailableError } from '../../src/terminal/ws-client.js';
import { Logger } from '../../src/utils/logger.js';
import {
  TerminalWsClient, RingBuffer, createTerminalToolkit, decodeFrame, encodeCmd, encodeResize, stripAnsi,
} from '../../src/terminal/index.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(overrides: Partial<AppConfig['terminal']> = {}, handshake?: (path: string, index: number) => number) {
  const requests: IncomingMessage[] = [];
  const server = new WebSocketServer({
    port: 0, host: '127.0.0.1',
    verifyClient({ req }, accept) {
      const index = requests.push(req) - 1;
      const status = handshake?.(req.url!.split('?')[0]!, index) ?? 101;
      if (status === 101) accept(true);
      else accept(false, status);
    },
  });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address === 'string' || !address) throw new Error('测试服务器启动失败');
  const url = 'http://127.0.0.1:' + address.port;
  const config = configSchema.parse({
    panels: ['p', 'q'].map(id => ({ id, url, name: id, api_key: 'test-panel-secret' })),
    terminal: { revalidate_grace_ms: 1500, ...overrides },
  });
  const panelManager = new MultiPanelManager(config.panels);
  const panel = panelManager.resolvePanel('p', { isWrite: true });
  const redactor = new Redactor(['secret-registered']);
  const kit = createTerminalToolkit({ config, panelManager, redactor, logger: new Logger() });
  const sockets: WebSocket[] = [];
  const inputs: string[] = [];
  const remote = randomUUID();
  const hello = JSON.stringify({ type: 'session', id: remote });
  const codes: number[] = [];
  const frames: { type: string }[] = [];
  let pings = 0;
  const mock = {
    hello, remote, sockets, requests, inputs, frames, codes, panel, config, kit, server,
    pings: () => pings,
    connected: (ws: WebSocket, index: number) => { if (index >= 0) ws.send(hello); },
    input: (ws: WebSocket, data: string) => ws.send(encodeCmd(data)),
    client: () => new TerminalWsClient(panel, { mode: 'local' }, {
      cols: 100, rows: 40, timeoutMs: 500, revalidateGraceMs: config.terminal.revalidate_grace_ms,
      tls: config.panels[0]!.tls, heartbeatMs: 15, retryMs: 20,
    }),
    call: async (name: string, args: Record<string, unknown>) => kit.handlers.get(name)!(args, {
      tool: kit.definitions.find(d => d.name === name)!, panelId: 'p', requestId: randomUUID(),
    }),
  };
  server.on('connection', ws => {
    sockets.push(ws);
    ws.on('close', code => codes.push(code));
    ws.on('ping', () => pings++);
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      if (frame.type === 'cmd') {
        const data = Buffer.from(frame.data, 'base64').toString();
        inputs.push(data);
        mock.input(ws, data);
      }
    });
    mock.connected(ws, sockets.length - 1);
  });
  cleanup.push(async () => {
    await kit.close();
    await panelManager.close();
    for (const ws of sockets) ws.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return mock;
}

const query = (req: IncomingMessage) => new URL(req.url!, 'http://localhost').searchParams;
const waitFor = (check: () => void) => vi.waitFor(check, { interval: 5, timeout: 2000 });

it('协议拒绝损坏的帧，UTF-8 字节环覆盖后从完整字符分页', () => {
  for (const bad of ['null', '{', '{"type":"cmd","data":"!"}', '{"type":"session","id":42}']) {
    expect(decodeFrame(bad)).toBeNull();
  }
  expect(decodeFrame(encodeCmd('中文'))).toEqual({ type: 'cmd', data: '中文' });
  expect(JSON.parse(encodeResize(70, 20))).toEqual({ type: 'resize', cols: 70, rows: 20 });
  expect(stripAnsi('\x1b[2J\x1b[32m绿色\x1b[0m\r\n')).toBe('绿色\n');
  const ring = new RingBuffer(8);
  ring.append('中🙂');
  ring.append('abc');
  const first = ring.read(0, 1);
  expect(first).toEqual({ output: '🙂', cursor: 7, truncated: true, hasMore: true });
  expect(ring.read(first.cursor)).toEqual({ output: 'abc', cursor: 10, truncated: false, hasMore: false });
  ring.append('1234567890');
  expect(ring.read(10)).toMatchObject({ output: '34567890', cursor: 20, truncated: true });
});

it('4410 后重新签名、保留原查询，等待 session 才发送队列并完整接收跨帧重放', async () => {
  const f = await fixture();
  const original = f.panel.buildAuthHeaders.bind(f.panel);
  vi.spyOn(f.panel, 'buildAuthHeaders').mockImplementation(ts => ({
    ...original(ts), oRiGin: 'https://example.invalid', 'SEC-FETCH-SITE': 'cross-site',
  }));
  const client = f.client();
  cleanup.push(async () => client.close());
  let output = '';
  client.onData(text => { output += text; });
  f.connected = (ws, index) => {
    if (!index) ws.send(f.hello);
    if (index === 1) ws.terminate();
  };
  await client.connect();
  const first = f.sockets[0]!;
  expect(f.requests[0]!.url).toContain('/api/v2/hosts/terminal/local?');
  await waitFor(() => {
    expect(f.pings()).toBeGreaterThan(0);
    expect(f.frames).toContainEqual({ type: 'heartbeat', timestamp: expect.any(Number) });
  });
  first.send(encodeCmd('前\n重复\n'));
  first.send(JSON.stringify({ type: 'ai_notice', message: '不能出现', level: 'info' }));
  const bytes = Buffer.from('中');
  const part = (b: Buffer) => JSON.stringify({ type: 'cmd', data: b.toString('base64') });
  first.send(part(bytes.subarray(0, 1)));
  first.close(4410);
  await waitFor(() => expect(client.getState()).toBe('revalidating'));
  client.write('队列一');
  client.resize(85, 28);
  client.write('队列二');
  await waitFor(() => expect(f.sockets).toHaveLength(3));
  expect(f.inputs).toEqual([]);
  const resumed = f.sockets[2]!;
  resumed.send(f.hello);
  resumed.send(part(bytes.subarray(1)));
  resumed.send(encodeCmd('\n重复\n'));
  await waitFor(() => expect(output).toBe('前\n重复\n中\n重复\n队列一队列二'));
  expect(client.getState()).toBe('active');
  expect(f.inputs).toEqual(['队列一', '队列二']);
  expect(f.frames.filter(frame => frame.type !== 'heartbeat')).toEqual([
    JSON.parse(encodeCmd('队列一')), JSON.parse(encodeResize(85, 28)), JSON.parse(encodeCmd('队列二')),
  ]);
  const timestamps = new Set();
  for (const [i, req] of f.requests.entries()) {
    expect(req.headers.origin).toBeUndefined();
    expect(req.headers['sec-fetch-site']).toBeUndefined();
    const ts = Number(req.headers['1panel-timestamp']);
    timestamps.add(ts);
    expect(req.headers['1panel-token']).toBe(buildAuthHeaders(f.config.panels[0]!, ts)['1Panel-Token']);
    expect(Object.fromEntries(query(req))).toEqual({
      cols: '100', rows: '40', terminalPersistent: 'true',
      ...(i && { session: f.remote, terminalRevalidate: '1' }),
    });
  }
  expect(timestamps.size).toBe(3);
  client.close();
  await waitFor(() => expect(f.codes).toContain(1000));
});

it('容器仅允许纯净路径，续租保留小写 containerid、用户和原尺寸，SSH 复用主机 ID', async () => {
  const f = await fixture();
  const manager = f.kit.sessionManager;
  const target = { mode: 'container', containerId: 'abc', command: '/bin/bash', user: 'app' } as const;
  for (const command of ['/bin/sh -c', 'bash', '/bin/sh;id', '/bin/sh|id', '/bin/sh$(id)']) {
    await expect(manager.openSession('p', { ...target, command })).rejects.toThrow('绝对路径');
  }
  const session = await manager.openSession('p', target);
  manager.resizeSession('p', session.id, 80, 24);
  await waitFor(() => expect(f.frames).toContainEqual({ type: 'resize', cols: 80, rows: 24 }));
  f.sockets[0]!.close(4410);
  await waitFor(() => expect(f.requests).toHaveLength(2));
  for (const [i, req] of f.requests.entries()) {
    expect(req.url).toContain('/hosts/terminal/container?');
    expect(Object.fromEntries(query(req))).toEqual({
      source: 'container', containerid: 'abc', command: '/bin/bash', user: 'app',
      cols: '120', rows: '40', terminalPersistent: 'true',
      ...(i && { session: f.remote, terminalRevalidate: '1' }),
    });
  }
  const request = vi.spyOn(f.panel, 'request');
  await manager.openSession('p', { mode: 'ssh', hostId: 17 });
  expect(f.requests[2]!.url).toContain('/hosts/terminal/ssh?');
  expect(query(f.requests[2]!).get('id')).toBe('17');
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ['database', { database_type: 'mysql' }, { database: 'demo', databaseType: 'mysql' }],
  ['redis', { from: 'remote' }, { name: 'demo', from: 'remote' }],
  ['ollama', {}, { name: 'demo' }],
] as const)('应用交互终端 %s 使用对应上游参数', async (source, params, expected) => {
  const f = await fixture();
  expect(await f.call('terminal_session_open', { mode: 'container', source, name: 'demo', ...params })).toMatchObject({ ok: true });
  expect(Object.fromEntries(query(f.requests[0]!))).toMatchObject({ source, ...expected });
});

it.each([[4404, '不存在'], [4409, '抢占']] as const)('明确报告不可恢复的 %d', async (code, message) => {
  const f = await fixture();
  const client = f.client();
  const failure = vi.fn();
  client.onError(failure);
  await client.connect();
  f.sockets[0]!.close(code);
  await waitFor(() => expect(client.getState()).toBe('failed'));
  expect(failure.mock.calls[0]![0].message).toContain(message);
  expect(f.sockets).toHaveLength(1);
});

it('意外断连按原会话恢复，续租无首帧时受总宽限期约束', async () => {
  const f = await fixture({ revalidate_grace_ms: 140 });
  const request = vi.spyOn(f.panel, 'request').mockResolvedValue({ status: 200, code: 200, message: '', data: null });
  const client = f.client();
  await client.connect();
  f.sockets[0]!.terminate();
  await waitFor(() => expect(f.sockets).toHaveLength(2));
  expect(query(f.requests[1]!).get('session')).toBe(f.remote);
  expect(query(f.requests[1]!).has('terminalRevalidate')).toBe(false);
  f.connected = () => {};
  f.sockets[1]!.close(4410);
  await waitFor(() => expect(client.getState()).toBe('failed'));
  expect(f.sockets).toHaveLength(3);
  expect(request).toHaveBeenCalledOnce();
});

it('会话排他配额、跨面板隔离、快捷键、分页、脱敏及空闲回收', async () => {
  const f = await fixture({ max_sessions_per_panel: 1, session_idle_timeout_ms: 250 });
  const m = f.kit.sessionManager;
  const opening = m.openSession('p', { mode: 'local' });
  await expect(m.openSession('p', { mode: 'local' })).rejects.toThrow('上限');
  const { id } = await opening;
  expect(() => m.readOutput('q', id)).toThrow('不存在');
  expect(m.listSessions('q')).toEqual([]);
  await m.openSession('q', { mode: 'local' });
  f.sockets[0]!.send(encodeCmd('\x1b[32m中文\x1b[0m\nsecret-reg'));
  f.sockets[0]!.send(encodeCmd('istered test-panel-secret token=rawtoken\n-----BEGIN OPENSSH PRI'));
  f.sockets[0]!.send(encodeCmd('VATE KEY-----\nprivate-content\n-----END OPENSSH PRIVATE KEY-----\n结束'));
  await waitFor(() => expect(m.readOutput('p', id).output).toContain('结束'));
  const page = m.readOutput('p', id, { maxChars: 1 });
  expect(page.output).toBe('中');
  const rest = m.readOutput('p', id, { cursor: page.cursor }).output;
  expect(rest).toMatch(/^文\n\[REDACTED\]/);
  expect(rest).not.toMatch(/secret|private-content|PRIVATE KEY|rawtoken/);
  expect(m.readOutput('p', id, { stripAnsi: false }).output).toContain('\x1b[32m');
  for (const key of ['ctrl_c', 'ctrl_d', 'ctrl_z', 'enter'] as const) await m.sendInput('p', id, '', { key });
  await waitFor(() => expect(f.inputs).toEqual(['\x03', '\x04', '\x1a', '\r']));
  await waitFor(() => expect(m.listSessions('p')).toEqual([]));
  expect(() => m.readOutput('p', id)).toThrow('回收');
});

it('terminal_exec 用真实 sh 验证引号、多行、非零退出、回显与跨帧哨兵，关闭临时会话', async () => {
  const f = await fixture();
  f.input = (ws, wrapped) => {
    ws.send(encodeCmd('$ ' + wrapped + '\n'));
    const result = execFileSync('/bin/sh', ['-c', wrapped.trimEnd()], { encoding: 'utf8' });
    for (const ch of result.replaceAll('\n', '\r\n')) ws.send(encodeCmd(ch));
  };
  const result = await f.call('terminal_exec', {
    mode: 'local', command: "printf '第一行\\n第二行\\n'; printf '末尾'; exit 17", timeout_ms: 1500,
  });
  expect(result).toMatchObject({ ok: true, data: {
    output: '第一行\n第二行\n末尾', exitCode: 17, timedOut: false, truncated: false,
  } });
  await waitFor(() => expect(f.codes).toContain(1000));
  expect(f.kit.sessionManager.listSessions('p')).toEqual([]);
});

it('命令超时中断并释放配额', async () => {
  const f = await fixture({ max_sessions_per_panel: 1 });
  f.input = () => {};
  const result = await f.kit.sessionManager.execCommand('p', { mode: 'local' }, 'sleep 1', { timeoutMs: 150 });
  expect(result).toMatchObject({ timedOut: true, exitCode: null });
  await waitFor(() => expect(f.inputs).toContain('\x03'));
  await f.kit.sessionManager.openSession('p', { mode: 'local' });
});

it('后台任务跨 4410 增量读取、退出与取消，不受交互空闲超时影响', async () => {
  const f = await fixture({ session_idle_timeout_ms: 40 });
  const m = f.kit.taskManager;
  f.input = () => {};
  const { id } = await m.startTask('p', { mode: 'local' }, 'build');
  expect(() => m.getTaskStatus('q', id)).toThrow('不存在');
  await waitFor(() => expect(f.inputs).toHaveLength(1));
  const marker = /__MCP_START_(\w+?)__/.exec(f.inputs[0]!)![1];
  f.sockets[0]!.send(encodeCmd('__MCP_START_' + marker + '__\r\n阶段一'));
  await waitFor(() => expect(m.getTaskStatus('p', id).output).toBe('阶段一'));
  const { cursor } = m.getTaskStatus('p', id);
  f.sockets[0]!.close(4410);
  await waitFor(() => expect(f.sockets).toHaveLength(2));
  f.sockets[1]!.send(encodeCmd('阶段二'));
  await waitFor(() => expect(m.getTaskStatus('p', id, { cursor }).output).toBe('阶段二'));
  const next = m.getTaskStatus('p', id, { cursor }).cursor;
  f.sockets[1]!.send(encodeCmd('完成\r\n__MCP_EXIT_' + marker + '_0__\r\n$ '));
  await waitFor(() => expect(m.getTaskStatus('p', id, { cursor: next })).toMatchObject({
    status: 'completed', exitCode: 0, output: '完成', durationMs: expect.any(Number),
  }));
  const second = await m.startTask('p', { mode: 'local' }, 'long');
  const cancelled = await m.cancelTask('p', second.id);
  expect(cancelled.status).toBe('cancelled');
  expect(f.inputs.at(-1)).toBe('\x03');
  expect(m.listTasks('p')).toHaveLength(2);
  expect(m.listTasks('q')).toHaveLength(0);
});

it('工具元数据与 SSH 主机白名单，过滤明文、未知字段和嵌套凭据', async () => {
  const f = await fixture();
  expect(f.kit.definitions).toHaveLength(11);
  for (const def of f.kit.definitions) {
    expect(def.name).toMatch(/^terminal_.{1,31}$/);
    expect(def.description).toMatch(/^[^.]{1,60}\./);
    expect(def.searchHint).toMatch(/^[ -~]+$/);
    expect(JSON.stringify(def.inputSchema)).not.toContain('$ref');
    expect(f.kit.handlers.has(def.name)).toBe(true);
    expect(def.isWrite).toBe(def.permission !== 'readonly');
  }
  const host = { id: 12, addr: 'localhost', port: 22, name: 'test', user: 'app', authMode: 'key', groupID: 7 };
  const request = vi.spyOn(f.panel, 'request').mockResolvedValue({
    status: 200, code: 200, message: 'leak', data: { total: 1, items: [{
      ...host, password: 'pass', privateKey: 'pem', passPhrase: 'phrase', unknown: 'leak', groupBelong: { password: 'pass' },
    }] },
  });
  expect(await f.call('terminal_ssh_hosts', {})).toEqual({ ok: true, data: { total: 1, items: [host] } });
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/hosts/search', isWrite: false }));
  expect(await f.call('terminal_session_list', { panel_id: 'q' })).toMatchObject({ ok: false });
});

it('续租窗口主动关闭时释放已脱离的远端会话，丢弃队列', async () => {
  const f = await fixture();
  const request = vi.spyOn(f.panel, 'request').mockResolvedValue({ status: 200, code: 200, message: '', data: null });
  const client = f.client();
  await client.connect();
  f.sockets[0]!.close(4410);
  await waitFor(() => expect(client.getState()).toBe('revalidating'));
  client.write('待发送');
  client.close();
  expect(request).toHaveBeenCalledExactlyOnceWith({
    method: 'POST', path: '/hosts/terminal/sessions/close', isWrite: true, body: { id: f.remote },
  });
  expect(client.getState()).toBe('closed');
  expect(f.inputs).toEqual([]);
});

it('等待首帧也受命令超时限制，不向迟到的会话发送命令', async () => {
  const f = await fixture({ max_sessions_per_panel: 1 });
  f.connected = () => {};
  const manager = f.kit.sessionManager;
  const result = await manager.execCommand('p', { mode: 'local' }, 'echo late', { timeoutMs: 60 });
  expect(result).toMatchObject({ exitCode: null, output: '', timedOut: true });
  expect(f.inputs).toEqual([]);
  f.connected = ws => ws.send(f.hello);
  await manager.openSession('p', { mode: 'local' });
});

it('任务流超过环形缓冲区时旧游标明确截断，PEM 头被覆盖也不泄露内容', async () => {
  const f = await fixture({ ring_buffer_bytes: 24 });
  f.input = (ws, data) => {
    const marker = /__MCP_START_(\w+?)__/.exec(data)![1];
    ws.send(encodeCmd('__MCP_START_' + marker + '__\n' + 'X'.repeat(60) + '\n-----BEGIN PRIVATE KEY-----\n'));
    ws.send(encodeCmd('sensitive-content\n'.repeat(20) + '-----END PRIVATE KEY-----\n尾部\n__MCP_EXIT_' + marker + '_9__\n'));
  };
  const m = f.kit.taskManager;
  const { id } = await m.startTask('p', { mode: 'local' }, 'example');
  await waitFor(() => expect(m.getTaskStatus('p', id)).toMatchObject({
    exitCode: 9, status: 'failed', truncated: true, output: expect.stringContaining('尾部'),
  }));
  expect(m.getTaskStatus('p', id).output).not.toContain('content');
});

it('1006 重连期间收到 4410，下一次握手携带原会话和续租标记', async () => {
  const f = await fixture();
  const client = f.client();
  cleanup.push(async () => client.close());
  f.connected = (ws, index) => {
    if (index === 1) ws.close(4410);
    else ws.send(f.hello);
  };
  await client.connect();
  f.sockets[0]!.terminate();
  await waitFor(() => {
    expect(f.requests).toHaveLength(3);
    expect(client.getState()).toBe('active');
  });
  expect(query(f.requests[1]!).has('terminalRevalidate')).toBe(false);
  expect(Object.fromEntries(query(f.requests[2]!))).toMatchObject({ session: f.remote, terminalRevalidate: '1' });
});

it('恢复超时仅尝试释放一次脱离的会话，远端清理失败不影响本地关闭', async () => {
  const f = await fixture({ revalidate_grace_ms: 120 });
  const request = vi.spyOn(f.panel, 'request').mockRejectedValue(new Error('面板离线'));
  const client = f.client();
  await client.connect();
  f.connected = ws => ws.close(4410);
  f.sockets[0]!.terminate();
  await waitFor(() => expect(client.getState()).toBe('failed'));
  client.close();
  client.close();
  expect(request).toHaveBeenCalledExactlyOnceWith({
    method: 'POST', path: '/hosts/terminal/sessions/close', isWrite: true, body: { id: f.remote },
  });
});

const classicOnly = (path: string) => path.startsWith('/api/v2/hosts/terminal/') ? 404 : 101;

it.each([
  ['local', {}, '/api/v2/hosts/terminal', {}],
  ['ssh', { host_id: 41 }, '/api/v2/hosts/terminal', { id: '41' }],
  ['container', { container_id: 'app' }, '/api/v2/containers/exec',
    { source: 'container', containerid: 'app', command: '/bin/sh' }],
] as const)('经典 v2 %s 终端在 404 后无需 session 首帧即可执行并返回退出码', async (mode, target, path, params) => {
  const f = await fixture({}, classicOnly);
  f.connected = ws => ws.send(encodeCmd('欢迎使用终端\r\n'));
  f.input = (ws, wrapped) => {
    const output = execFileSync('/bin/sh', ['-c', wrapped.trimEnd()], { encoding: 'utf8' });
    ws.send(encodeCmd(output));
  };
  const result = await f.call('terminal_exec', {
    mode, ...target, command: "printf '经典终端'; exit 13", timeout_ms: 1500,
  });
  expect(result).toMatchObject({ ok: true, data: { output: '经典终端', exitCode: 13, timedOut: false } });
  expect(f.requests.map(req => req.url!.split('?')[0])).toEqual(['/api/v2/hosts/terminal/' + mode, path]);
  expect(query(f.requests[0]!).get('terminalPersistent')).toBe('true');
  expect(Object.fromEntries(query(f.requests[1]!))).toEqual({ ...params, cols: '120', rows: '40' });
  expect(f.requests[1]!.headers['1panel-signature-version']).toBe('md5');
  expect(f.inputs).toHaveLength(1);
});

it.each([
  ['database', { database_type: 'mysql' }, { database: 'db', databaseType: 'mysql' }],
  ['redis', { from: 'remote' }, { name: 'db', from: 'remote' }],
  ['redis-cluster', {}, { name: 'db', from: 'local' }],
  ['ollama', {}, { name: 'db' }],
] as const)('经典应用终端 %s 保留来源与目标参数', async (source, args, expected) => {
  const f = await fixture({}, classicOnly);
  f.connected = () => {};
  expect(await f.call('terminal_session_open', { mode: 'container', name: 'db', source, ...args }))
    .toMatchObject({ ok: true });
  expect(f.requests[1]!.url).toContain('/api/v2/containers/exec?');
  expect(Object.fromEntries(query(f.requests[1]!))).toEqual({ source, ...expected, cols: '120', rows: '40' });
});

it('经典端点在 open 后刷新队列并启动心跳，收到 4410 直接结束', async () => {
  const f = await fixture({}, classicOnly);
  f.connected = ws => {
    ws.send(JSON.stringify({ type: 'ai_notice', level: 'info', message: '界面提示' }));
    ws.send(encodeCmd('首帧'));
  };
  const client = f.client();
  cleanup.push(async () => client.close());
  let output = '';
  client.onData(data => { output += data; });
  const failure = vi.fn();
  client.onError(failure);
  const ready = client.connect();
  client.write('排队输入');
  await ready;
  await waitFor(() => {
    expect(output).toBe('首帧排队输入');
    expect(f.pings()).toBeGreaterThan(0);
    expect(f.frames.some(frame => frame.type === 'heartbeat')).toBe(true);
  });
  expect(client.remoteSessionId).toBeUndefined();
  f.sockets[0]!.close(4410);
  await waitFor(() => expect(client.getState()).toBe('failed'));
  expect(failure).toHaveBeenCalledOnce();
  expect(failure.mock.calls[0]![0]).not.toBeInstanceOf(WsUnavailableError);
  expect(f.requests).toHaveLength(2);
});

it('两个端点均 404 时仅回退一次，最终报告 WsUnavailableError', async () => {
  const f = await fixture({}, () => 404);
  await expect(f.client().connect()).rejects.toBeInstanceOf(WsUnavailableError);
  expect(f.requests.map(req => req.url!.split('?')[0])).toEqual(['/api/v2/hosts/terminal/local', '/api/v2/hosts/terminal']);
});

it('已有持久会话的恢复请求遇到 404 时继续原协议，不新开经典会话', async () => {
  const f = await fixture({}, (_, index) => index === 1 ? 404 : 101);
  const client = f.client();
  cleanup.push(async () => client.close());
  await client.connect();
  f.sockets[0]!.close(4410);
  await waitFor(() => {
    expect(f.requests).toHaveLength(3);
    expect(client.getState()).toBe('active');
  });
  for (const req of f.requests.slice(1)) {
    expect(req.url).toContain('/api/v2/hosts/terminal/local?');
    expect(query(req).get('session')).toBe(f.remote);
    expect(query(req).get('terminalRevalidate')).toBe('1');
  }
});
