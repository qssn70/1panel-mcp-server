import type { HttpMethod, PanelApiAdapter } from './panel.js';
import type { PermissionLevel, RiskLevel } from './security.js';

export interface ToolHttpSpec {
  method: HttpMethod;
  path: string;
  pathParams: string[];
  queryParams: string[];
  /** 非对象正文从此参数解包，同名路径参数需同时保留在正文中。 */
  bodyField?: string;
  sharedBodyParams?: string[];
  uploadField?: string;
  bodyMode: 'json' | 'multipart' | 'none';
  responseMode: 'json' | 'binary' | 'text';
}

export interface ToolDefinition {
  name: string;
  module: string;
  description: string;
  /** 英文检索词，映射到 MCP _meta["anthropic/searchHint"]。 */
  searchHint: string;
  permission: PermissionLevel;
  riskLevel: RiskLevel;
  isWrite: boolean;
  requiresPanel: boolean;
  inputSchema: Record<string, unknown>;
  httpSpec?: ToolHttpSpec;
}

export interface ToolExecutionContext {
  requestId: string;
  tool: ToolDefinition;
  panelId?: string;
  panel?: PanelApiAdapter;
  approvalId?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export type ToolExecutionResult<T = unknown> =
  | { ok: true; data: T; message?: string; truncated?: boolean }
  | { ok: false; code: string; message: string; approvalId?: string; resultUnknown?: boolean };

export type ToolHandler<Args = Record<string, unknown>, Result = unknown> =
  (args: Args, context: ToolExecutionContext) => Promise<ToolExecutionResult<Result>>;
