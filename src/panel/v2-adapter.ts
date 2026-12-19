import { readFile } from 'node:fs/promises';
import { publicInfo } from './info.js';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from 'undici';
import type { PanelConfig } from '../types/config.js';
import {
  PanelApiError, type PanelApiAdapter, type PanelApiResponse, type PanelRequestOptions,
  type PanelDownload, type DownloadOptions, type PanelQuery, type UploadOptions, type PanelInfo,
} from '../types/panel.js';
import { CircuitBreaker, type CircuitOptions } from './circuit-breaker.js';
import { abortError, Semaphore } from './concurrency.js';
import { buildAuthHeaders } from './signer.js';
import { readResponse } from './response.js';

const unknownResult = '请求结果未知，为防重复执行未自动重试，请先查询状态核实';
const defaultLimit = 16 * 1024 * 1024;
const transient = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ETIMEDOUT', 'ENETUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

function normalizeError(error: unknown, signal: AbortSignal): PanelApiError {
  if (signal.aborted) return abortError(signal);
  if (error instanceof PanelApiError) return error;
  const cause = error instanceof Error ? error.cause : undefined;
  const retryable = cause && typeof cause === 'object' && 'code' in cause && transient.has(String(cause.code));
  return new PanelApiError('面板连接失败，请检查网络、地址及 TLS 证书', retryable ? 'TRANSIENT' : 'NETWORK');
}

function serverFailure(error: PanelApiError) {
  return (error.status ?? 0) >= 500 || /^5\d\d$/.test(error.code) ||
    ['TIMEOUT', 'NETWORK', 'TRANSIENT'].includes(error.code);
}

function encodeBody(body: unknown) {
  if (body === undefined) return {};
  if (body instanceof FormData) return { body };
  try {
    const json = JSON.stringify(body);
    if (json !== undefined) return { body: json };
  } catch { /* 避免泄露无法序列化的参数 */ }
  throw new PanelApiError('请求正文无法转换为 JSON', 'INVALID_BODY');
}

export class V2Adapter implements PanelApiAdapter {
  readonly #config: PanelConfig;
  readonly #breaker: CircuitBreaker;
  readonly #semaphore: Semaphore;
  readonly #info: PanelInfo;
  #agent?: Agent;

  constructor(config: PanelConfig, circuit?: CircuitOptions) {
    this.#config = structuredClone(config);
    this.#info = publicInfo(config);
    this.#breaker = new CircuitBreaker(circuit);
    this.#semaphore = new Semaphore(config.max_concurrency);
  }

  getInfo(): PanelInfo {
    return {
      ...this.#info, tags: [...this.#info.tags], circuit: this.#breaker.state,
      active: this.#semaphore.active, queued: this.#semaphore.queued,
    };
  }

  buildAuthHeaders(timestamp?: number) { return buildAuthHeaders(this.#config, timestamp); }

  #url(path: string, query?: PanelQuery): URL {
    const url = new URL(this.#config.url);
    const base = url.pathname.replace(/\/+$/, '').replace(/\/api\/v2$/, '') + '/api/v2/';
    if (!path || /[?#\\]/.test(path) || path.startsWith('//') || /^[a-z]+:/i.test(path)) {
      throw new PanelApiError('请使用面板 API 相对路径', 'INVALID_PATH');
    }
    url.pathname = base + path.replace(/^\/?(?:api\/v2\/)?/, '');
    if (!url.pathname.startsWith(base)) throw new PanelApiError('路径超出面板 API 范围', 'INVALID_PATH');
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
    }
    return url;
  }

  buildWsUrl(path: string, query?: PanelQuery): string {
    const url = this.#url(path, query);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.href;
  }

  async #dispatcher(signal: AbortSignal) {
    const tls = this.#config.tls;
    if (!tls.ca_cert_path && tls.reject_unauthorized) return {};
    try {
      if (!this.#agent) {
        const ca = tls.ca_cert_path ? await readFile(tls.ca_cert_path, { signal }) : undefined;
        this.#agent ??= new Agent({ connect: {
          rejectUnauthorized: tls.reject_unauthorized, ...(ca ? { ca } : {}),
        } });
      }
      return { dispatcher: this.#agent };
    } catch {
      if (signal.aborted) throw abortError(signal);
      throw new PanelApiError('无法读取面板 CA 证书，请检查路径和权限', 'INVALID_CA');
    }
  }

  async request<T = unknown>(options: PanelRequestOptions): Promise<PanelApiResponse<T>> {
    const timeout = options.timeoutMs ?? this.#config.timeout_ms;
    const limit = options.maxBytes ?? defaultLimit;
    if (![timeout, limit].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647)) {
      throw new PanelApiError('请求超时或体积上限无效', 'INVALID_LIMIT');
    }
    const timer = AbortSignal.timeout(timeout);
    const signal = options.signal ? AbortSignal.any([options.signal, timer]) : timer;
    this.#breaker.assertAvailable();
    const release = await this.#semaphore.acquire(signal);
    try {
      if (signal.aborted) throw abortError(signal);
      const url = this.#url(options.path, options.query);
      const body = encodeBody(options.body);
      if (options.method === 'GET' && body.body !== undefined) {
        throw new PanelApiError('GET 请求不能携带正文', 'INVALID_BODY');
      }
      const init = {
        method: options.method, signal, redirect: 'manual' as const,
        ...body, ...await this.#dispatcher(signal),
      };
      if (signal.aborted) throw abortError(signal);
      const complete = this.#breaker.begin();
      const write = options.isWrite ?? options.method !== 'GET';
      for (let attempt = 0; ; attempt++) {
        try {
          const headers = this.buildAuthHeaders();
          if (options.entranceCode && options.path === '/core/auth/login') headers.EntranceCode = options.entranceCode;
          if (typeof body.body === 'string') headers['Content-Type'] = 'application/json';
          const response = await fetch(url, { ...init, headers });
          const result = await readResponse(response, options.responseMode ?? 'json', limit);
          if (complete('success')) {
            this.#info.health = 'healthy';
            this.#info.lastError = null;
          }
          return result as PanelApiResponse<T>;
        } catch (error) {
          let failure = normalizeError(error, signal);
          if (this.#config.signature_version === 'hmac-sha256' &&
              (failure.status === 401 || failure.code === '401' || failure.code === 'ErrApiConfigKeyInvalid')) {
            failure = new PanelApiError(failure.message + '。若目标 1Panel 版本低于 v2.6，请将 signature_version 设为 md5',
              failure.code, failure.status, failure.resultUnknown);
          }
          const retryable = failure.code === 'TRANSIENT' || [502, 503, 504].includes(failure.status ?? 0);
          if (!write && options.method === 'GET' && retryable && attempt < 2) {
            try {
              await delay(100 * 2 ** attempt, undefined, { signal });
              continue;
            } catch { failure = abortError(signal); }
          }
          const failed = serverFailure(failure);
          const cancelled = failure.code === 'CANCELLED';
          if (write && (failed || cancelled || ['INVALID_RESPONSE', 'TOO_LARGE'].includes(failure.code))) {
            failure = new PanelApiError(failure.message + '。' + unknownResult, failure.code, failure.status, true);
          }
          if (complete(cancelled ? 'ignore' : failed ? 'failure' : 'success') && !cancelled) {
            this.#info.health = 'unhealthy';
            this.#info.lastError = failure.message;
          }
          throw failure;
        }
      }
    } finally { release(); }
  }

  uploadFile<T = unknown>(options: UploadOptions): Promise<PanelApiResponse<T>> {
    const { fields, field, file, filename, method = 'POST', ...control } = options;
    const form = new FormData();
    for (const [key, value] of Object.entries(fields ?? {})) form.append(key, value);
    form.append(field ?? 'file', file instanceof Blob ? file : new Blob([new Uint8Array(file)]), filename);
    return this.request<T>({ ...control, method, body: form, isWrite: true });
  }

  async downloadFile(options: DownloadOptions): Promise<PanelDownload> {
    const response = await this.request<PanelDownload>({ ...options, responseMode: options.responseMode ?? 'binary' });
    return response.data;
  }

  async healthCheck(): Promise<PanelInfo> {
    try { await this.request({ method: 'GET', path: '/dashboard/base/os' }); }
    catch (error) {
      if (!(error instanceof PanelApiError)) throw error;
      // 请求自身已记录网络状态；此处只补充发送前的本地错误。
      if (error.code === 'INVALID_CA' || (error.code === 'TIMEOUT' && !error.status)) {
        this.#info.health = 'unhealthy';
        this.#info.lastError = error.message;
      }
    }
    this.#info.lastCheckedAt = Date.now();
    return this.getInfo();
  }

  async close() { await this.#agent?.close(); }
}
