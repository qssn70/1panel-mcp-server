import { readFile } from 'node:fs/promises';
import type { Swagger } from './swagger.js';

export function extractSwagger(source: string): Swagger {
  let json = source.trim();
  if (!json.startsWith('{')) {
    // swaggo 把反引号拆成多个 Go 字符串片段，先拼回原始模板。
    const template = source.replace(/`\s*\+\s*"`"\s*\+\s*`/g, '``')
      .match(/\bdocTemplate\s*(?:string\s*)?=\s*`((?:[^`]|``)*)`/);
    if (!template) throw new Error('未找到 Go 原始字符串 docTemplate');
    json = template[1]!.replaceAll('``', '`')
      .replace(/\{\{\s*marshal\s+\.Schemes\s*\}\}/g, '[]')
      .replace(/\{\{\s*(?:escape\s+)?\.(\w+)\s*\}\}/g, (_, key) => key === 'BasePath' ? '/api/v2' : '');
  }
  const spec = JSON.parse(json) as Swagger;
  if (spec?.swagger !== '2.0' || !spec.paths || typeof spec.paths !== 'object' || Array.isArray(spec.paths)) {
    throw new Error('需要含 paths 的 Swagger 2.0 文档');
  }
  return spec;
}

export async function readSwagger(path = 'specs/upstream/docs.go'): Promise<Swagger> {
  return extractSwagger(await readFile(path, 'utf8'));
}

export async function fetchSwagger(url: string | URL): Promise<Swagger> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`抓取规范失败，HTTP ${response.status}`);
  return extractSwagger(await response.text());
}
