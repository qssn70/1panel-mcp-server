import type { MultiPanelManager } from '../panel/manager.js';
import type { ApprovalStore, AuditLog } from '../security/index.js';
import type { AuditEntry } from '../types/security.js';
import type { ToolDefinition, ToolHandler } from '../types/tool.js';

const base = { module: 'panel', permission: 'readonly', riskLevel: 'low', requiresPanel: false, isWrite: false } as const;
const schema = { type: 'object', additionalProperties: false };
const id = { type: 'string', minLength: 1 };
const approvalSchema = { ...schema, properties: { approval_id: id }, required: ['approval_id'] };

export const builtinTools: readonly ToolDefinition[] = [
  {
    ...base, name: 'panel_list', description: '列出纳管面板、标签、保护标记与运行状态.',
    searchHint: 'list panels tags status protected', inputSchema: { ...schema, properties: {} },
  },
  {
    ...base, name: 'panel_health_check', description: '检查指定或全部面板连通性、密钥鉴权、时钟与 IP 白名单.',
    searchHint: 'panel health check api key clock ip whitelist',
    inputSchema: { ...schema, properties: { panel_id: id } },
  },
  {
    ...base, module: 'approval', name: 'approval_list_pending', description: '查看待用户确认的高风险操作审批单.',
    searchHint: 'list pending approval requests', inputSchema: { ...schema, properties: {} },
  },
  {
    ...base, module: 'approval', name: 'approval_approve', permission: 'maintenance', riskLevel: 'medium',
    description: '仅在用户明确同意后批准审批单，随后须携带原参数及审批编号重试.',
    searchHint: 'approve pending operation confirmation', inputSchema: approvalSchema,
  },
  {
    ...base, module: 'approval', name: 'approval_reject', permission: 'maintenance',
    description: '拒绝并作废高风险操作审批单.',
    searchHint: 'reject cancel pending approval', inputSchema: approvalSchema,
  },
  {
    ...base, module: 'audit', name: 'audit_query', description: '按工具、面板或操作结果倒序查询近期脱敏审计记录.',
    searchHint: 'audit query logs history outcome', inputSchema: { ...schema, properties: {
      tool_name: id, panel_id: id, limit: { type: 'integer', minimum: 1, maximum: 500 },
      outcome: { enum: ['success', 'error', 'denied', 'pending', 'unknown'] },
    } },
  },
];

export function builtinHandlers(manager: MultiPanelManager, approvals: ApprovalStore, audit: AuditLog) {
  return new Map<string, ToolHandler>([
    ['panel_list', async () => ({ ok: true, data: manager.listPanels() })],
    ['panel_health_check', async args => ({ ok: true, data: typeof args.panel_id === 'string'
      ? await manager.healthCheck(args.panel_id) : await manager.healthCheckAll() })],
    ['approval_list_pending', async () => ({ ok: true, data: approvals.listPending() })],
    ['approval_approve', async args => ({
      ok: true, data: { approval_id: approvals.approve(String(args.approval_id)).id },
      message: '已批准，尚未执行。请携带原参数及 approval_id 重试。',
    })],
    ['approval_reject', async args => ({
      ok: true, data: { approval_id: approvals.reject(String(args.approval_id)).id }, message: '审批单已作废。',
    })],
    ['audit_query', async args => ({ ok: true, data: await audit.query({
      ...(typeof args.tool_name === 'string' && { toolName: args.tool_name }),
      ...(typeof args.panel_id === 'string' && { panelId: args.panel_id }),
      ...(typeof args.limit === 'number' && { limit: args.limit }),
      ...(typeof args.outcome === 'string' && { outcome: args.outcome as AuditEntry['outcome'] }),
    }) })],
  ]);
}
