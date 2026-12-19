import { createHash, randomBytes } from 'node:crypto';
import type { ApprovalRecord, RiskLevel } from '../types/security.js';

export interface Operation {
  toolName: string;
  panelIds: readonly string[];
  args: Record<string, unknown>;
}

export const controlKeys = ['approval_id', 'idempotency_key', 'confirm_approved', 'require_approval', 'risk_reason'];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map(k => [k, canonical(obj[k])]));
  }
  return value;
}

export function hashArgs(args: Operation['args']) {
  // 只忽略顶层协议字段。嵌套的同名字段可能是实际业务参数。
  const data = Object.fromEntries(Object.entries(args).filter(([k]) => !controlKeys.includes(k)));
  return createHash('sha256').update(JSON.stringify(canonical(data))).digest('hex');
}

export class ApprovalStore {
  private readonly records = new Map<string, ApprovalRecord>();
  constructor(private readonly ttlSeconds: number, private readonly now = Date.now) {}

  private cleanup() {
    const time = this.now();
    for (const [id, record] of this.records) {
      if (time >= record.expiresAt + this.ttlSeconds * 1000) this.records.delete(id);
      else if (time >= record.expiresAt && ['pending', 'approved'].includes(record.status)) record.status = 'expired';
    }
  }

  createPending(op: Operation & { riskLevel: RiskLevel; reason: string }) {
    this.cleanup();
    const id = 'apr_' + randomBytes(6).toString('hex');
    const createdAt = this.now();
    const expiresAt = createdAt + this.ttlSeconds * 1000;
    const summary = [
      '等待用户审批，未执行。approval_id=' + id,
      '工具 ' + op.toolName + '，目标面板 ' + (op.panelIds.join('、') || '本服务'),
      '风险 ' + op.riskLevel + '，' + op.reason,
      '过期时间 ' + new Date(expiresAt).toISOString(),
      '请向用户展示审批详情。仅在用户明确回复同意后，携带原参数、approval_id 和 confirm_approved: true 重试，或调用 approval_approve 后携带原参数及 approval_id 重试。禁止自行批准。',
    ].join('\n');
    const record: ApprovalRecord = {
      id, createdAt, expiresAt, summary, status: 'pending', riskLevel: op.riskLevel,
      toolName: op.toolName, panelIds: [...op.panelIds], argsHash: hashArgs(op.args),
    };
    this.records.set(id, record);
    return structuredClone(record);
  }

  get(id: string) {
    this.cleanup();
    return structuredClone(this.records.get(id));
  }

  listPending() {
    this.cleanup();
    return structuredClone([...this.records.values()].filter(r => r.status === 'pending'));
  }

  private active(id: string) {
    this.cleanup();
    const record = this.records.get(id);
    if (!record || record.status === 'expired') throw new Error('审批单不存在或已过期，请重新申请');
    if (record.status === 'consumed') throw new Error('审批单已消费，禁止重复执行');
    if (record.status !== 'pending' && record.status !== 'approved') throw new Error('审批单已作废');
    return record;
  }

  approve(id: string) {
    const record = this.active(id);
    if (record.status !== 'pending') throw new Error('审批单已批准');
    record.status = 'approved';
    return structuredClone(record);
  }

  reject(id: string) {
    const record = this.active(id);
    record.status = 'rejected';
    return structuredClone(record);
  }

  verifyAndConsume(id: string, op: Operation) {
    const record = this.active(id);
    if (record.toolName !== op.toolName || JSON.stringify(record.panelIds) !== JSON.stringify(op.panelIds) ||
        record.argsHash !== hashArgs(op.args)) throw new Error('审批单的工具、目标面板或参数不匹配');
    if (record.status === 'pending') {
      if (op.args.confirm_approved !== true) throw new Error('尚未批准，请先取得用户明确同意');
      record.status = 'approved';
    }
    record.status = 'consumed';
    record.consumedAt = this.now();
    return structuredClone(record);
  }
}
