import type { PanelConfig, AppConfig } from '../types/config.js';
import type { MultiPanelManager } from '../panel/manager.js';
import type { ToolDefinition } from '../types/tool.js';
import type { TerminalTarget, TerminalExecResult } from '../types/terminal.js';
import { PanelApiError } from '../types/panel.js';
import { BatchFailure, runBatch, type BatchOptions } from './engine.js';
import { commandGuidance } from '../terminal/command.js';
import { resolveBatch } from '../security/cross-server.js';

export type BatchTerminalExecutor = (options: {
  panelId: string; target: TerminalTarget; command: string; timeoutMs: number; signal: AbortSignal;
}) => Promise<TerminalExecResult>;

const strings = { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, uniqueItems: true };
const properties = {
  panel_ids: strings, tags: strings,
  max_concurrency: { type: 'integer', minimum: 1 },
  continue_on_error: { type: 'boolean' }, fail_fast: { type: 'boolean' },
  timeout_ms: { type: 'integer', minimum: 1, maximum: 2147483647 },
};
const common = { module: 'batch', requiresPanel: false };
const schema = { type: 'object', additionalProperties: false };

export const batchTools: readonly ToolDefinition[] = [
  {
    ...common, name: 'batch_health_check', description: '按面板或标签批量巡检健康状态、熔断状态和响应延迟.',
    searchHint: 'batch panel health latency circuit breaker tags',
    permission: 'readonly', riskLevel: 'low', isWrite: false, inputSchema: { ...schema, properties },
  },
  {
    ...common, name: 'batch_api_call', description: '按面板或标签批量调用已启用的面板接口，按目标面板和接口风险判断审批.',
    searchHint: 'batch api call multiple panels tags operations',
    permission: 'readonly', riskLevel: 'low', isWrite: false,
    inputSchema: { ...schema, required: ['tool_name'], properties: {
      ...properties, tool_name: { type: 'string', description: '已启用的 API 工具名' },
      args: { type: 'object', description: '接口参数，不含面板和审批字段' },
    } },
  },
  {
    ...common, name: 'batch_terminal_exec', description: '在多个面板或单面板的多台主机上执行终端命令.' + commandGuidance,
    searchHint: 'batch terminal exec ssh command hosts panels',
    permission: 'admin', riskLevel: 'medium', isWrite: true,
    inputSchema: { ...schema, required: ['command'], properties: {
      ...properties, panel_id: { type: 'string' }, command: { type: 'string', minLength: 1 },
      host_ids: { type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 1, uniqueItems: true },
    } },
  },
];

export interface BatchArgs extends BatchOptions {
  panel_id?: string;
  panel_ids?: string[];
  tags?: string[];
  host_ids?: number[];
  command?: string;
  tool_name?: string;
  args?: Record<string, unknown>;
}

export function batchPanels(config: AppConfig, args: BatchArgs, isWrite: boolean) {
  if (args.panel_id !== undefined && (args.panel_ids || args.tags)) {
    throw new Error('panel_id 不可与 panel_ids 或 tags 混用');
  }
  const ids = args.panel_id !== undefined ? [args.panel_id] : args.panel_ids;
  if (isWrite && config.panels.length > 1 && !ids && !args.tags) {
    throw new Error('批量写操作必须显式指定 panel_ids 或 tags');
  }
  const panels = resolveBatch(config.panels, ids, args.tags);
  if (args.host_ids && panels.length !== 1) throw new Error('host_ids 只能用于单个面板');
  return panels;
}

interface Execution {
  name: string;
  panels: PanelConfig[];
  args: BatchArgs;
  config: AppConfig;
  manager: MultiPanelManager;
  signal: AbortSignal;
  api: (id: string, signal: AbortSignal) => Promise<unknown>;
  terminalExec?: BatchTerminalExecutor;
}

export async function executeBatch({ name, panels, args, config, manager, api, terminalExec, signal }: Execution) {
  const targets = panels.flatMap(p => (args.host_ids ?? [undefined]).map(hostId => ({
    panelId: p.id, hostId,
    targetId: hostId ? p.id + ':' + hostId : p.id,
    targetName: hostId ? p.name + ' / 主机 ' + hostId : p.name,
  })));
  const options = { ...args, signal };
  if (name === 'batch_terminal_exec') options.timeout_ms ??= config.terminal.default_exec_timeout_ms;
  return runBatch(targets, async ({ panelId, hostId }, signal) => {
    if (name === 'batch_health_check') {
      const start = Date.now();
      const info = await manager.healthCheck(panelId);
      const latencyMs = Date.now() - start;
      if (info.health !== 'healthy') {
        return new BatchFailure(info.lastError ?? '面板健康检查失败', { ...info, latencyMs });
      }
      return { ...info, latencyMs };
    }
    if (name === 'batch_api_call') return api(panelId, signal);
    if (!terminalExec) throw new Error('尚未接入终端执行器');
    const result = await terminalExec({
      panelId, target: hostId ? { mode: 'ssh', hostId } : { mode: 'local' },
      command: args.command!, timeoutMs: args.timeout_ms ?? config.terminal.default_exec_timeout_ms, signal,
    });
    if (result.timedOut) throw new PanelApiError('命令超时，结果未知，请核实状态', 'TIMEOUT', undefined, true);
    if (result.exitCode !== 0) return new BatchFailure('命令执行失败，退出码 ' + result.exitCode, result);
    return result;
  }, options, config.batch);
}
