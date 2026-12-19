import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { diffSpecs, renderDiff } from '../src/codegen/diff.js';
import { readSwagger } from '../src/codegen/extractor.js';

const { values } = parseArgs({ options: {
  old: { type: 'string', default: 'specs/upstream/docs.go' },
  new: { type: 'string', default: 'specs/upstream/swagger-v2.json' },
  out: { type: 'string' }, format: { type: 'string', default: 'both' },
} });
const diff = diffSpecs(await readSwagger(values.old), await readSwagger(values.new));
const json = JSON.stringify(diff, null, 2) + '\n';
const markdown = renderDiff(diff);
const report = new Map([['json', json], ['markdown', markdown], ['both', markdown + '\n```json\n' + json + '```\n']]).get(values.format);
if (!report) throw new Error('格式应为 json、markdown 或 both');
if (values.out) await writeFile(values.out, report);
else process.stdout.write(report);
