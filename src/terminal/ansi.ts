import { stripVTControlCharacters } from 'node:util';

export function stripAnsi(text: string) {
  return stripVTControlCharacters(text).replace(/\r\n/g, '\n');
}

/** 清洗模式分页时，控制序列不占显示字符，也不在序列内部断页。 */
export function pageEnd(raw: string, limit: number, strip: boolean) {
  if (raw.length <= limit) return raw.length;
  let end = 0;
  const tokens = strip
    // eslint-disable-next-line no-control-regex -- 按完整的 ANSI 控制序列分页
    ? raw.matchAll(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\r\n|./gsu)
    : raw.matchAll(/./gsu);
  for (const [token] of tokens) {
    if (token.length === 1 || !strip || stripAnsi(token)) {
      if (limit-- <= 0) break;
    }
    end += token.length;
  }
  return end;
}
