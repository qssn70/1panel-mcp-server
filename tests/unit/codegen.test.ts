import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { generateCatalog, loadConfig } from '../../src/codegen/catalog.js';
import { calculateCoverage, renderCoverage } from '../../src/codegen/coverage.js';
import { diffSpecs, renderDiff } from '../../src/codegen/diff.js';
import { extractSwagger, fetchSwagger, readSwagger } from '../../src/codegen/extractor.js';
import { expandSchema, propertyKey, type InputSchema } from '../../src/codegen/normalizer.js';
import { normalizePath, operations, type Schema, type Swagger } from '../../src/codegen/swagger.js';
import toolsCatalog from '../../src/generated/tools-catalog.js';

const spec = await readSwagger();
const config = loadConfig();
const catalog = generateCatalog(spec, config);
const { tools } = catalog;
const byKey = new Map(tools.map(tool => [`${tool.httpSpec!.method} ${tool.httpSpec!.path}`, tool]));
function tool(key: string) {
  const t = byKey.get(key);
  if (!t) throw new Error(`缺少工具 ${key}`);
  return t;
}

describe('Swagger 快照', () => {
  it('解析 Go 拼接反引号，完整提取上游操作和标签', async () => {
    expect(spec.basePath).toBe('/api/v2');
    expect(spec).toEqual(await readSwagger('specs/upstream/swagger-v2.json'));
    const ops = operations(spec);
    expect(ops).toHaveLength(850);
    expect(ops.filter(o => o.method === 'POST')).toHaveLength(710);
    expect(new Set(ops.map(o => o.tag))).toEqual(new Set(Object.keys(config.locale.modules)));
    expect(Object.keys(config.locale.words).length).toBeGreaterThan(100);
    expect(JSON.stringify(spec)).toContain('`1Panel-Timestamp`');
    expect(toolsCatalog).toEqual(tools);
  });

  it('处理 swaggo 模板并拒绝无效文档', () => {
    const source = 'const docTemplate = `{"swagger":"2.0","basePath":"{{.BasePath}}","paths":{},'
      + '"schemes":{{ marshal .Schemes }},"description":"{{escape .Description}}"}`';
    expect(extractSwagger(source)).toMatchObject({ schemes: [], basePath: '/api/v2' });
    expect(() => extractSwagger('package docs')).toThrow(/docTemplate/);
    expect(() => extractSwagger('{}')).toThrow(/Swagger/);
  });

  it('从回环 HTTP 服务获取 Go 或 JSON 规范并检测 HTTP 失败', async () => {
    const json = '{"swagger":"2.0","paths":{"/ping":{"get":{}}}}';
    const server = createServer((req, res) => {
      if (req.url === '/bad') res.writeHead(404);
      res.end(req.url === '/docs.go' ? 'const docTemplate = `' + json + '`' : json);
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('无法启动测试服务器');
      const url = `http://127.0.0.1:${address.port}`;
      expect(await fetchSwagger(url + '/docs.go')).toEqual(JSON.parse(json));
      expect(await fetchSwagger(url + '/1panel/swagger/doc.json')).toEqual(JSON.parse(json));
      await expect(fetchSwagger(url + '/bad')).rejects.toThrow(/404/);
    } finally {
      server.close();
    }
  });
});

function checkSchema(schema: Schema) {
  expect(schema).not.toHaveProperty('$ref');
  expect(schema).not.toHaveProperty('definitions');
  expect(schema.enum?.some(v => String(v).includes('/'))).not.toBe(true);
  for (const key of schema.required ?? []) expect(Object.hasOwn(schema.properties ?? {}, key)).toBe(true);
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    expect(key).toMatch(/^[a-zA-Z0-9_.-]{1,64}$/);
    expect(value.description).toMatch(/\p{Script=Han}/u);
    checkSchema(value);
  }
  if (schema.items) checkSchema(schema.items);
  if (typeof schema.additionalProperties === 'object') checkSchema(schema.additionalProperties);
}

describe('工具目录', () => {
  it('全量符合 Hermes 的 schema、名称、描述和检索约束', () => {
    expect(new Set(tools.map(t => t.name)).size).toBe(tools.length);
    expect(byKey.size).toBe(tools.length);
    expect(JSON.stringify(tools)).not.toContain('"$ref"');
    for (const t of tools) {
      expect(t.name).toMatch(/^(?!1panel_)[a-z0-9_]{1,40}$/);
      expect(t.description).toMatch(/^[^.]{1,60}\. \[[a-z0-9_]+\]$/);
      expect(t.description).toMatch(/\p{Script=Han}/u);
      expect(t.description.endsWith(`[${t.module}]`)).toBe(true);
      expect(t.searchHint).toMatch(/^[a-z0-9]+(?: [a-z0-9]+)*$/);
      expect(t.requiresPanel).toBe(true);
      const schema = t.inputSchema as InputSchema;
      expect(schema.type).toBe('object');
      expect(schema.required).toBeInstanceOf(Array);
      for (const key of ['oneOf', 'anyOf', 'allOf']) expect(schema).not.toHaveProperty(key);
      expect(schema.properties.panel_id?.type).toBe('string');
      for (const field of ['approval_id', 'idempotency_key']) {
        expect(Object.hasOwn(schema.properties, field)).toBe(t.isWrite);
        expect(schema.required).not.toContain(field);
      }
      checkSchema(schema);
    }
    expect(tool('POST /containers/operate').searchHint.split(' ')).toEqual(
      expect.arrayContaining(['docker', 'container', 'restart', 'lifecycle']));
    expect(tool('POST /websites/del').searchHint).toContain('remove destroy');
    expect(tool('POST /containers/search').searchHint).toContain('list get query');
  });

  it('归一化全部 33 条 Gin 路径，补全未声明的路径参数', () => {
    const gin = Object.keys(spec.paths).filter(p => p.includes('/:'));
    expect(gin).toHaveLength(33);
    for (const path of gin) {
      for (const verb of Object.keys(spec.paths[path]!)) {
        const t = tool(`${verb.toUpperCase()} ${normalizePath(path)}`);
        const names = [...path.matchAll(/:(\w+)/g)].map(m => m[1]);
        expect(t.httpSpec!.path).not.toContain(':');
        expect(t.httpSpec!.pathParams).toEqual(expect.arrayContaining(names));
        expect(t.inputSchema.required).toEqual(expect.arrayContaining(names));
      }
    }
    const sample: Swagger = { swagger: '2.0', paths: { '/test/:id/{name}': { get: {} } } };
    expect(generateCatalog(sample, config).tools[0]).toMatchObject({
      httpSpec: { path: '/test/{id}/{name}', pathParams: ['id', 'name'] },
      inputSchema: { required: ['id', 'name'], properties: { id: { type: 'string' } } },
    });
  });

  it('展开 allOf、嵌套数组和循环引用，清洗键名与枚举', () => {
    const ref = { $ref: '#/definitions/Node' };
    const sample: Swagger = { swagger: '2.0', paths: {}, definitions: {
      Node: { type: 'object', properties: { children: { type: 'array', items: ref } }, required: ['children'] },
    } };
    const invalid = 'bad/key'.repeat(12);
    const schema = expandSchema({ allOf: [ref, {
      type: 'object', properties: { [invalid]: { type: 'string', enum: ['a/b', 'ok', null], 'x-nullable': true } },
      required: [invalid],
    }] }, sample);
    expect(schema.required).toEqual(['children', propertyKey(invalid)]);
    expect(schema.properties!.children!.items).toEqual({ type: 'object', description: expect.stringContaining('递归') });
    expect(schema.properties![propertyKey(invalid)]).toEqual({ type: 'string', enum: ['ok'] });
    expect(propertyKey(invalid)).toMatch(/^[a-zA-Z0-9_.-]{1,64}$/);
    expect(() => expandSchema({ $ref: '#/definitions/Missing' }, sample)).toThrow(/Missing/);
  });

  it('缩写、冲突处理与路径枚举顺序无关', () => {
    const paths = { '/sample/a-b': { post: {} }, '/sample/a_b': { post: {} }, ['/' + 'long/'.repeat(20)]: { get: {} } };
    const make = (paths: Swagger['paths']) => generateCatalog({ swagger: '2.0', paths }, config).tools.map(t => t.name);
    const names = make(paths);
    expect(new Set(names).size).toBe(3);
    for (const name of names) expect(name).toMatch(/^[a-z0-9_]{1,40}$/);
    expect(make(Object.fromEntries(Object.entries(paths).reverse()))).toEqual(names);
  });

  it('处理 multipart、二进制、嵌套模型、数组请求体和同名参数', () => {
    const upload = tool('POST /files/upload');
    expect(upload.httpSpec?.bodyMode).toBe('multipart');
    expect(upload.inputSchema.required).toEqual(['path', 'file_base64', 'filename']);
    expect(upload.inputSchema.properties).toMatchObject({ overwrite: { type: 'boolean' } });
    expect(upload.inputSchema.properties).not.toHaveProperty('file');
    const chunk = tool('POST /files/chunkupload');
    expect(chunk.httpSpec).toMatchObject({ bodyMode: 'multipart', uploadField: 'chunk' });
    expect(chunk.inputSchema.required).toEqual(['path', 'filename', 'chunkIndex', 'chunkCount', 'file_base64']);
    expect(chunk.inputSchema.properties).toMatchObject({ chunkIndex: { type: 'integer' }, chunkCount: { type: 'integer' } });
    expect(tool('GET /files/download')).toMatchObject({
      httpSpec: { queryParams: ['path'], bodyMode: 'none', responseMode: 'binary' }, inputSchema: { required: ['path'] },
    });
    expect(tool('GET /files/share/download').httpSpec?.responseMode).toBe('binary');
    expect(tool('POST /containers/files/upload').inputSchema.required).toContain('containerID');
    expect(tool('POST /toolbox/clean').inputSchema.properties).toMatchObject({ request: { type: 'array', items: { type: 'object' } } });
    expect(tool('POST /files/read/{type}').inputSchema.required).toEqual(['page', 'pageSize', 'type']);
  });

  it('区分 POST 查询、实际写入、删除前检查和有副作用的 GET', () => {
    expect(tools.filter(t => !t.isWrite && t.httpSpec?.method === 'POST').length).toBeGreaterThan(200);
    for (const key of ['POST /containers/search', 'POST /websites/search', 'POST /hosts/search',
      'POST /databases/del/check', 'GET /apps/installed/delete/check/{appInstallId}', 'POST /hosts/test/byid',
      'POST /cronjobs/export', 'POST /files/tree', 'POST /databases/redis/status', 'POST /containers/list']) {
      expect(tool(key)).toMatchObject({ permission: 'readonly', riskLevel: 'low', isWrite: false });
    }
    for (const key of ['POST /websites/del', 'POST /databases/del', 'POST /containers/operate', 'POST /hosts/ssh/update',
      'POST /websites/auths/update', 'POST /hosts/network/routes', 'POST /hosts/disks/mount',
      'POST /core/auth/api/keys/create', 'POST /core/script/update', 'POST /hosts/firewall/operate']) {
      expect(tool(key)).toMatchObject({ permission: 'admin', isWrite: true });
      expect(['high', 'critical']).toContain(tool(key).riskLevel);
    }
    expect(tool('POST /websites/ca/renew')).toMatchObject({
      name: 'ca_websites_renew', permission: 'admin', riskLevel: 'high', isWrite: true,
    });
    for (const key of ['POST /dashboard/system/restart/{operation}', 'POST /backups/recover',
      'POST /databases/change/password', 'POST /core/settings/upgrade', 'POST /files/recycle/clear',
      'POST /core/auth/mfa/close', 'POST /hosts/disks/partition', 'POST /settings/snapshot/rollback']) {
      expect(tool(key)).toMatchObject({ permission: 'admin', riskLevel: 'critical', isWrite: true });
    }
    for (const key of ['POST /containers/docker/operate', 'POST /backups/backup',
      'POST /websites/proxy/clear', 'POST /apps/sync/local', 'POST /containers/image/load', 'POST /alert/status',
      'POST /files/upload', 'POST /backups/upload', 'POST /websites/operate', 'POST /containers/network']) {
      expect(tool(key)).toMatchObject({ permission: 'maintenance', riskLevel: 'medium', isWrite: true });
    }
  });
});

it('按方法对比增删、引用模型里的类型与必填变更，并定位影响的工具', () => {
  const before: Swagger = {
    swagger: '2.0', paths: {
      '/old': { get: {} }, '/same/:id': { post: { parameters: [
        { name: 'body', in: 'body', required: true, schema: { $ref: '#/definitions/Input' } },
        { name: 'q', in: 'query', type: 'string' },
      ] } },
    },
    definitions: { Input: { type: 'object', properties: { amount: { type: 'integer' } } } },
  };
  const after: Swagger = { swagger: '2.0',
    paths: { '/old': { post: {} }, '/same/{id}': before.paths['/same/:id']!, '/new': { get: {} } },
    definitions: { Input: { type: 'object', required: ['amount'], properties: { amount: { type: 'number' } } } },
  };
  const diff = diffSpecs(before, after, config);
  expect(diff.added).toEqual(['GET /new', 'POST /old']);
  expect(diff.removed).toEqual(['GET /old']);
  expect(diff.changed).toEqual([{ endpoint: 'POST /same/{id}', changes: [
    { parameter: 'body.body.amount', before: { type: 'integer', required: false }, after: { type: 'number', required: true } },
  ] }]);
  expect(diff.affectedTools).toHaveLength(4);
  expect(renderDiff(diff)).toContain('integer（可选） → number（必填）');
  expect(diffSpecs(before, before, config)).toEqual({ added: [], removed: [], changed: [], affectedTools: [] });
});

it('逐项核算覆盖率，区分登录会话、终端接管和其他 WebSocket', () => {
  const summary = calculateCoverage(catalog);
  expect(summary).toMatchObject({
    total: 850, generated: 841, moduleCount: 60, excluded_session_only: 3, permissions: { manual: 0 },
    delegated_to_specialized_tool: 3, unsupported_ws: 3, coveragePercent: 100, nonSessionPercent: 99.65,
  });
  expect(byKey.has('GET /core/script/run')).toBe(false);
  expect(summary.exceptions).toContainEqual(expect.objectContaining({ key: 'GET /core/script/run', status: 'unsupported_ws' }));
  for (const path of ['generate', 'update', 'keys/reveal']) {
    const key = 'POST /core/auth/api/' + path;
    expect(byKey.has(key)).toBe(false);
    expect(summary.exceptions).toContainEqual(expect.objectContaining({ key, status: 'excluded_session_only' }));
  }
  expect(new Set([...byKey.keys(), ...summary.exceptions.map(e => e.key)])).toEqual(new Set(operations(spec).map(o => o.key)));
  for (const k of ['total', 'generated', 'excluded_session_only', 'delegated_to_specialized_tool', 'unsupported_ws'] as const) {
    expect(Object.values(summary.modules).reduce((sum, m) => sum + m[k], 0)).toBe(summary[k]);
  }
  for (const distribution of [summary.permissions, summary.risks]) {
    expect(Object.values(distribution).reduce((a, b) => a + b, 0)).toBe(tools.length);
  }
  expect(renderCoverage(summary)).toContain('本覆盖率基于 1Panel v2.6.1 上游源码快照，尚未经真实 1Panel 实例逐接口实测');
  expect(renderCoverage(summary)).toBe(readFileSync('docs/api-coverage.md', 'utf8'));
  expect(summary).toEqual(JSON.parse(readFileSync('src/generated/coverage-summary.json', 'utf8')));
});
