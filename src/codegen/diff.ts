import { generateCatalog, loadConfig } from './catalog.js';
import { expandSchema } from './normalizer.js';
import { operations, type Endpoint, type Schema, type Swagger } from './swagger.js';

interface Field {
  type: string;
  required: boolean;
}
interface Change {
  parameter: string;
  before: Field | null;
  after: Field | null;
}

// 使用原始上游参数而非覆盖后的 MCP 参数，以免修正配置掩盖了上游的变更。
function fields(spec: Swagger, op: Endpoint) {
  const result = new Map<string, Field>();
  function visit(name: string, schema: Schema, required: boolean) {
    result.set(name, { type: schema.type ?? 'any', required });
    for (const [key, value] of Object.entries(schema.properties ?? {})) {
      visit(`${name}.${key}`, value, schema.required?.includes(key) ?? false);
    }
    if (schema.items) visit(name + '[]', schema.items, false);
    if (typeof schema.additionalProperties === 'object') visit(name + '.*', schema.additionalProperties, false);
  }
  for (const { required, ...param } of op.parameters) {
    const schema = expandSchema(param.schema ?? param, spec);
    if (param.type === 'file') schema.type = 'file';
    visit(`${param.in}.${param.name}`, schema, required ?? false);
  }
  return result;
}

export function diffSpecs(oldSpec: Swagger, newSpec: Swagger, config = loadConfig()) {
  function index(spec: Swagger) {
    const names = new Map(generateCatalog(spec, config).tools.map(t => [`${t.httpSpec!.method} ${t.httpSpec!.path}`, t.name]));
    return new Map(operations(spec).map(op => [op.key, {
      tool: names.get(op.key) ?? null, params: fields(spec, op),
    }]));
  }
  const previous = index(oldSpec);
  const current = index(newSpec);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: { endpoint: string; changes: Change[] }[] = [];
  const affected = new Set<string>();
  for (const key of [...new Set([...previous.keys(), ...current.keys()])].sort()) {
    const from = previous.get(key);
    const to = current.get(key);
    if (!from) added.push(key);
    else if (!to) removed.push(key);
    else {
      const changes: Change[] = [];
      for (const parameter of [...new Set([...from.params.keys(), ...to.params.keys()])].sort()) {
        const before = from.params.get(parameter) ?? null;
        const after = to.params.get(parameter) ?? null;
        if (before?.type !== after?.type || before?.required !== after?.required) changes.push({ parameter, before, after });
      }
      if (!changes.length && from.tool === to.tool) continue;
      changed.push({ endpoint: key, changes });
    }
    if (from?.tool) affected.add(from.tool);
    if (to?.tool) affected.add(to.tool);
  }
  return { added, removed, changed, affectedTools: [...affected].sort() };
}

export function renderDiff(diff: ReturnType<typeof diffSpecs>) {
  const describe = (v: Field | null) => v ? `${v.type}（${v.required ? '必填' : '可选'}）` : '无';
  const list = (rows: string[]) => rows.length ? rows.map(row => `- \`${row}\``) : ['无'];
  return [
    '# 1Panel 上游 API 变更', '', `## 新增操作（${diff.added.length}）`, ...list(diff.added),
    '', `## 删除操作（${diff.removed.length}）`, ...list(diff.removed),
    '', `## 变更操作（${diff.changed.length}）`,
    ...diff.changed.flatMap(({ endpoint, changes }) => [
      `- \`${endpoint}\``, ...(changes.length ? changes.map(c =>
        `  - \`${c.parameter}\` ${describe(c.before)} → ${describe(c.after)}`) : ['  - 工具名变化']),
    ]),
    '', `## 受影响的工具（${diff.affectedTools.length}）`, ...list(diff.affectedTools), '',
  ].join('\n');
}
