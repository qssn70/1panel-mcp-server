import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Tool } from '@modelcontextprotocol/server';
import { expect, it, onTestFinished } from 'vitest';
import { WebSocketServer } from 'ws';
import { stringify } from 'yaml';
import { createApplication, startHttpTransport } from '../../src/server/index.js';
import { decodeFrame, encodeCmd } from '../../src/terminal/index.js';
import { configSchema } from '../../src/types/config.js';

const init = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'full-e2e', version: '1' } };
const panel = { id: 'online', name: '生产', api_key: 'test-panel-key', protected: true, default: true };
const tools = { max_permission: 'admin' };
const auth = { Authorization: 'Bearer test-mcp-token' };

function address(server: Server) {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未监听 TCP');
  return 'http://127.0.0.1:' + addr.port;
}

async function tempDirectory() {
  const dir = await mkdtemp(join(tmpdir(), 'full-mcp-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture({ batch = false, readonly = false } = {}) {
  const audit = join(await tempDirectory(), 'audit.jsonl');
  const requests: { path: string; method: string; body: string; entrance: string | string[] | undefined }[] = [];
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push({ path: req.url!, method: req.method!, body, entrance: req.headers.entrancecode });
    const data = req.url === '/api/v2/hosts/search'
      ? { total: 1, items: [{ id: 8, name: '跳板机', password: 'host-password', privateKey: 'host-key',
          passPhrase: 'unlock-me', nested: { password: 'also-secret' } }] }
      : { path: req.url, password: 'hidden-value' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, data }));
  });
  const ws = new WebSocketServer({ noServer: true });
  const session = randomUUID();
  const handshakes: URL[] = [];
  const commands: string[] = [];
  let exit = '';
  // 在线端等到离线端也发起连接才返回，串行执行将超时。
  let offlineStarted!: () => void;
  const offline = new Promise<void>(resolve => { offlineStarted = resolve; });
  mock.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url!, address(mock));
    handshakes.push(url);
    if (url.pathname.startsWith('/offline/')) {
      offlineStarted();
      socket.destroy();
      return;
    }
    ws.handleUpgrade(req, socket, head, client => {
      client.send(JSON.stringify({ type: 'session', id: session }));
      if (url.searchParams.get('session') === session) client.send(encodeCmd(exit));
      client.on('message', async raw => {
        const frame = decodeFrame(raw.toString());
        if (frame?.type !== 'cmd') return;
        commands.push(frame.data);
        const id = frame.data.match(/__MCP_START_([a-f0-9]+)__/)?.[1];
        if (!id) return;
        if (batch) await offline;
        client.send(encodeCmd('\n__MCP_START_' + id + '__\n已响应 test-panel-key password=hidden-value\n'));
        exit = '__MCP_EXIT_' + id + '_' + (batch ? 0 : 7) + '__\n';
        if (batch) client.send(encodeCmd(exit));
        else client.close(4410);
      });
    });
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const url = address(mock);
  const config = configSchema.parse({
    server: { transport: 'http', auth_token: 'test-mcp-token' }, tools,
    panels: [{ ...panel, url, ...(readonly && { max_permission: 'readonly' }) },
      { id: 'offline', name: '离线', api_key: 'second-panel-key', url: url + '/offline' }],
    security: { audit: { file_path: audit }, approval: { enabled: !batch, require_for_batch_writes: !batch } },
    terminal: { default_exec_timeout_ms: 2500, revalidate_grace_ms: 1500 },
  });
  config.server.port = 0;
  const app = createApplication(config);
  const service = await startHttpTransport(app);
  onTestFinished(async () => {
    await Promise.all([service.close(), service.close()]);
    for (const client of ws.clients) client.terminate();
    ws.close();
    await new Promise<void>(resolve => mock.close(() => resolve()));
  });
  const base = address(service.server);
  let id = 0;
  async function rpc(method: string, params = {}) {
    const response = await fetch(base + '/mcp', {
      method: 'POST', headers: { ...auth, Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json', 'MCP-Protocol-Version': init.protocolVersion },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    expect(response.status).toBe(200);
    const frame = await response.json();
    expect(frame).toMatchObject({ jsonrpc: '2.0', id });
    expect(frame).not.toHaveProperty('error');
    return frame.result;
  }
  async function call(name: string, args: object) {
    const result = await rpc('tools/call', { name, arguments: args });
    return { text: result.content[0].text as string, error: result.isError as boolean };
  }
  async function approve(name: string, args: object, reason: string) {
    const pending = await call(name, args);
    expect(pending.error).toBe(true);
    expect(pending.text).toContain(reason);
    const approval_id = pending.text.match(/apr_[a-f0-9]{12}/)?.[0];
    expect(approval_id).toBeTruthy();
    expect((await call(name, { ...args, approval_id })).text).toContain('尚未批准');
    expect((await call('approval_approve', { approval_id })).error).toBe(false);
    return { ...args, approval_id };
  }
  expect((await rpc('initialize', init)).capabilities).toHaveProperty('tools');
  return { base, rpc, call, approve, requests, audit, session, handshakes, commands, service, ws };
}

function checkCatalog(catalog: Tool[]) {
  expect(catalog).toHaveLength(861);
  expect(new Set(catalog.map(t => t.name)).size).toBe(861);
  for (const tool of catalog) {
    expect(tool.name).toMatch(/^(?!1panel_)[a-zA-Z][a-zA-Z0-9_.-]{0,39}$/);
    expect(tool.description).toMatch(/\p{Script=Han}/u);
    expect(tool._meta?.['anthropic/searchHint']).toMatch(/^(?=.*\S)[ -~]+$/);
  }
}

it('Streamable HTTP 全量目录、鉴权和健康检查', async () => {
  const f = await fixture();
  expect((await fetch(f.base + '/healthz')).status).toBe(401);
  const health = await fetch(f.base + '/healthz', { headers: auth });
  expect(await health.json()).toMatchObject({ ok: true });
  checkCatalog((await f.rpc('tools/list')).tools);
});

it('生成工具编码路径，写入经审批后执行一次并审计', async () => {
  const f = await fixture();
  const read = await f.call('docker_stats_by_id', { id: 'abc/42' });
  expect(read.error).toBe(false);
  expect(JSON.parse(read.text)).toEqual({ path: '/api/v2/containers/stats/abc%2F42', password: '[REDACTED]' });
  const args = await f.approve('website_del', { panel_id: 'online', id: 42 }, '受保护');
  expect(f.requests).toHaveLength(1);
  expect((await f.call('website_del', args)).error).toBe(false);
  expect((await f.call('website_del', args)).text).toContain('已消费');
  expect(f.requests).toHaveLength(2);
  expect(f.requests[1]).toMatchObject({ path: '/api/v2/websites/del', method: 'POST', body: '{"id":42}' });
  const log = (await readFile(f.audit, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  for (const outcome of ['pending', 'success']) {
    expect(log).toContainEqual(expect.objectContaining({ toolName: 'website_del', panelIds: ['online'],
      approvalId: args.approval_id, outcome }));
  }
});

it('CA 续签的脚本命中命令规则，审批前不会触达面板', async () => {
  const f = await fixture();
  const result = await f.call('ca_websites_renew', {
    panel_id: 'online', id: 1, domains: 'test.invalid', keyType: 'EC256', time: 1, unit: 'year',
    execShell: true, shell: 'rm -rf /tmp/test',
  });
  expect(result.error).toBe(true);
  expect(result.text).toContain('等待用户审批');
  expect(result.text).toContain('递归或强制删除文件');
  expect(f.requests).toHaveLength(0);
});

it('终端检查跨服与危险命令，4410 续租后接收退出码，SSH 主机只返回公开字段', async () => {
  const f = await fixture();
  const args = { mode: 'local', command: 'echo reboot', idempotency_key: 'run-once' };
  expect((await f.call('terminal_exec', args)).text).toContain('显式指定');
  const approved = await f.approve('terminal_exec', { ...args, panel_id: 'online' }, '重启主机');
  expect(f.handshakes).toHaveLength(0);
  const result = await f.call('terminal_exec', approved);
  expect(result.error).toBe(false);
  expect(JSON.parse(result.text)).toMatchObject({ exitCode: 7, timedOut: false, output: expect.stringContaining('已响应') });
  expect(result.text).not.toMatch(/test-panel-key|hidden-value/);
  expect(f.commands).toHaveLength(1);
  expect(f.commands[0]).toContain(args.command);
  expect(f.handshakes).toHaveLength(2);
  expect(f.handshakes[1]!.pathname).toBe('/api/v2/hosts/terminal/local');
  expect(Object.fromEntries(f.handshakes[1]!.searchParams)).toMatchObject({ session: f.session, terminalRevalidate: '1' });
  const hosts = await f.call('terminal_ssh_hosts', {});
  expect(JSON.parse(hosts.text)).toEqual({ total: 1, items: [{ id: 8, name: '跳板机' }] });
  const log = await readFile(f.audit, 'utf8');
  expect(log).toMatch(/"toolName":"terminal_exec".*"outcome":"success"/);
  expect(log).not.toMatch(/test-panel-key|host-password|host-key|unlock-me|also-secret/);
});

it('交互输入触发高危审批，重复关闭 HTTP 同步释放活跃终端', async () => {
  const f = await fixture();
  const args = await f.approve('terminal_session_open', { panel_id: 'online', mode: 'local' }, '受保护');
  const opened = await f.call('terminal_session_open', args);
  expect(opened.error).toBe(false);
  expect(f.ws.clients.size).toBe(1);
  const pending = await f.call('terminal_session_send', {
    panel_id: 'online', session_id: JSON.parse(opened.text).id, input: 'reboot', key: 'enter',
  });
  expect(pending.error).toBe(true);
  expect(pending.text).toContain('等待用户审批');
  expect(pending.text).toContain('关闭或重启主机');
  expect(f.commands).toHaveLength(0);
  const [socket] = f.ws.clients;
  const closed = once(socket!, 'close');
  await Promise.all([f.service.close(), f.service.close()]);
  expect((await closed)[0]).toBe(1000);
  expect(f.ws.clients.size).toBe(0);
  expect(f.service.server.listening).toBe(false);
});

it('面板权限不足时不发起终端连接', async () => {
  const f = await fixture({ readonly: true });
  const result = await f.call('terminal_exec', { panel_id: 'online', mode: 'local', command: 'pwd' });
  expect(result.text).toContain('权限不足');
  expect(f.handshakes).toHaveLength(0);
});

it('关闭普通审批仍强制审批批量终端，两台并行且故障隔离', async () => {
  const f = await fixture({ batch: true });
  const approved = await f.approve('batch_terminal_exec', { panel_ids: ['online', 'offline'],
    command: 'pwd', max_concurrency: 2 }, '批量写操作');
  expect(f.handshakes).toHaveLength(0);
  const result = await f.call('batch_terminal_exec', approved);
  expect(result.error).toBe(true);
  expect(JSON.parse(result.text)).toMatchObject({
    total: 2, succeeded: 1, failed: 1, skipped: 0, results: [
      { targetId: 'online', ok: true, data: { exitCode: 0, output: expect.stringContaining('已响应') } },
      { targetId: 'offline', ok: false, error: expect.any(String) },
    ],
  });
  expect(result.text).not.toMatch(/test-panel-key|hidden-value/);
});

it('特殊请求按面板契约发送数组、同名路径字段、登录头和文件，审计省略文件内容', async () => {
  const f = await fixture();
  async function send(name: string, args: object, write = true) {
    const params = write ? await f.approve(name, { panel_id: 'online', ...args }, '受保护') : args;
    const result = await f.call(name, params);
    expect(result.error, result.text).toBe(false);
    return f.requests.at(-1)!;
  }
  const request = [{ name: 'cache', size: 20 }];
  expect(JSON.parse((await send('device_toolbox_clean', { request })).body)).toEqual(request);
  const pg = { database: 'db1', from: 'local', type: 'postgresql' };
  const load = await send('postgresql_by_database_load', pg, false);
  expect(load.path).toBe('/api/v2/databases/pg/db1/load');
  expect(JSON.parse(load.body)).toEqual(pg);
  const read = { type: 'log', page: 1, pageSize: 20 };
  const file = await send('file_read_by_type', read, false);
  expect(file.path).toBe('/api/v2/files/read/log');
  expect(JSON.parse(file.body)).toEqual(read);

  const encode = (s: string) => Buffer.from(s).toString('base64');
  const login = { language: 'zh', name: 'user', password: 'login-password' };
  const EntranceCode = encode('entry');
  const authRequest = await send('auth_core_login', { ...login, EntranceCode });
  expect(authRequest.entrance).toBe(EntranceCode);
  expect(JSON.parse(authRequest.body)).toEqual(login);
  const csv = encode('name,command');
  const upload = await send('command_core_upload', { filename: 'demo.csv', file_base64: csv });
  expect(upload.path).toBe('/api/v2/core/commands/upload');
  expect(upload.body).toContain('name="file"; filename="demo.csv"');
  expect(upload.body).toContain('name,command');
  expect(upload.body).not.toMatch(/panel_id|approval_id|file_base64/);
  const chunk = await send('file_chunkupload', {
    path: '/tmp', filename: 'demo.csv', chunkIndex: 0, chunkCount: 2, file_base64: csv,
  });
  expect(chunk.path).toBe('/api/v2/files/chunkupload');
  expect(chunk.body).toContain('name="chunk"; filename="demo.csv"');
  expect(chunk.body).toContain('name,command');
  for (const [key, value] of Object.entries({ path: '/tmp', filename: 'demo.csv', chunkIndex: 0, chunkCount: 2 })) {
    expect(chunk.body).toContain('name="' + key + '"\r\n\r\n' + value + '\r\n');
  }
  expect(chunk.body).not.toMatch(/name="file"|file_base64|approval_id|panel_id/);
  const privateKeyFile = encode('key-content'), certificateFile = encode('cert-content');
  const ssl = await send('ssl_websites_upload_file', { type: 'pem', privateKeyFile, certificateFile });
  expect(ssl.body).toMatch(/name="privateKeyFile"; filename="[^"]+".*key-content/s);
  expect(ssl.body).toMatch(/name="certificateFile"; filename="[^"]+".*cert-content/s);
  const log = await readFile(f.audit, 'utf8');
  for (const secret of [csv, privateKeyFile, certificateFile, EntranceCode, login.password]) {
    expect(log).not.toContain(secret);
  }
});

async function cliConfig(server: object = { transport: 'http', auth_token: 'test-mcp-token' }) {
  const path = join(await tempDirectory(), 'config.yaml');
  await writeFile(path, stringify({
    server, tools, panels: [{ ...panel, url: 'http://127.0.0.1' }],
  }));
  return path;
}

it('CLI 从环境读取配置，校验覆盖后的监听参数并仅向 stderr 写入脱敏摘要', async () => {
  const path = await cliConfig();
  const check = (...args: string[]) => spawnSync(process.execPath, ['dist/index.js', '--check-config', ...args],
    { encoding: 'utf8', env: { ...process.env, ONEPANEL_MCP_CONFIG: path }, timeout: 5000 });
  const result = check('--host', 'localhost', '--port', '3210');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).not.toMatch(/test-panel-key|test-mcp-token/);
  expect(JSON.parse(result.stderr).context).toMatchObject({ transport: 'http', host: 'localhost', port: 3210, panelCount: 1 });
  expect(check('--host', '0.0.0.0').status).toBe(1);
  expect(check('--port', '65536').status).toBe(1);
}, 20000);

it('编译后 CLI 以真实 stdio 收发完整 JSON-RPC，SIGTERM 后零退出且无杂散输出', async () => {
  const child = spawn(process.execPath, ['dist/index.js', '--config', await cliConfig(), '--transport', 'stdio'],
    { env: { ...process.env, ONEPANEL_MCP_CONFIG: '/unused.yaml' } });
  const closed = once(child, 'close');
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (frame: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  async function rpc(id: number, method: string, params: object) {
    send({ id, method, params });
    const line = await lines.next();
    expect(line.done, stderr).toBe(false);
    const frame = JSON.parse(line.value);
    expect(frame).toMatchObject({ id, jsonrpc: '2.0' });
    expect(frame).not.toHaveProperty('error');
    return frame.result;
  }
  expect((await rpc(1, 'initialize', init)).capabilities).toHaveProperty('tools');
  send({ method: 'notifications/initialized' });
  checkCatalog((await rpc(2, 'tools/list', {})).tools);
  child.kill('SIGTERM');
  expect(await closed).toEqual([0, null]);
  expect((await lines.next()).done).toBe(true);
  expect(stderr).not.toMatch(/test-panel-key|test-mcp-token/);
}, 15000);

const hasIPv6 = Object.values(networkInterfaces()).flat().some(addr => addr?.address === '::1');

it.each([
  { bind: '127.0.0.1', hosts: ['0.0.0.0', '127.0.0.1'] },
  ...(hasIPv6 ? [{ bind: '::1', hosts: ['::', '[::]', '::1', '[::1]'] }] : []),
])('真实 HTTP 子进程和 Bearer 探针共享环境覆盖，监听 $bind 并以 SIGTERM 退出', async ({ bind, hosts }) => {
  const path = await cliConfig({
    transport: 'http', host: 'localhost', port: 1, auth_token: '${PROBE_TOKEN}', allow_remote_http: true,
  });
  const reserve = createServer().listen(0, bind);
  await once(reserve, 'listening');
  const addr = reserve.address();
  if (!addr || typeof addr === 'string') throw new Error('无可用端口');
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const env = { ...process.env, ONEPANEL_MCP_CONFIG: path, PROBE_TOKEN: 'probe-private-token',
    ONEPANEL_MCP_HOST: bind, ONEPANEL_MCP_PORT: String(addr.port) };
  const child = spawn(process.execPath, ['dist/index.js'], { env });
  const closed = once(child, 'close');
  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const [log] = await once(child.stderr, 'data');
  expect(JSON.parse(log.toString()).context).toMatchObject({ host: bind, port: addr.port });
  const probe = (host: string, token = env.PROBE_TOKEN) => spawnSync(process.execPath, ['dist/healthcheck.js'], {
    env: { ...env, ONEPANEL_MCP_HOST: host, PROBE_TOKEN: token }, encoding: 'utf8', timeout: 5000,
  });
  for (const host of hosts) {
    expect(probe(host), host).toMatchObject({ status: 0, stdout: '', stderr: '' });
  }
  expect(probe(bind, 'wrong-token')).toMatchObject({ status: 1, stdout: '', stderr: '' });
  child.kill('SIGTERM');
  expect(await closed).toEqual([0, null]);
}, 20000);
