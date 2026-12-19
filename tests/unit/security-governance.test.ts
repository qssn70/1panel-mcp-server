import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { configSchema } from '../../src/types/config.js';
import { permissions, type AuditEntry } from '../../src/types/security.js';
import type { ToolDefinition } from '../../src/types/tool.js';
import { MultiPanelManager } from '../../src/panel/manager.js';
import {
  ApprovalStore, AuditLog, IdempotencyStore, Redactor, checkPanelPermission, commandRisk,
  hashArgs, isToolEnabled, protectedRisk, resolveBatch, resolveSingle,
} from '../../src/security/index.js';
import { Logger } from '../../src/utils/logger.js';
import { ToolDispatcher } from '../../src/server/tool-dispatcher.js';
import { builtinHandlers } from '../../src/server/builtin-tools.js';
import { formatResult, failure } from '../../src/server/formatter.js';
import { PanelApiError } from '../../src/types/panel.js';
import { executeHttp } from '../../src/server/http-executor.js';

const base = { url: 'http://127.0.0.1', api_key: 'secret-123' };
const config = configSchema.parse({ panels: [
  { ...base, id: 'east', name: '东区', protected: true, default: true },
  { ...base, id: 'west', name: '西区', max_permission: 'readonly' },
] });
const tool: ToolDefinition = {
  name: 'file_edit', module: 'files', description: '修改文件.', searchHint: 'edit file',
  permission: 'maintenance', riskLevel: 'medium', isWrite: true, requiresPanel: true, inputSchema: {},
};

it('三级权限、模块和工具名单取交集，禁用规则优先', () => {
  for (const [i, max_permission] of permissions.entries()) {
    for (const [j, permission] of permissions.entries()) {
      expect(isToolEnabled({ ...tool, permission }, { max_permission })).toBe(j <= i);
    }
  }
  const rules = { max_permission: 'admin' as const, enabled_modules: ['files'], allow_tools: ['file_?di*'] };
  expect(isToolEnabled(tool, rules)).toBe(true);
  expect(isToolEnabled(tool, { ...rules, deny_tools: ['*_edit'] })).toBe(false);
  expect(isToolEnabled(tool, { ...rules, disabled_modules: ['files'] })).toBe(false);
  expect(isToolEnabled(tool, { ...rules, enabled_modules: [] })).toBe(false);
  expect(isToolEnabled(tool, { ...rules, allow_tools: ['site_*'] })).toBe(false);
  expect(() => checkPanelPermission('maintenance', rules, config.panels[1]!)).toThrow('权限不足');
  expect(() => checkPanelPermission('admin', config.tools, config.panels[0]!)).toThrow('权限不足');
});

it('多面板写入不得隐式使用默认面板，批量筛选拒绝部分未知与空目标', () => {
  expect(() => resolveSingle(config.panels, undefined, true)).toThrow(/panel_id.*east.*东区.*west.*西区/);
  expect(resolveSingle(config.panels, undefined, false).id).toBe('east');
  expect(() => resolveBatch(config.panels, ['east', 'none'])).toThrow('不存在');
  expect(() => resolveBatch(config.panels, [])).toThrow('为空');
  expect(() => resolveBatch(config.panels, undefined, ['none'])).toThrow('为空');
  expect(protectedRisk(config.panels, true, true)).toMatch('受保护');
  expect(protectedRisk(config.panels, false, true)).toBeUndefined();
  expect(protectedRisk(config.panels, true, false)).toBeUndefined();
});

it('命令与交互输入均匹配内置和自定义风险规则', () => {
  expect(commandRisk({ command: 'sudo rm -rf /tmp/test' }, [])).toContain('删除');
  expect(commandRisk({ input: 'reboot\n' }, [])).toContain('重启');
  expect(commandRisk({ command: 'date', input: 'deploy production' }, ['deploy\\s+prod'])).toContain('配置');
  for (const key of ['shell', 'script', 'cmd']) {
    expect(commandRisk({ [key]: 'rm -rf /tmp/test' }, [])).toContain('删除');
    expect(commandRisk({ [key]: 'deploy production' }, ['deploy'])).toContain('配置');
  }
  expect(commandRisk({ command: 'uptime', shell: true, script: null }, [])).toBeUndefined();
});

const op = { toolName: 'file_edit', panelIds: ['east'], args: { nested: { z: 1, a: [1, 2] } } };
const pending = { ...op, riskLevel: 'high' as const, reason: '写入受保护面板' };

it('审批绑定原始参数、工具和目标，只允许明确批准后消费一次', () => {
  let now = 0;
  const store = new ApprovalStore(2, () => now);
  const { id, summary } = store.createPending(pending);
  expect(id).toMatch(/^apr_[a-f0-9]{12}$/);
  expect(summary).toMatch(/明确回复同意/);
  expect(store.listPending()).toHaveLength(1);
  expect(() => store.verifyAndConsume(id, op)).toThrow('尚未批准');
  for (const changed of [{ toolName: 'file_delete' }, { panelIds: ['west'] }, { args: { nested: { z: 2 } } }]) {
    expect(() => store.verifyAndConsume(id, { ...op, ...changed })).toThrow('不匹配');
  }
  expect(store.approve(id).status).toBe('approved');
  const args = { nested: { a: [1, 2], z: 1 }, approval_id: id, idempotency_key: 'key' };
  expect(hashArgs(args)).toBe(hashArgs(op.args));
  expect(store.verifyAndConsume(id, { ...op, args }).status).toBe('consumed');
  expect(() => store.verifyAndConsume(id, op)).toThrow('已消费');
  const rejected = store.createPending(pending);
  store.reject(rejected.id);
  expect(() => store.approve(rejected.id)).toThrow('已作废');
  const direct = store.createPending(pending);
  store.verifyAndConsume(direct.id, { ...op, args: { ...op.args, confirm_approved: true } });
  const expired = store.createPending(pending);
  store.approve(expired.id);
  now = 2000;
  expect(() => store.verifyAndConsume(expired.id, op)).toThrow('过期');
  expect(store.get(expired.id)?.status).toBe('expired');
  expect(store.listPending()).toEqual([]);
});

it('在途防重，显式键按工具与面板隔离并在 TTL 后失效，无键允许串行重试', async () => {
  let now = 0;
  const store = new IdempotencyStore<number>(1, () => now);
  const keyed = { ...op, args: { idempotency_key: 'same' } };
  const execute = vi.fn(async () => 42);
  for (const request of [op, keyed]) {
    const running = store.run(request, execute);
    await expect(store.run(request, execute)).rejects.toThrow('正在执行中');
    await running;
    expect((await store.run(request, execute)).cached).toBe(request === keyed);
  }
  expect(execute).toHaveBeenCalledTimes(3);
  expect((await store.run({ ...keyed, panelIds: ['west'] }, execute)).cached).toBe(false);
  now = 1000;
  expect((await store.run(keyed, execute)).cached).toBe(false);
});

it('JSONL 脱敏后截断，audit_query 倒序过滤；写入异常只告警', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-'));
  try {
    const file_path = join(dir, 'logs', 'test.jsonl');
    const redactor = new Redactor(['secret-123']);
    const logger = new Logger('warn', redactor);
    const audit = new AuditLog({ enabled: true, file_path, max_payload_chars: 80 }, redactor, logger);
    const entry: AuditEntry = {
      timestamp: new Date().toISOString(), requestId: 'first', toolName: 'file_edit', panelIds: ['east'],
      permission: 'admin', riskLevel: 'high', isWrite: true, durationMs: 10, outcome: 'success',
      payload: { password: 'raw-credential', text: 'secret-123' + '额'.repeat(100) },
    };
    await Promise.all([audit.append(entry), audit.append({ ...entry, requestId: 'second' })]);
    const log = await readFile(file_path, 'utf8');
    expect(log).not.toMatch(/raw-credential|secret-123/);
    expect(log).toContain('[REDACTED]');
    expect(JSON.parse(log.split('\n')[0]!).payload.length).toBe(80);
    const manager = new MultiPanelManager(config.panels);
    const query = builtinHandlers(manager, new ApprovalStore(10), audit).get('audit_query')!;
    const result = await query({ tool_name: 'file_edit', panel_id: 'east', limit: 1 }, { tool, requestId: 'query' });
    expect(result).toMatchObject({ ok: true, data: [{ requestId: 'second' }] });
    expect(await audit.query({ outcome: 'error' })).toEqual([]);
    await manager.close();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await new AuditLog({ ...config.security.audit, file_path: dir }, redactor, logger).append(entry);
    expect(warn).toHaveBeenCalledOnce();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('截断后保留可解析 JSON、分页建议和结果未知提示', () => {
  const redactor = new Redactor(['secret-123']);
  const out = formatResult({ ok: true, data: { list: Array(50).fill('secret-123') } }, redactor, 120);
  expect(out.text.length).toBeLessThanOrEqual(120);
  expect(out.text).toContain('分页');
  expect(out.text).not.toContain('secret-123');
  expect(JSON.parse(out.text.split('\n')[0]!).list[0]).toBe('[REDACTED]');
  expect(formatResult(failure(new PanelApiError('超时', 'TIMEOUT', 500, true)), redactor, 120).text).toContain('结果未知');
});

it('上传剔除控制字段；下载先解码检查，二进制只返回元信息', async () => {
  const manager = new MultiPanelManager(config.panels);
  const adapter = manager.resolvePanel('east', { isWrite: true });
  const redactor = new Redactor(['secret-123']);
  const spec = { path: '/files/{name}', method: 'POST', pathParams: ['name'], queryParams: ['kind'],
    bodyMode: 'multipart', responseMode: 'json' } as const;
  const upload = vi.spyOn(adapter, 'uploadFile').mockResolvedValue({ status: 200, code: 0, data: null, message: '' });
  const signal = new AbortController().signal;
  const httpSpec = { ...spec, pathParams: ['name'], queryParams: ['kind'] };
  const args = { name: 'a/b', kind: 2, panel_id: 'east', approval_id: 'x', confirm_approved: true,
    filename: 'a', file_base64: 'YQ==', note: 'memo' };
  await executeHttp({ ...tool, httpSpec }, args, adapter, redactor, signal);
  expect(upload).toHaveBeenCalledWith(expect.objectContaining({
    file: Buffer.from('a'), path: '/files/a%2Fb', query: { kind: 2 }, fields: { note: 'memo' },
  }));
  const download = vi.spyOn(adapter, 'downloadFile');
  for (const data of [Buffer.from('secret-123'), Buffer.from([255])]) {
    download.mockResolvedValue({ contentType: 'application/octet-stream', filename: 'a', size: data.length, base64: data.toString('base64') });
    const result = await executeHttp({ ...tool, httpSpec: { ...httpSpec, bodyMode: 'none', responseMode: 'binary' } },
      args, adapter, redactor, signal);
    expect(result).not.toHaveProperty('base64');
    expect(JSON.stringify(result)).not.toContain('secret-123');
  }
  await manager.close();
});

it('去掉排版空白即可容纳的 JSON 不丢字段', () => {
  const data = Array.from({ length: 6 }, (_, i) => ({ i }));
  const result = formatResult({ ok: true, data }, new Redactor(), 60);
  expect(JSON.parse(result.text)).toEqual(data);
});

it('维护权限可批准写入；熔断前置失败不缓存，重新审批后成功或结果未知均防重', async () => {
  const cfg = configSchema.parse({ panels: [config.panels[0]], tools: { max_permission: 'maintenance' },
    security: { audit: { enabled: false } } });
  const panelManager = new MultiPanelManager(cfg.panels);
  const adapter = panelManager.resolvePanel('east', { isWrite: true });
  const request = vi.spyOn(adapter, 'request')
    .mockRejectedValueOnce(new PanelApiError('熔断中', 'CIRCUIT_OPEN'))
    .mockResolvedValueOnce({ status: 200, code: 200, message: '', data: 'done' })
    .mockRejectedValueOnce(new PanelApiError('超时', 'TIMEOUT', 504, true));
  const dispatcher = new ToolDispatcher({ config: cfg, panelManager, logger: new Logger(), redactor: new Redactor(),
    generatedTools: [{ ...tool, httpSpec: { method: 'POST', path: '/files', pathParams: [], queryParams: [],
      bodyMode: 'json', responseMode: 'json' } }] });
  const call = (key: string, approval_id?: string) => dispatcher.dispatch(tool.name, {
    idempotency_key: key, ...(approval_id && { approval_id }),
  });
  async function approved(key: string) {
    const approval_id = (await call(key)).text.match(/apr_\w+/)?.[0];
    expect(approval_id).toBeTruthy();
    expect((await dispatcher.dispatch('approval_approve', { approval_id })).isError).toBe(false);
    return call(key, approval_id);
  }
  try {
    expect((await approved('retry')).text).toContain('熔断中');
    expect((await approved('retry')).text).toBe('done');
    expect((await call('retry')).text).toContain('命中幂等缓存');
    expect((await approved('unknown')).resultUnknown).toBe(true);
    expect((await call('unknown')).text).toContain('命中幂等缓存');
    expect(request).toHaveBeenCalledTimes(3);
  } finally { await panelManager.close(); }
});
