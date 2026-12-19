import type { PanelApiAdapter, PanelDownload, PanelQuery, PanelRequestOptions, QueryValue } from '../types/panel.js';
import type { ToolDefinition } from '../types/tool.js';
import { controlKeys, type Redactor } from '../security/index.js';

const reserved = new Set([...controlKeys, 'panel_id']);
const scalar = (value: unknown): value is QueryValue => ['number', 'string', 'boolean'].includes(typeof value);

function decodeFile(value: unknown, key: string) {
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'base64');
    const encoded = bytes.toString('base64');
    if (value === encoded || value === encoded.replace(/=+$/, '')) return bytes;
  }
  throw new Error('上传文件的 Base64 编码无效 ' + key);
}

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
  const { method, pathParams, queryParams, bodyMode, bodyField, sharedBodyParams, responseMode } = tool.httpSpec;
  let path = tool.httpSpec.path;
  const body = Object.fromEntries(Object.entries(args).filter(([k]) => !reserved.has(k)));
  if (path === '/containers/operate' && body.operation === 'delete') body.operation = 'remove';
  for (const key of pathParams) {
    const value = body[key];
    if (!scalar(value) || ['', '.', '..'].includes(String(value))) throw new Error('路径参数无效 ' + key);
    const encoded = encodeURIComponent(String(value));
    path = path.replaceAll('{' + key + '}', encoded).split('/').map(p => p === ':' + key ? encoded : p).join('/');
    if (!sharedBodyParams?.includes(key)) delete body[key];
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
    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') throw new Error('不支持此上传方法');
    if (path === '/websites/ssl/upload/file') {
      const form = new FormData();
      for (const field of ['type', 'description', 'sslID']) {
        if (typeof body[field] === 'string') form.append(field, body[field]);
      }
      for (const field of ['privateKeyFile', 'certificateFile']) {
        form.append(field, new Blob([decodeFile(body[field], field)]), field + '.pem');
      }
      return (await panel.request({ ...base, body: form, isWrite: true })).data;
    }
    const { filename, file_base64, ...rest } = body;
    if (typeof filename !== 'string' || !filename) throw new Error('上传必须提供 filename');
    const field = tool.httpSpec.uploadField ?? 'file';
    if (Object.hasOwn(rest, 'file') || Object.hasOwn(rest, field)) throw new Error('请使用 file_base64 指定文件内容');
    const fields = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, scalar(v) ? String(v) : JSON.stringify(v)]));
    // 分块接口同时读取独立的 filename 表单项和 chunk 文件部分。
    if (field === 'chunk') fields.filename = filename;
    return (await panel.uploadFile({ ...base, method, filename, fields, field,
      file: decodeFile(file_base64, 'file_base64') })).data;
  }
  const request: Omit<PanelRequestOptions, 'responseMode'> = { ...base, isWrite: tool.isWrite };
  if (path === '/core/auth/login') {
    if (typeof body.EntranceCode !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.EntranceCode)) {
      throw new Error('安全入口编码无效');
    }
    request.entranceCode = body.EntranceCode;
    delete body.EntranceCode;
  }
  if (bodyMode === 'json') request.body = bodyField ? body[bodyField] : body;
  if (responseMode === 'binary') return safeDownload(await panel.downloadFile(request), redactor);
  if (responseMode === 'text') return safeDownload(await panel.downloadFile({ ...request, responseMode }), redactor);
  return (await panel.request({ ...request, responseMode })).data;
}
