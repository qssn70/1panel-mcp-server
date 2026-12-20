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
const panel = { id: 'online', name: '生产', api_key: 'test-panel-key', default: true };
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

async function fixture({ batch = false, exitCode = 7, mode = 'maintenance', onlineMode = 'admin',
  approval = {} } = {}) {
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
        exit = '__MCP_EXIT_' + id + '_' + exitCode + '__\n';
        if (exitCode === 0) client.send(encodeCmd(exit));
        else client.close(4410);
      });
    });
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const url = address(mock);
  const config = configSchema.parse({
    server: { transport: 'http', auth_token: 'test-mcp-token' }, tools: { max_permission: mode },
    panels: [{ ...panel, url, max_permission: onlineMode },
      { id: 'offline', name: '离线', api_key: 'second-panel-key', url: url + '/offline' },
      { id: 'business', name: '业务', api_key: 'business-panel-key', url, max_permission: 'maintenance' },
      { id: 'audit', name: '审计', api_key: 'audit-panel-key', url, max_permission: 'readonly' }],
    security: { audit: { file_path: audit }, approval },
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
    expect(tool.description).toMatch(/^[^.]{1,59}\./);
    expect(tool.description?.split('.')[0]).toMatch(/\p{Script=Han}/u);
    expect(tool.inputSchema.type).toBe('object');
    expect(JSON.stringify(tool.inputSchema)).not.toMatch(/"\$ref"|"allOf"|"oneOf"|"anyOf"/);
    if (['terminal_exec', 'terminal_session_send', 'terminal_task_start', 'batch_terminal_exec'].includes(tool.name)) {
      expect(tool.description).toMatch(/rm.*dd.*require_approval: true.*risk_reason/);
      expect(tool.inputSchema.properties).toMatchObject({
        require_approval: { type: 'boolean' }, risk_reason: { type: 'string', minLength: 1 },
      });
    }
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

it('手动模式开放全量工具，关闭维护审批后查询照常执行，所有写入仍要明确批准', async () => {
  const f = await fixture({ mode: 'manual', approval: { enabled: false } });
  checkCatalog((await f.rpc('tools/list')).tools);
  const panel_id = 'online';
  for (const name of ['panel_list', 'audit_query', 'approval_list_pending', 'terminal_session_list']) {
    expect((await f.call(name, {})).error, name).toBe(false);
  }
  expect((await f.call('docker_stats_by_id', { panel_id, id: 'app' })).error).toBe(false);
  const query = await f.approve('terminal_session_list', { panel_id, require_approval: true,
    risk_reason: '核对会话清单' }, '核对会话清单');
  expect((await f.call('terminal_session_list', query)).error).toBe(false);
  expect(f.requests).toHaveLength(1);

  for (const [name, args] of [
    ['website_operate', { panel_id, id: 1, operate: 'start' }],
    ['docker_operate', { panel_id, names: ['app'], operation: 'restart' }],
    ['file_upload', { panel_id, path: '/tmp', filename: 'x', file_base64: 'YQ==' }],
  ] as const) {
    const before = f.requests.length;
    const approved = await f.approve(name, args, '手动批准模式写操作');
    expect(f.requests).toHaveLength(before);
    expect((await f.call(name, approved)).error).toBe(false);
    expect(f.requests).toHaveLength(before + 1);
  }
  const exec = await f.approve('terminal_exec', { panel_id, mode: 'local', command: 'ls -la',
    require_approval: false }, '手动批准模式写操作');
  expect(f.handshakes).toHaveLength(0);
  expect((await f.call('terminal_exec', exec)).error).toBe(false);
  expect(f.commands).toHaveLength(1);
  expect(f.commands[0]).toContain('ls -la');

  const task = { panel_id, mode: 'local', command: 'reboot', require_approval: true, risk_reason: '将中断业务' };
  const pending = await f.call('terminal_task_start', task);
  for (const reason of ['手动批准模式写操作', '将中断业务', '关闭或重启主机']) expect(pending.text).toContain(reason);
  const approval_id = pending.text.match(/apr_\w+/)?.[0];
  expect((await f.call('approval_reject', { approval_id })).error).toBe(false);
  expect((await f.call('terminal_task_start', { ...task, approval_id, confirm_approved: true })).text).toContain('作废');
  expect(f.commands).toHaveLength(1);
  expect((await f.call('website_del', { panel_id, id: 1 })).text).toMatch(/手动批准模式写操作.*高风险工具/);
});

it('手动模式下跨面板执行 uptime 须先审批，关闭维护审批也不可绕过', async () => {
  const f = await fixture({ mode: 'manual', approval: { enabled: false }, exitCode: 0 });
  const targets = { panel_ids: ['online', 'business'] };
  const read = await f.call('batch_api_call', { ...targets, tool_name: 'docker_stats_by_id', args: { id: 'app' } });
  expect(JSON.parse(read.text).succeeded).toBe(2);
  const approved = await f.approve('batch_terminal_exec', { ...targets, command: 'uptime' }, '手动批准模式写操作');
  expect(f.handshakes).toHaveLength(0);
  const result = await f.call('batch_terminal_exec', approved);
  expect(JSON.parse(result.text)).toMatchObject({ succeeded: 2, failed: 0 });
  expect(f.commands).toHaveLength(2);
  expect((await f.call('batch_terminal_exec', approved)).text).toContain('已消费');
  expect(f.commands).toHaveLength(2);
});

it('全局管理员按四台面板的上限分流，批量写入按最严格模式审批或整批拒绝', async () => {
  const f = await fixture({ mode: 'admin', onlineMode: 'manual' });
  const panels = JSON.parse((await f.call('panel_list', {})).text);
  expect(panels).toContainEqual(expect.objectContaining({ id: 'online', max_permission: 'manual' }));
  const args = { id: 1, operate: 'start' };
  const write = (panel_id: string) => f.call('website_operate', { panel_id, ...args });
  expect((await write('online')).text).toContain('手动批准模式写操作');
  expect((await write('audit')).text).toContain('权限不足');
  expect((await write('business')).error).toBe(false);
  expect((await f.call('website_del', { panel_id: 'business', id: 1 })).text).toContain('高风险工具');
  expect((await f.call('website_del', { panel_id: 'offline', id: 1 })).error).toBe(false);
  const batch = { tool_name: 'website_operate', args, panel_ids: ['online', 'offline'] };
  expect((await f.call('batch_api_call', { ...batch, panel_ids: [...batch.panel_ids, 'audit'] })).text)
    .toContain('权限不足');
  expect((await f.call('batch_api_call', { ...batch, panel_ids: ['online', 'business'] })).text)
    .toContain('手动批准模式写操作');
  const approved = await f.approve('batch_api_call', batch, '手动批准模式写操作');
  expect(f.requests).toHaveLength(2);
  expect(JSON.parse((await f.call('batch_api_call', approved)).text).succeeded).toBe(2);
  expect(f.requests).toHaveLength(4);
});

it('维护模式按实际终端命令与模型说明审批，确认时可以省略风险字段', async () => {
  const f = await fixture();
  const target = { panel_id: 'online', mode: 'local' };
  for (const command of ['ls -la', 'rm -rf /tmp/test-cache', 'dd if=/dev/zero of=/tmp/test.img bs=1M count=1']) {
    const result = await f.call('terminal_exec', { ...target, command });
    expect(result.error, result.text).toBe(false);
    expect(f.commands.at(-1)).toContain(command);
  }
  for (const command of ['rm -rf /', 'dd if=/dev/zero of=/dev/sda', 'reboot']) {
    expect((await f.call('terminal_exec', { ...target, command, require_approval: false })).text).toContain('等待用户审批');
  }
  const args = { ...target, command: 'rm -rf /data/prod' };
  const risk_reason = '将永久删除生产业务数据';
  const { approval_id } = await f.approve('terminal_exec', { ...args, require_approval: true, risk_reason }, risk_reason);
  expect(f.commands).toHaveLength(3);
  expect((await f.call('terminal_exec', { ...args, approval_id })).error).toBe(false);
  expect((await f.call('terminal_exec', { ...args, approval_id })).text).toContain('已消费');
  expect(f.commands).toHaveLength(4);
  expect(f.commands.at(-1)).toContain(args.command);
});

it('维护模式下交互会话可直接查询，后台任务先检查模型与命令风险', async () => {
  const f = await fixture();
  const target = { panel_id: 'online', mode: 'local' };
  const opened = await f.call('terminal_session_open', target);
  expect(opened.error).toBe(false);
  const session = { panel_id: 'online', session_id: JSON.parse(opened.text).id, key: 'enter' };
  expect((await f.call('terminal_session_send', { ...session, input: 'df -h', require_approval: false })).error).toBe(false);
  expect((await f.call('terminal_session_send', { ...session, input: 'reboot' })).text).toContain('重启主机');
  expect((await f.call('terminal_task_start', { ...target, command: 'rm -rf /etc' })).text).toContain('删除根目录');
  expect((await f.call('terminal_task_start', { ...target, command: 'kill 123', require_approval: true,
    risk_reason: '中断关键进程' })).text).toContain('中断关键进程');
  expect(f.handshakes).toHaveLength(1);
  expect(f.commands).toEqual(['df -h\r']);
});

it('维护模式按单次和批量 API 的实际动作审批，控制字段不转发', async () => {
  const f = await fixture();
  const panel_id = 'online';
  const restart = { names: ['app'], operation: 'restart' };
  const batch = { panel_ids: [panel_id], tool_name: 'docker_operate' };
  expect((await f.call('docker_operate', { panel_id, ...restart })).error).toBe(false);
  expect((await f.call('batch_api_call', { ...batch, args: restart })).error).toBe(false);
  expect((await f.call('website_operate', { panel_id, id: 1, operate: 'start' })).error).toBe(false);
  expect((await f.call('file_upload', { panel_id, path: '/tmp', filename: 'x', file_base64: 'YQ==' })).error).toBe(false);
  expect((await f.call('batch_api_call', { ...batch, args: { ...restart, operation: 'kill' } })).text)
    .toContain('高风险工具');
  expect((await f.call('website_del', { panel_id, id: 1, operation: 'restart' })).text).toContain('高风险工具');
  expect(f.requests).toHaveLength(4);
  for (const [name, params] of [
    ['website_del', { id: 1 }], ['file_del', { path: '/tmp/file' }],
    ['docker_operate', { ...restart, operation: 'delete' }],
  ] as const) {
    const approved = await f.approve(name, { panel_id, ...params }, '高风险工具');
    expect((await f.call(name, approved)).error).toBe(false);
  }
  expect(JSON.parse(f.requests.at(-1)!.body)).toEqual({ ...restart, operation: 'remove' });
  const approved = await f.approve('docker_operate', { panel_id, ...restart, require_approval: true,
    risk_reason: '业务中断 test-panel-key' }, '业务中断 [REDACTED]');
  expect((await f.call('docker_operate', approved)).error).toBe(false);
  expect(JSON.parse(f.requests.at(-1)!.body)).toEqual(restart);
  expect(await readFile(f.audit, 'utf8')).not.toContain('test-panel-key');
});

it('管理员模式跳过全部审批，保留显式目标、脱敏审计和幂等', async () => {
  const f = await fixture({ mode: 'admin', approval: { require_for_batch_writes: true, dangerous_command_patterns: ['.*'] } });
  const target = { panel_id: 'online', require_approval: true, risk_reason: 'test-panel-key' };
  expect((await f.call('website_del', { id: 1 })).text).toContain('显式指定');
  const args = { ...target, id: 1, idempotency_key: 'delete-once' };
  expect((await f.call('website_del', args)).error).toBe(false);
  expect((await f.call('website_del', args)).text).toContain('命中幂等缓存');
  expect((await f.call('file_del', { ...target, path: '/tmp/test' })).error).toBe(false);
  expect((await f.call('batch_api_call', { panel_ids: ['online', 'offline'], tool_name: 'website_del',
    args: { id: 2 }, require_approval: true })).error).toBe(false);
  expect(f.requests).toHaveLength(4);
  for (const command of ['rm -rf /', 'reboot']) {
    expect((await f.call('terminal_exec', { ...target, mode: 'local', command })).error).toBe(false);
    expect(f.commands.at(-1)).toContain(command);
  }
  expect((await f.call('approval_list_pending', {})).text).toBe('[]');
  const audit = await readFile(f.audit, 'utf8');
  expect(audit).not.toMatch(/test-panel-key|"outcome":"pending"/);
  expect(audit).toMatch(/"toolName":"terminal_exec".*"outcome":"success"/);
});

it('全局管理员仍逐台应用维护和只读上限，批次先校验所有目标', async () => {
  const f = await fixture({ mode: 'admin', onlineMode: 'maintenance' });
  const call = (panel_id: string) => f.call('website_del', { panel_id, id: 1 });
  expect((await call('online')).text).toContain('等待用户审批');
  expect((await call('audit')).text).toContain('权限不足');
  const batch = (panel_ids: string[]) => f.call('batch_api_call', { panel_ids, tool_name: 'website_del', args: { id: 1 } });
  expect((await batch(['offline', 'online'])).text).toContain('等待用户审批');
  expect((await batch(['online', 'audit', 'offline'])).text).toContain('权限不足');
  expect(f.requests).toHaveLength(0);
  const denied = await f.call('audit_query', { tool_name: 'batch_api_call', outcome: 'denied' });
  expect(JSON.parse(denied.text)).toMatchObject([{ isWrite: true, permission: 'admin', riskLevel: 'high' }]);
  expect((await call('offline')).error).toBe(false);
  expect(f.requests).toHaveLength(1);
});

it('全局只读只展示查询工具，拒绝单次与嵌套写入及终端执行', async () => {
  const f = await fixture({ mode: 'readonly' });
  const catalog: Tool[] = (await f.rpc('tools/list')).tools;
  expect(catalog).toHaveLength(386);
  const names = catalog.map(t => t.name);
  for (const name of ['website_del', 'terminal_exec', 'terminal_session_open', 'terminal_session_send',
    'terminal_task_start', 'batch_terminal_exec', 'approval_approve', 'approval_reject']) {
    expect(names).not.toContain(name);
    expect((await f.call(name, { panel_id: 'online', command: 'ls' })).text).toContain('权限不足');
  }
  expect((await f.call('batch_api_call', { panel_ids: ['online'], tool_name: 'website_del', args: { id: 1 } })).error).toBe(true);
  expect(f.handshakes).toHaveLength(0);
  expect(f.requests).toHaveLength(0);
});

it('生成工具编码路径，写入经审批后执行一次并审计', async () => {
  const f = await fixture();
  const read = await f.call('docker_stats_by_id', { id: 'abc/42' });
  expect(read.error).toBe(false);
  expect(JSON.parse(read.text)).toEqual({ path: '/api/v2/containers/stats/abc%2F42', password: '[REDACTED]' });
  const args = await f.approve('website_del', { panel_id: 'online', id: 42 }, '高风险工具');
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
    execShell: true, shell: 'rm -rf /etc',
  });
  expect(result.error).toBe(true);
  expect(result.text).toContain('等待用户审批');
  expect(result.text).toContain('删除根目录或关键系统目录');
  expect(f.requests).toHaveLength(0);
});

it('终端检查跨服与危险命令，4410 续租后接收退出码，SSH 主机只返回公开字段', async () => {
  const f = await fixture();
  const args = { mode: 'local', command: 'reboot', idempotency_key: 'run-once' };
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
  const f = await fixture({ mode: 'manual' });
  const args = await f.approve('terminal_session_open', { panel_id: 'online', mode: 'local' }, '手动批准模式写操作，高风险工具');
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
  const f = await fixture({ onlineMode: 'readonly' });
  const result = await f.call('terminal_exec', { panel_id: 'online', mode: 'local', command: 'pwd' });
  expect(result.text).toContain('权限不足');
  expect(f.handshakes).toHaveLength(0);
});

it('维护模式批量终端仅拦截高危请求，常规巡检直接并行且故障隔离', async () => {
  const f = await fixture({ batch: true, exitCode: 0 });
  const targets = { panel_ids: ['online', 'offline'], max_concurrency: 2 };
  for (const args of [{ command: 'rm -rf /' }, { command: 'uptime', require_approval: true }]) {
    expect((await f.call('batch_terminal_exec', { ...targets, ...args })).text).toContain('等待用户审批');
  }
  expect(f.handshakes).toHaveLength(0);
  const result = await f.call('batch_terminal_exec', { ...targets, command: 'uptime' });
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
  const f = await fixture({ mode: 'manual' });
  async function send(name: string, args: object, write = true) {
    const params = write ? await f.approve(name, { panel_id: 'online', ...args }, '手动批准模式写操作') : args;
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
