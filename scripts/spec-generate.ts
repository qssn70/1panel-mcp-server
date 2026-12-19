import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { generateCatalog } from '../src/codegen/catalog.js';
import { calculateCoverage, renderCoverage } from '../src/codegen/coverage.js';
import { readSwagger } from '../src/codegen/extractor.js';

const { values } = parseArgs({ options: { input: { type: 'string' } } });
const spec = await readSwagger(values.input);
const catalog = generateCatalog(spec);
const summary = calculateCoverage(catalog);
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

await mkdir('src/generated', { recursive: true });
await mkdir('docs', { recursive: true });
await writeFile('specs/upstream/swagger-v2.json', json(spec));
await writeFile('src/generated/tools-catalog.json', json(catalog.tools));
await writeFile('src/generated/tools-catalog.ts', `// 由 pnpm run spec:generate 生成。
import type { ToolDefinition } from '../types/tool.js';
import catalog from './tools-catalog.json' with { type: 'json' };

export const toolsCatalog: ToolDefinition[] = catalog as ToolDefinition[];
export default toolsCatalog;
`);
await writeFile('src/generated/coverage-summary.json', json(summary));
await writeFile('docs/api-coverage.md', renderCoverage(summary, Boolean(values.input)));
process.stdout.write(`共 ${summary.total} 个操作，生成 ${summary.generated} 个工具，覆盖 ${summary.moduleCount} 个模块。\n`);
