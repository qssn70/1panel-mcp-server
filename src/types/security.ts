export const permissions = ['readonly', 'manual', 'maintenance', 'admin'] as const;
export type PermissionLevel = typeof permissions[number];
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed' | 'cancelled';

export interface ApprovalRecord {
  id: string;
  toolName: string;
  panelIds: readonly string[];
  argsHash: string;
  summary: string;
  riskLevel: RiskLevel;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
}

export interface AuditEntry {
  timestamp: string;
  requestId: string;
  toolName: string;
  panelIds: readonly string[];
  permission: PermissionLevel;
  riskLevel: RiskLevel;
  isWrite: boolean;
  approvalId?: string;
  outcome: 'success' | 'error' | 'denied' | 'pending' | 'unknown';
  durationMs: number;
  payload?: unknown;
  error?: string;
}

export interface RedactionResult {
  value: unknown;
  redactedCount: number;
}
