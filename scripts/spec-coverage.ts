import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { generateCatalog } from '../src/codegen/catalog.js';
import { calculateCoverage, renderCoverage } from '../src/codegen/coverage.js';
import { readSwagger } from '../src/codegen/extractor.js';

const { values } = parseArgs({ options: { out: { type: 'string' }, input: { type: 'string' } } });
const report = renderCoverage(calculateCoverage(generateCatalog(await readSwagger(values.input))), Boolean(values.input));
if (values.out) await writeFile(values.out, report);
else process.stdout.write(report);
