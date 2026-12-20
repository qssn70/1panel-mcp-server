import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { runBatch } from '../../src/batch/engine.js';
import { configSchema } from '../../src/types/config.js';
import { MultiPanelManager } from '../../src/panel/manager.js';
import { Redactor } from '../../src/security/redactor.js';
import { Logger } from '../../src/utils/logger.js';
import { ToolDispatcher } from '../../src/server/tool-dispatcher.js';
import type { ToolDefinition } from '../../src/types/tool.js';

const targets = Array.from({ length: 6 }, (_, i) => ({ targetId: String(i), targetName: '面板' + i }));

it('并发不超过配置上限，离线与超时目标隔离并保留原顺序', async () => {
  let active = 0, peak = 0;
  const result = await runBatch(targets, async ({ targetId }, signal) => {
    peak = Math.max(peak, ++active);
    try {
      if (targetId === '0') throw new Error('离线');
      await delay(targetId === '1' ? 500 : 3, null, { signal });
      return targetId;
    } finally { active--; }
  }, { timeout_ms: 100 }, { default_max_concurrency: 2, default_continue_on_error: true });
  expect(peak).toBe(2);
  expect(result).toMatchObject({ total: 6, succeeded: 4, failed: 2, skipped: 0 });
  expect(result.results[0]?.error).toBe('离线');
  expect(result.results[1]?.error).toContain('超时');
  expect(result.results.map(r => r.targetId)).toEqual(targets.map(t => t.targetId));
});

it.each([{ fail_fast: true }, { continue_on_error: false }])('失败后停止领取任务 %o', async options => {
  const result = await runBatch(targets, async t => {
    if (t.targetId === '0') throw new Error('失败');
    await delay(5);
  }, { ...options, max_concurrency: 2 });
  expect(result).toMatchObject({ succeeded: 1, failed: 1, skipped: 4 });
  expect(result.results[2]?.skipped).toBe(true);
});

const api: ToolDefinition = {
  name: 'app_update', module: 'app', description: '更新应用.', searchHint: 'update app',
  permission: 'maintenance', riskLevel: 'medium', isWrite: true, requiresPanel: true,
  inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
  httpSpec: { method: 'POST', path: '/apps', pathParams: [], queryParams: [], bodyMode: 'json', responseMode: 'json' },
};

function setup() {
  const base = { url: 'http://127.0.0.1', api_key: 'some-secret', tags: ['test'] };
  const config = configSchema.parse({
    panels: [{ ...base, id: 'one', name: '一' }, { ...base, id: 'two', name: '二', max_permission: 'readonly' }],
    tools: { max_permission: 'admin', deny_tools: ['hidden'] }, security: { audit: { enabled: false } },
  });
  const panelManager = new MultiPanelManager(config.panels);
  const request = vi.spyOn(panelManager.resolvePanel('one', { isWrite: true }), 'request')
    .mockResolvedValue({ status: 200, code: 200, data: 'done', message: '' });
  const deps = { config, panelManager, logger: new Logger(), redactor: new Redactor(),
    generatedTools: [api, { ...api, name: 'hidden' }] };
  return { deps, request };
}

it('批量 API 写入先检查所有面板权限和工具策略，再强制审批，确认后执行一次', async () => {
  const { deps, request } = setup();
  deps.config.tools.max_permission = 'maintenance';
  deps.config.security.approval.require_for_batch_writes = true;
  const dispatcher = new ToolDispatcher(deps);
  const call = (params: Record<string, unknown>) => dispatcher.dispatch('batch_api_call', {
    tool_name: api.name, args: { id: 1 }, ...params,
  });
  expect((await call({ tags: ['test'] })).text).toContain('权限不足');
  expect((await call({ tool_name: 'hidden' })).text).toContain('已启用');
  expect((await call({})).text).toContain('显式指定');
  expect((await call({ panel_ids: ['one'], args: { id: 1, panel_id: 'two' } })).text).toContain('顶层');
  const pending = await call({ panel_ids: ['one'] });
  expect(pending.text).toContain('批量写操作');
  expect(request).not.toHaveBeenCalled();
  const approval_id = pending.text.match(/apr_\w+/)?.[0];
  const confirmed = { panel_ids: ['one'], approval_id, confirm_approved: true };
  expect((await call({ ...confirmed, args: { id: 2 } })).text).toContain('不匹配');
  const result = await call(confirmed);
  expect(JSON.parse(result.text)).toMatchObject({ succeeded: 1, results: [{ data: 'done' }] });
  expect((await call(confirmed)).text).toContain('已消费');
  expect(request).toHaveBeenCalledOnce();
  await deps.panelManager.close();
});

it('终端注入按主机执行，缺少执行器与高危命令有明确提示', async () => {
  const { deps } = setup();
  deps.config.tools.max_permission = 'maintenance';
  const terminalExec = vi.fn(async () => ({ exitCode: 0, durationMs: 1, timedOut: false, truncated: false, output: 'ok' }));
  const args = { panel_id: 'one', host_ids: [1, 2], command: 'reboot' };
  expect((await new ToolDispatcher(deps).dispatch('batch_terminal_exec', args)).text).toContain('尚未接入');
  const dispatcher = new ToolDispatcher({ ...deps, terminalExec });
  const pending = await dispatcher.dispatch('batch_terminal_exec', args);
  expect(pending.text).toContain('重启');
  expect(terminalExec).not.toHaveBeenCalled();
  const approval_id = pending.text.match(/apr_\w+/)?.[0];
  const result = await dispatcher.dispatch('batch_terminal_exec', { ...args, approval_id, confirm_approved: true });
  expect(JSON.parse(result.text).succeeded).toBe(2);
  expect(terminalExec).toHaveBeenCalledWith(expect.objectContaining({ target: { mode: 'ssh', hostId: 2 } }));
  await deps.panelManager.close();
});

it('按标签巡检，异常面板依然返回结构化健康状态、熔断状态与延迟', async () => {
  const { deps } = setup();
  const manager = deps.panelManager;
  const check = vi.spyOn(manager, 'healthCheck').mockImplementation(async id => ({
    ...manager.resolvePanel(id, { isWrite: false }).getInfo(),
    health: id === 'one' ? 'healthy' : 'unhealthy', circuit: id === 'one' ? 'closed' : 'open',
    lastError: id === 'one' ? null : '面板离线',
  }));
  const dispatcher = new ToolDispatcher(deps);
  const response = await dispatcher.dispatch('batch_health_check', { tags: ['test'] });
  expect(JSON.parse(response.text)).toMatchObject({
    total: 2, failed: 1, succeeded: 1, results: [
      { ok: true, data: { health: 'healthy', circuit: 'closed', latencyMs: expect.any(Number) } },
      { ok: false, error: '面板离线', data: { health: 'unhealthy', circuit: 'open', latencyMs: expect.any(Number) } },
    ],
  });
  expect(check).toHaveBeenCalledTimes(2);
  await manager.close();
});

it('高风险审批前先按目标工具权限校验，无写入的批量查询不触发审批', async () => {
  const { deps, request } = setup();
  deps.generatedTools.push({ ...api, name: 'app_read', permission: 'readonly', riskLevel: 'low', isWrite: false },
    { ...api, name: 'app_remove', permission: 'admin', riskLevel: 'critical' });
  deps.config.panels[0]!.max_permission = 'maintenance';
  const dispatcher = new ToolDispatcher(deps);
  const call = (tool_name: string) => dispatcher.dispatch('batch_api_call', { tool_name, args: { id: 2 }, panel_ids: ['one'] });
  expect((await call('app_remove')).text).toContain('高风险工具');
  expect((await call(api.name)).isError).toBe(false);
  expect((await call('app_read')).isError).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  await deps.panelManager.close();
});

it('只读全局和只读面板可批量查询，仍拒绝越权写入', async () => {
  const { deps, request } = setup();
  deps.config.tools.max_permission = 'readonly';
  deps.config.panels[0]!.max_permission = 'readonly';
  deps.generatedTools.push({ ...api, name: 'app_read', permission: 'readonly', riskLevel: 'low', isWrite: false });
  const dispatcher = new ToolDispatcher(deps);
  const call = (tool_name: string) => dispatcher.dispatch('batch_api_call', { tool_name, args: { id: 2 }, panel_ids: ['one'] });
  expect(JSON.parse((await call('app_read')).text)).toMatchObject({ succeeded: 1, failed: 0 });
  expect((await call(api.name)).isError).toBe(true);
  expect(request).toHaveBeenCalledOnce();
  await deps.panelManager.close();
});

it('混合模式逐台校验，手动模式优先于维护和管理员，维护模式按命令和批量规则审批', async () => {
  const { deps } = setup();
  const terminalExec = vi.fn(async () => ({ exitCode: 0, durationMs: 1, timedOut: false, truncated: false, output: 'ok' }));
  const dispatcher = new ToolDispatcher({ ...deps, terminalExec });
  const second = deps.config.panels[1]!;
  const rules = deps.config.security.approval;
  const call = (command: string, args = {}) => dispatcher.dispatch('batch_terminal_exec', {
    panel_ids: ['one', 'two'], command, ...args,
  });
  expect((await call('uptime')).text).toContain('权限不足');
  expect(terminalExec).not.toHaveBeenCalled();
  second.max_permission = 'maintenance';
  for (const command of ['uptime', 'df -h', 'ls']) expect((await call(command)).isError).toBe(false);
  expect((await call('rm -rf /')).text).toContain('删除');
  expect((await call('uptime', { require_approval: true })).text).toContain('等待用户审批');
  rules.dangerous_command_patterns = ['^uptime$'];
  expect((await call('uptime')).text).toContain('配置的高危命令');
  second.max_permission = 'manual';
  rules.enabled = false;
  const pending = await call('ls');
  expect(pending.text).toContain('手动批准模式写操作');
  expect(terminalExec).toHaveBeenCalledTimes(6);
  const approval_id = pending.text.match(/apr_\w+/)?.[0];
  expect((await call('ls', { approval_id, confirm_approved: true })).isError).toBe(false);
  deps.config.panels[0]!.max_permission = 'maintenance';
  expect((await call('ls')).text).toContain('手动批准模式写操作');
  deps.config.panels[0]!.max_permission = 'admin';
  second.max_permission = 'maintenance';
  rules.enabled = true;
  rules.require_for_batch_writes = true;
  expect((await call('ls')).text).toContain('批量写操作');
  expect(terminalExec).toHaveBeenCalledTimes(8);
  rules.enabled = false;
  expect((await call('reboot', { require_approval: true })).isError).toBe(false);
  rules.enabled = true;
  second.max_permission = 'admin';
  expect((await call('reboot', { require_approval: true })).isError).toBe(false);
  expect(terminalExec).toHaveBeenCalledTimes(12);
  await deps.panelManager.close();
});
