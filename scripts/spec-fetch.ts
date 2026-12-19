import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fetchSwagger } from '../src/codegen/extractor.js';
import { operations } from '../src/codegen/swagger.js';

const { values: { source, url } } = parseArgs({ options: { source: { type: 'string' }, url: { type: 'string' } } });
if ((source && url) || (!url && source !== 'github')) {
  throw new Error('请指定 --source github 或 --url <面板地址>');
}
const { repo, branch, sourceFile } = JSON.parse(await readFile('specs/upstream/manifest.json', 'utf8'));
const target = new URL(url ?? `https://raw.githubusercontent.com/${repo}/${branch}/${sourceFile}`);
if (url && !/\/(?:docs\.go|doc\.json)$/.test(target.pathname)) {
  target.pathname = target.pathname.replace(/\/+$/, '') + '/1panel/swagger/doc.json';
}
const spec = await fetchSwagger(target);
const count = operations(spec).length;
if (!count || (spec.basePath && spec.basePath !== '/api/v2')) throw new Error('未获取到有效的 1Panel v2 接口');
await writeFile('specs/upstream/swagger-v2.json', JSON.stringify(spec, null, 2) + '\n');
process.stdout.write(`已更新 swagger-v2.json（${count} 个操作）。使用 spec:generate --input specs/upstream/swagger-v2.json 生成工具。\n`);
