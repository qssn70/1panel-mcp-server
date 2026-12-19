import type { PanelApiAdapter, PanelDownload, PanelQuery, QueryValue } from '../types/panel.js';
import type { ToolDefinition } from '../types/tool.js';
import { controlKeys, type Redactor } from '../security/index.js';

const reserved = new Set([...controlKeys, 'panel_id']);
const scalar = (value: unknown): value is QueryValue => ['number', 'string', 'boolean'].includes(typeof value);

function safeDownload(file: PanelDownload, redactor: Redactor) {
  const { filename, contentType, size } = file;
  const meta = { filename, contentType, size };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(file.base64, 'base64'));
    if (!text.includes('\0')) {
      let content: unknown = text;
      try { content = JSON.parse(text); } catch { /* 普通文本 */ }
      return { ...meta, content: redactor.redact(content).value };
    }
  } catch { /* 二进制文件无法安全检查，仅返回元信息 */ }
  return { ...meta, message: '二进制内容已省略' };
}

export async function executeHttp(tool: ToolDefinition, args: Record<string, unknown>,
  panel: PanelApiAdapter, redactor: Redactor, signal: AbortSignal) {
  if (!tool.httpSpec) throw new Error('未配置面板接口');
  const { method, pathParams, queryParams, bodyMode, responseMode } = tool.httpSpec;
  let path = tool.httpSpec.path;
  const body = Object.fromEntries(Object.entries(args).filter(([k]) => !reserved.has(k)));
  for (const key of pathParams) {
    const value = body[key];
    if (!scalar(value) || ['', '.', '..'].includes(String(value))) throw new Error('路径参数无效 ' + key);
    const encoded = encodeURIComponent(String(value));
    path = path.replaceAll('{' + key + '}', encoded).split('/').map(p => p === ':' + key ? encoded : p).join('/');
    delete body[key];
  }
  if (/[{}]/.test(path)) throw new Error('接口路径参数不完整');
  const query: PanelQuery = Object.create(null);
  for (const key of queryParams) {
    if (!Object.hasOwn(body, key)) continue;
    const value = body[key];
    if (scalar(value) || (Array.isArray(value) && value.every(scalar))) query[key] = value;
    else throw new Error('查询参数无效 ' + key);
    delete body[key];
  }
  const base = { method, path, query, signal };
  if (bodyMode === 'multipart') {
    const { filename, file_base64, ...rest } = body;
    if (typeof filename !== 'string' || !filename || typeof file_base64 !== 'string' ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(file_base64) || file_base64.length % 4 === 1) {
      throw new Error('上传必须提供有效的 file_base64 和 filename');
    }
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') throw new Error('不支持此上传方法');
    const fields = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, scalar(v) ? String(v) : JSON.stringify(v)]));
    return (await panel.uploadFile({ ...base, method, filename, fields, file: Buffer.from(file_base64, 'base64') })).data;
  }
  const request = { ...base, isWrite: tool.isWrite, ...(bodyMode === 'json' ? { body } : {}) };
  if (responseMode === 'binary') return safeDownload(await panel.downloadFile(request), redactor);
  if (responseMode === 'text') return safeDownload(await panel.downloadFile({ ...request, responseMode }), redactor);
  return (await panel.request({ ...request, responseMode })).data;
}
