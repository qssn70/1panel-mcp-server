import type { Redactor } from '../security/redactor.js';
import { PanelApiError } from '../types/panel.js';
import type { ToolExecutionResult } from '../types/tool.js';

export interface Output {
  text: string;
  isError: boolean;
  resultUnknown?: boolean;
}

const notice = '\n内容已截断，请缩小查询范围或使用分页参数分批查看。';

function cut(text: string, size: number) {
  return text.slice(0, Math.max(size, 0)).replace(/[\uD800-\uDBFF]$/, '');
}

// 只保留能完整展示的成员，嵌套对象超限时继续向下裁剪，保证 JSON 可解析。
function preview(value: unknown, size: number): string {
  if (!value || typeof value !== 'object') {
    if (typeof value !== 'string') return JSON.stringify(value) ?? 'null';
    const text = cut(value, size - 2);
    const encoded = JSON.stringify(text);
    if (text === value && encoded.length <= size) return encoded;
    let length = Math.min(text.length, size - 3);
    while (length && JSON.stringify(cut(text, length)).length + 1 > size) length = Math.floor(length / 2);
    return JSON.stringify(cut(text, length) + '…');
  }
  const array = Array.isArray(value);
  let text = array ? '[' : '{';
  for (const [key, item] of Object.entries(value)) {
    const prefix = (text.length === 1 ? '' : ',') + (array ? '' : JSON.stringify(key) + ':');
    const budget = size - text.length - prefix.length - 1;
    if (budget < 3) break;
    const part = preview(item, budget);
    if (part.length > budget) break;
    text += prefix + part;
  }
  return text + (array ? ']' : '}');
}

export function formatResult(result: ToolExecutionResult, redactor: Redactor, limit: number): Output {
  const prefix = result.ok && result.message ? redactor.redactText(result.message) + '\n' : '';
  const value = redactor.redact(result.ok ? result.data :
    (result.resultUnknown ? '结果未知，请先核实状态，勿直接重试。' : '') + result.message).value;
  let text = prefix + (typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '完成');
  if (text.length > limit && typeof value !== 'string') text = prefix + JSON.stringify(value);
  if (text.length > limit) {
    const size = limit - notice.length;
    text = cut((typeof value === 'string' || size < prefix.length + 3
      ? cut(text, size) : prefix + preview(value, size - prefix.length)) + notice, limit);
  }
  return { text, isError: !result.ok, ...(!result.ok && result.resultUnknown ? { resultUnknown: true } : {}) };
}

export function failure(error: unknown): ToolExecutionResult {
  if (error instanceof PanelApiError) return {
    ok: false, code: error.code, resultUnknown: error.resultUnknown, message: '面板操作失败，' + error.message,
  };
  return { ok: false, code: 'ERROR', message: '操作失败，' + (error instanceof Error ? error.message : '请检查参数或服务日志') };
}
