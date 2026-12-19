import { PanelApiError, type PanelApiResponse, type PanelDownload } from '../types/panel.js';

const diagnostics: [RegExp, string, string][] = [
  [/ErrApiConfigIPInvalid|IP 不在白名单|IP is not on the whitelist/i,
    'ErrApiConfigIPInvalid', '请在目标面板「面板设置 → API 接口」将 MCP Server 出口 IP 加入白名单'],
  [/ErrApiConfigKeyTimeInvalid|API 接口时间戳错误|Invalid API timestamp/i,
    'ErrApiConfigKeyTimeInvalid', '请检查 MCP Server 与面板的时钟同步（NTP）及 ApiKeyValidityTime 有效期'],
  [/ErrApiConfigStatus(?:Invalid)?|API 接口禁止访问|API access disabled/i,
    'ErrApiConfigStatus', '目标面板未开启 API 接口，请在「面板设置 → API 接口」开启'],
  [/ErrApiConfigKeyInvalid|API 接口密钥错误|Invalid API key/i,
    'ErrApiConfigKeyInvalid', '请检查 API 密钥、Key ID 和签名版本'],
  [/ErrApiConfigKeyExpired|API Key 已到期|API Key has expired/i,
    'ErrApiConfigKeyExpired', 'API 密钥已过期，请更换或调整有效期'],
  [/ErrApiConfigDisable|此接口禁止使用 API|interface prohibits API/i,
    'ErrApiConfigDisable', '该接口不允许 API 密钥调用'],
];

function diagnose(status: number, code: string, message: string): PanelApiError {
  // 只匹配已知诊断，不回显任意上游错误、HTML、密钥或请求正文。
  for (const [pattern, id, advice] of diagnostics) {
    if (pattern.test(code) || pattern.test(message)) return new PanelApiError(id + '：' + advice, id, status);
  }
  if (status === 403 && /origin|sec-fetch-site/i.test(message)) {
    return new PanelApiError('WebSocket 被拒绝，请勿发送跨域 Origin 或 Sec-Fetch-Site', 'ORIGIN', status);
  }
  const safeCode = /^\d{1,5}$/.test(code) ? code : 'API_ERROR';
  return new PanelApiError('面板请求失败，HTTP ' + status + '，业务码 ' + safeCode, safeCode, status);
}

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  const tooLarge = new PanelApiError('面板响应超过体积上限', 'TOO_LARGE', response.status);
  if (!response.body) return Buffer.alloc(0);
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw tooLarge;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

function filename(disposition: string): string {
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition)?.[1];
  let name = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(disposition)?.slice(1).find(Boolean);
  if (encoded) {
    try { name = decodeURIComponent(encoded); } catch { /* 回退到普通文件名 */ }
  }
  const leaf = name?.split(/[\\/]/).pop()?.trim();
  return leaf && leaf !== '..' && leaf !== '.' && !/[\r\n]/.test(leaf) ? leaf : 'download';
}

export async function readResponse(
  response: Response, mode: 'json' | 'text' | 'binary', limit: number,
): Promise<PanelApiResponse> {
  const status = response.status;
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  const disposition = response.headers.get('content-disposition') ?? '';
  const bytes = await readLimited(response, limit);
  const download = mode !== 'json';
  const parse = !download || !response.ok || (!disposition && /json/i.test(contentType));
  let body: unknown;
  if (parse && bytes.length) {
    const text = bytes.toString('utf8');
    try { body = JSON.parse(text); }
    catch {
      if (!response.ok) throw diagnose(status, String(status), text);
      if (!download) throw new PanelApiError('面板返回了无效的 JSON 响应', 'INVALID_RESPONSE', status);
    }
  }
  const envelope = body && typeof body === 'object' && 'code' in body ? body as Record<string, unknown> : undefined;
  const code = envelope?.code ?? status;
  const message = typeof envelope?.message === 'string' ? envelope.message : '';
  if (!response.ok || (envelope && !['200', '0'].includes(String(code)))) {
    throw diagnose(status, String(code), message || bytes.toString('utf8'));
  }
  if (download) {
    const data: PanelDownload = {
      base64: bytes.toString('base64'), size: bytes.length, contentType,
      filename: filename(disposition),
    };
    return { status, code: status, message: '', data };
  }
  if (!bytes.length && status !== 204) throw new PanelApiError('面板响应为空', 'INVALID_RESPONSE', status);
  return {
    status, code: typeof code === 'number' ? code : String(code), message,
    data: envelope ? envelope.data : body,
  };
}
