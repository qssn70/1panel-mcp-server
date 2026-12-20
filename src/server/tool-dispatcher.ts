import { randomUUID } from 'node:crypto';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import type { JsonSchemaValidator, JsonSchemaType, Tool } from '@modelcontextprotocol/server';
import type { MultiPanelManager } from '../panel/manager.js';
import type { AppConfig, PanelConfig } from '../types/config.js';
import type { AuditEntry } from '../types/security.js';
import type { ToolDefinition, ToolHandler } from '../types/tool.js';
import type { Logger } from '../utils/logger.js';
import {
  ApprovalStore, AuditLog, IdempotencyStore, checkPanelPermission, commandFields, commandRisk,
  controlKeys, isToolEnabled, operationRisk, resolveSingle, type Redactor,
} from '../security/index.js';
import { batchPanels, batchTools, executeBatch, type BatchArgs, type BatchTerminalExecutor } from '../batch/tools.js';
import { builtinHandlers, builtinTools } from './builtin-tools.js';
import { executeHttp } from './http-executor.js';
import { failure, formatResult, type Output } from './formatter.js';

export interface ServerDependencies {
  config: AppConfig;
  panelManager: MultiPanelManager;
  redactor: Redactor;
  logger: Logger;
  generatedTools: readonly ToolDefinition[];
  extraTools?: {
    definitions: readonly ToolDefinition[];
    handlers: ReadonlyMap<string, ToolHandler>;
    close?: () => Promise<void>;
  };
  terminalExec?: BatchTerminalExecutor;
}

type Args = Record<string, unknown>;

interface Plan {
  tool: ToolDefinition;
  target: ToolDefinition;
  params: Args;
  panels: PanelConfig[];
  batch: boolean;
  approvalEnabled: boolean;
  approvalReason?: string;
}

const stringId = { type: 'string', minLength: 1, pattern: '\\S' };
const controls = {
  approval_id: stringId, idempotency_key: stringId,
  require_approval: { type: 'boolean', description: '手动模式写入必审，查询可设为 true 申请审批。维护模式下按目标与参数评估 rm、dd、chmod、kill 等操作，确有风险时设为 true' },
  risk_reason: { type: 'string', minLength: 1, description: '当 require_approval 为 true 时填写的简明中文风险说明，将直接展示给用户审阅' },
  confirm_approved: { type: 'boolean', description: '仅在用户明确同意本次审批后传 true' },
};

const approvalActions = new Set(['approval_approve', 'approval_reject']);

function advertised(tool: ToolDefinition, manualAvailable: boolean): Tool {
  if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,39}$/.test(tool.name)) throw new Error('工具名无效 ' + tool.name);
  const properties = tool.inputSchema.properties as Args | undefined;
  // 手动模式允许查询主动申请审批。批准和拒绝工具使用自身的 approval_id，不能递归审批。
  const gated = !approvalActions.has(tool.name) && (manualAvailable || tool.isWrite ||
    ['high', 'critical'].includes(tool.riskLevel) || tool.name === 'batch_api_call' ||
    commandFields.some(key => properties?.[key]));
  const description = tool.description.trim().replace('。', '.');
  const first = description.split('.')[0]!;
  const summary = /[\u3400-\u9fff]/.test(first) ? first : '调用面板工具 ' + tool.name;
  return {
    name: tool.name,
    description: summary === first && first.length < 60 ? (description.includes('.') ? description : description + '.')
      : summary.slice(0, 59) + '. ' + description,
    inputSchema: {
      ...tool.inputSchema, type: 'object',
      properties: {
        ...(tool.requiresPanel || (tool.isWrite && tool.module !== 'batch')
          ? { panel_id: stringId } : {}),
        ...properties, ...(gated ? controls : {}),
      },
    },
    _meta: { 'anthropic/searchHint': tool.searchHint },
  };
}

function auditArgs(args: Args, nested = false): Args {
  // 不记录上传文件原文或可还原文件内容的编码。
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (['file_base64', 'file', 'privateKeyFile', 'certificateFile'].includes(key)) return [key, '[已省略文件]'];
    if (!nested && key === 'args' && value && typeof value === 'object') return [key, auditArgs(value as Args, true)];
    return [key, value];
  }));
}

export class ToolDispatcher {
  readonly tools: Tool[] = [];
  private readonly enabled = new Map<string, ToolDefinition>();
  private readonly generated = new Set<string>();
  private readonly handlers: Map<string, ToolHandler>;
  private readonly schemas = new Map<string, Tool['inputSchema']>();
  private readonly validator = new AjvJsonSchemaValidator();
  private readonly checks = new Map<string, JsonSchemaValidator<unknown>>();
  private readonly approvals: ApprovalStore;
  private readonly audit: AuditLog;
  private readonly idempotency: IdempotencyStore<Output>;

  constructor(private readonly deps: ServerDependencies) {
    const { config, redactor, panelManager, logger, generatedTools, extraTools } = deps;
    redactor.registerSecrets([...config.panels.map(p => p.api_key), config.server.auth_token ?? '']);
    this.approvals = new ApprovalStore(config.security.approval.ttl_seconds);
    this.audit = new AuditLog(config.security.audit, redactor, logger);
    this.idempotency = new IdempotencyStore(config.security.idempotency.ttl_seconds);
    this.handlers = builtinHandlers(panelManager, this.approvals, this.audit);
    for (const tool of generatedTools) this.generated.add(tool.name);
    const names = new Set<string>();
    const manualAvailable = config.tools.max_permission === 'manual' ||
      (config.tools.max_permission !== 'readonly' && config.panels.some(p => p.max_permission === 'manual'));
    for (const tool of [...builtinTools, ...batchTools, ...generatedTools, ...(extraTools?.definitions ?? [])]) {
      if (names.has(tool.name)) throw new Error('工具名重复 ' + tool.name);
      names.add(tool.name);
      if (!isToolEnabled(tool, config.tools)) continue;
      if (extraTools?.definitions.includes(tool)) {
        const handler = extraTools.handlers.get(tool.name);
        if (!handler) throw new Error('缺少工具处理器 ' + tool.name);
        this.handlers.set(tool.name, handler);
      }
      const descriptor = advertised(tool, manualAvailable);
      this.enabled.set(tool.name, tool);
      this.schemas.set(tool.name, descriptor.inputSchema);
      this.tools.push(descriptor);
    }
  }

  private validate(name: string, args: Args) {
    let check = this.checks.get(name);
    if (!check) {
      check = this.validator.getValidator(this.schemas.get(name) as JsonSchemaType);
      this.checks.set(name, check);
    }
    const result = check(args);
    if (!result.valid) throw new Error('参数不符合工具要求，请检查必填项、字段名和类型。' + result.errorMessage);
  }

  private prepare(name: string, args: Args, entry: AuditEntry): Plan {
    const { config, terminalExec } = this.deps;
    const rules = config.security.approval;
    const tool = this.enabled.get(name);
    const batch = batchTools.some(t => t.name === name);
    if (!tool || !isToolEnabled(tool, config.tools)) throw new Error('工具未启用或权限不足');
    let panels: PanelConfig[] = [];
    if (!batch && (tool.requiresPanel || tool.isWrite || this.generated.has(name) ||
        (name === 'panel_health_check' && args.panel_id !== undefined))) {
      panels = [resolveSingle(config.panels, args.panel_id, tool.isWrite)];
    } else if (name === 'panel_health_check' || name === 'panel_list') panels = config.panels;
    this.validate(name, args);
    const approvalId = typeof args.approval_id === 'string' ? args.approval_id : undefined;
    if (approvalId) entry.approvalId = approvalId;
    const batchArgs = args as BatchArgs;
    let target = tool;
    let params = args;
    if (name === 'batch_api_call') {
      const nested = this.enabled.get(batchArgs.tool_name!);
      if (!nested?.httpSpec || !this.generated.has(nested.name) || !isToolEnabled(nested, config.tools)) {
        throw new Error('只允许调用已启用的面板 API 工具');
      }
      target = nested;
      params = batchArgs.args ?? {};
      if (['panel_id', ...controlKeys].some(key => Object.hasOwn(params, key))) {
        throw new Error('请在批量工具顶层指定目标及审批信息');
      }
      entry.isWrite = target.isWrite;
      entry.permission = target.permission;
      entry.riskLevel = target.riskLevel; // 即使目标校验失败，审计也要记录嵌套接口的风险。
    }
    if (batch) panels = batchPanels(config, batchArgs, entry.isWrite);
    entry.panelIds = panels.map(p => p.id);
    // 逐台校验后再决定整批审批，任一只读目标都会在写入前拒绝整批。
    const modes = panels.map(panel => {
      const mode = checkPanelPermission(entry.permission, config.tools, panel, entry.isWrite);
      if (target !== tool) this.validate(target.name, { ...params, panel_id: panel.id });
      return mode;
    });
    if (name === 'batch_terminal_exec' && !terminalExec) throw new Error('尚未接入终端执行器 terminalExec');
    entry.riskLevel = operationRisk(target, params);
    const scoped = !panels.length || name === 'panel_list' ? [config.tools.max_permission] : modes;
    const manual = scoped.includes('manual');
    const approvalEnabled = manual || (scoped.includes('maintenance') && rules.enabled !== false);
    const plan = { tool, target, params, panels, batch, approvalEnabled };
    if (!approvalEnabled || (manual && !entry.isWrite && args.require_approval !== true)) return plan;

    const terminal = target.module === 'terminal' || name === 'batch_terminal_exec';
    const reasons = [
      manual && entry.isWrite && '手动批准模式写操作',
      args.require_approval === true && (typeof args.risk_reason === 'string'
        ? this.deps.redactor.redactText(args.risk_reason) : '模型评估为高风险操作'),
      commandRisk(params, rules.dangerous_command_patterns),
      (manual || !terminal) && ['high', 'critical'].includes(entry.riskLevel) && '高风险工具',
      batch && entry.isWrite && rules.require_for_batch_writes && '批量写操作',
    ].filter(Boolean);
    if (!reasons.length) return plan;
    if (entry.riskLevel !== 'critical') entry.riskLevel = 'high';
    if (target !== tool) reasons.push('接口 ' + target.name);
    if (name === 'batch_terminal_exec' && batchArgs.host_ids) reasons.push('主机 ' + batchArgs.host_ids.join('、'));
    return { ...plan, approvalReason: reasons.join('，') };
  }

  private async invoke(plan: Plan, args: Args, entry: AuditEntry, signal: AbortSignal): Promise<Output> {
    const { config, panelManager, terminalExec, redactor } = this.deps;
    const { tool, target, params, panels, batch } = plan;
    const { toolName: name, approvalId } = entry;
    const limit = config.server.max_output_chars;
    const api = (id: string, signal: AbortSignal) => executeHttp(target, params,
      panelManager.resolvePanel(id, { isWrite: target.isWrite }), redactor, signal);
    try {
      if (batch) {
        const data = await executeBatch({ name, panels, args: args as BatchArgs, config, manager: panelManager,
          api, signal, ...(terminalExec && { terminalExec }) });
        const resultUnknown = entry.isWrite && data.results.some(r => r.resultUnknown);
        return { ...formatResult({ ok: true, data }, redactor, limit), isError: !!(data.failed || data.skipped), resultUnknown };
      }
      const panelId = panels[0]?.id;
      if (this.generated.has(name)) {
        return formatResult({ ok: true, data: await api(panelId!, signal) }, redactor, limit);
      }
      // 审批、幂等字段已由分发器消费，严格校验的终端处理器只接收业务参数。
      const input = tool.module === 'terminal'
        ? Object.fromEntries(Object.entries(args).filter(([key]) => !controlKeys.includes(key))) : args;
      const result = await this.handlers.get(name)!(input, {
        tool, requestId: entry.requestId, signal,
        ...(panelId && (tool.requiresPanel || tool.isWrite) && {
          panelId, panel: panelManager.resolvePanel(panelId, { isWrite: tool.isWrite }),
        }),
        ...(approvalId && { approvalId }),
        ...(typeof args.idempotency_key === 'string' && { idempotencyKey: args.idempotency_key }),
      });
      return formatResult(result, redactor, limit);
    } catch (error) { return formatResult(failure(error), redactor, limit); }
  }

  async dispatch(name: string, args: Args = {}, signal: AbortSignal = new AbortController().signal): Promise<Output> {
    const { config, redactor } = this.deps;
    const started = Date.now();
    const tool = this.enabled.get(name);
    const limit = config.server.max_output_chars;
    const entry: AuditEntry = {
      requestId: randomUUID(), timestamp: new Date(started).toISOString(), toolName: name,
      panelIds: [], permission: tool?.permission ?? 'readonly', riskLevel: tool?.riskLevel ?? 'low',
      isWrite: tool?.isWrite ?? false, outcome: 'denied', durationMs: 0,
    };
    let output: Output;
    try {
      const plan = this.prepare(name, args, entry);
      const { approvalId } = entry;
      const op = { toolName: name, panelIds: entry.panelIds, args };
      const execute = async (): Promise<Output> => {
        signal.throwIfAborted();
        if (plan.approvalReason && !approvalId) {
          const pending = this.approvals.createPending({ ...op, riskLevel: entry.riskLevel, reason: plan.approvalReason });
          entry.approvalId = pending.id;
          entry.outcome = 'pending';
          throw new Error(pending.summary);
        }
        if (plan.approvalEnabled && approvalId && !approvalActions.has(name)) {
          this.approvals.verifyAndConsume(approvalId, op);
        }
        entry.outcome = 'error';
        return this.invoke(plan, args, entry, signal);
      };
      const { value, cached } = entry.isWrite || args.idempotency_key !== undefined
        ? await this.idempotency.run(op, execute, result => !result.isError || (entry.isWrite && result.resultUnknown === true))
        : { value: await execute(), cached: false };
      output = cached ? { ...value, text: ('命中幂等缓存，未重复执行。\n' + value.text).slice(0, limit) } : value;
      entry.outcome = output.resultUnknown ? 'unknown' : output.isError ? 'error' : 'success';
    } catch (error) {
      output = formatResult(entry.outcome === 'pending' && error instanceof Error
        ? { ok: false, code: 'PENDING', message: error.message }
        : failure(error), redactor, limit);
    }
    entry.durationMs = Date.now() - started;
    entry.payload = auditArgs(args);
    if (output.isError) entry.error = output.text;
    await this.audit.append(entry);
    return output;
  }
}
