import type { PanelConfig } from './config.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
export type QueryValue = string | number | boolean;
export type PanelQuery = Record<string, QueryValue | readonly QueryValue[] | undefined>;
export type CircuitBreakerState = 'closed' | 'open' | 'half_open';
export type PanelHealthStatus = 'unknown' | 'healthy' | 'unhealthy' | 'unsupported';

export interface PanelRuntimeState {
  health: PanelHealthStatus;
  circuit: CircuitBreakerState;
  active: number;
  queued: number;
  lastError: string | null;
  lastCheckedAt: number | null;
}

export type PanelInfo = Pick<PanelConfig,
  'id' | 'name' | 'url' | 'api_version' | 'default' | 'protected' | 'tags' | 'max_permission' | 'max_concurrency'
> & PanelRuntimeState;

export interface RequestControl {
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
}

export interface PanelRequestOptions extends RequestControl {
  method: HttpMethod;
  /** 相对 /api/v2 的路径，参数通过 query 独立传递。 */
  path: string;
  query?: PanelQuery;
  body?: unknown;
  /** 仅用于登录接口，不能覆盖面板签名头。 */
  entranceCode?: string;
  /** 有副作用的 GET 也必须显式传 true。 */
  isWrite?: boolean;
  responseMode?: 'json' | 'binary' | 'text';
}

export interface UploadOptions extends RequestControl {
  path: string;
  query?: PanelQuery;
  file: Blob | Uint8Array;
  filename: string;
  field?: string;
  fields?: Record<string, string>;
  method?: 'POST' | 'PUT' | 'PATCH';
}
export type DownloadOptions = Omit<PanelRequestOptions, 'responseMode'> & { responseMode?: 'binary' | 'text' };
export interface PanelDownload {
  base64: string;
  contentType: string;
  filename: string;
  size: number;
}

/** 内部响应。交给模型或审计前必须经过 Redactor，包括解码后的文件内容。 */
export interface PanelApiResponse<T = unknown> {
  status: number;
  code: number | string;
  message: string;
  data: T;
}

export class PanelApiError extends Error {
  override readonly name = 'PanelApiError';
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    readonly resultUnknown = false,
  ) { super(message); }
}

export interface PanelApiAdapter {
  request<T = unknown>(options: PanelRequestOptions): Promise<PanelApiResponse<T>>;
  uploadFile<T = unknown>(options: UploadOptions): Promise<PanelApiResponse<T>>;
  downloadFile(options: DownloadOptions): Promise<PanelDownload>;
  healthCheck(): Promise<PanelInfo>;
  buildAuthHeaders(timestamp?: number): Record<string, string>;
  buildWsUrl(path: string, query?: PanelQuery): string;
  getInfo(): PanelInfo;
  close(): Promise<void>;
}
