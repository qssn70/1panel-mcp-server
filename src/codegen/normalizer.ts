import { createHash } from 'node:crypto';
import type { ToolHttpSpec } from '../types/tool.js';
import type { Endpoint, Override, Schema, Swagger } from './swagger.js';

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

export function propertyKey(key: string): string {
  const safe = key.replace(/[^a-zA-Z0-9_.-]/g, '_');
  if (safe === key && safe && safe.length <= 64 && key !== '__proto__') return safe;
  return `${safe.slice(0, 55)}_${digest(key)}`;
}

export function toolName(op: Endpoint, module: string, used: Set<string>): string {
  const parts = module.split('_');
  const segments = op.path.slice(1).split('/').filter(segment => {
    const word = segment.replace(/s$/, '');
    return !(parts.includes(segment) || parts.includes(word)
      || (word === 'container' && parts.includes('docker'))
      || (word === 'database' && ['mysql', 'mongodb', 'postgresql', 'redis', 'db_common'].includes(module))
      || (segment === 'pg' && module === 'postgresql')
      || (segment === 'hosts' && ['ssh', 'firewall', 'monitor', 'network', 'terminal', 'disk'].includes(module)));
  });
  const action = op.summary?.split(' ')[0]?.toLowerCase();
  const last = segments.at(-1);
  if (op.method === 'GET') {
    if (!last || (!segments.some(s => s.startsWith('{')) && !/^(get|list|load|status|logs?|stats|options|info|check|search|download|run)$/.test(last))) {
      segments.push(action === 'list' ? 'list' : 'get');
    }
  } else if (op.method === 'POST') {
    if (action === 'create' && last !== 'create') segments.push('create');
    else if (!last || last === 'https' || (action === 'update' && (last === 'download' || last.startsWith('{')))) {
      segments.push(action ?? 'post');
    }
  } else segments.push(op.method.toLowerCase());
  const raw = [module, ...segments].join('_').replaceAll('{', 'by_').replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^1panel_/, 'panel_');
  const short: Record<string, string> = {
    configuration: 'cfg', settings: 'cfg', downloader: 'dl', installed: 'inst', accounts: 'acct',
    diagnostics: 'diag', environment: 'env', templates: 'tpl', supervisor: 'sup', process: 'proc',
    container: 'ctr', website: 'site', databases: 'db', channel: 'ch', operation: 'op',
  };
  let name = raw;
  if (name.length > 40) name = raw.replaceAll('_by_', '_').split('_').map(word => short[word] ?? word).join('_');
  if (name.length > 40) name = `${name.slice(0, 19)}_${name.slice(-11)}_${digest(op.key)}`;
  for (let i = 0; used.has(name); i++) name = `${raw.slice(0, 31)}_${digest(op.key + i)}`;
  used.add(name);
  return name;
}

type Describe = (key: string) => string;
const constraints = ['format', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern',
  'minItems', 'maxItems', 'uniqueItems', 'multipleOf', 'default'] as const;

// 只输出 Hermes 可消费的 JSON Schema 子集。每个分支独立记录引用栈，允许兄弟字段复用定义。
export function expandSchema(schema: Schema, spec: Swagger, describe?: Describe, stack: string[] = []): Schema {
  const result: Schema = {};
  const expand = (sub: Schema) => expandSchema(sub, spec, describe, stack);
  function merge(part: Schema) {
    const { properties, required, ...rest } = part;
    Object.assign(result, rest);
    if (properties) result.properties = { ...result.properties, ...properties };
    if (required) result.required = [...new Set([...(result.required ?? []), ...required])];
  }
  if (schema.$ref) {
    const ref = schema.$ref;
    if (stack.includes(ref)) return { type: 'object', description: '递归引用对象，省略更深层级' };
    const key = ref.replace(/^#\/definitions\//, '').replaceAll('~1', '/').replaceAll('~0', '~');
    const target = spec.definitions?.[key];
    if (!target || !ref.startsWith('#/definitions/')) throw new Error(`无法解析引用 ${ref}`);
    merge(expandSchema(target, spec, describe, [...stack, ref]));
  }
  for (const sub of schema.allOf ?? []) merge(expand(sub));
  if (schema.type && schema.type !== 'null') result.type = schema.type === 'file' ? 'string' : schema.type;
  for (const k of constraints) if (schema[k] != null) Object.assign(result, { [k]: schema[k] });
  if (schema.enum) {
    const values = [...new Set(schema.enum.filter(v => v != null && !String(v).includes('/')))];
    if (values.length) result.enum = values;
    else delete result.enum;
  }
  if (schema.properties) {
    const properties = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => {
      const field = expand(value);
      if (describe) field.description ??= describe(name);
      return [propertyKey(name), field];
    }));
    merge({ properties });
  }
  if (schema.required) merge({ required: schema.required.map(propertyKey) });
  if (schema.items) result.items = expand(schema.items);
  if (schema.additionalProperties !== undefined) {
    result.additionalProperties = typeof schema.additionalProperties === 'boolean'
      ? schema.additionalProperties : expand(schema.additionalProperties);
  }
  // 上游有意留空的 {} 表示任意 JSON 值（如 Nginx 配置参数），不能收窄为字符串。
  if (result.items) result.type ??= 'array';
  if (result.properties || result.additionalProperties !== undefined) result.type ??= 'object';
  return result;
}

export interface InputSchema extends Schema {
  type: 'object';
  properties: Record<string, Schema>;
  required: string[];
}

export function normalizeInput(spec: Swagger, op: Endpoint, override: Override, describe: Describe) {
  const parameters = override.parameters ?? op.parameters;
  const properties: Record<string, Schema> = {};
  const required = new Set<string>();
  const pathParams: string[] = [];
  const queryParams: string[] = [];
  const multipart = parameters.some(p => p.in === 'formData') || op.consumes?.includes('multipart/form-data');
  const binary = op.produces?.some(t => t.includes('octet-stream') || t.startsWith('image/'))
    || op.responses?.['200']?.schema?.type === 'file';
  const httpSpec: ToolHttpSpec = {
    method: op.method, path: op.path, pathParams, queryParams,
    ...(override.uploadField && { uploadField: override.uploadField }),
    bodyMode: override.bodyMode ?? (multipart ? 'multipart' : parameters.some(p => p.in === 'body') ? 'json' : 'none'),
    responseMode: override.responseMode ?? (binary ? 'binary' : 'json'),
  };
  function add(name: string, schema: Schema, mandatory = false) {
    const key = propertyKey(name);
    properties[key] = { ...schema, description: schema.description ?? describe(name) };
    if (mandatory) required.add(key);
    return key;
  }
  for (const p of parameters) {
    if (p.in !== 'body') continue;
    const body = expandSchema(p.schema ?? {}, spec, describe);
    if (body.properties) {
      Object.assign(properties, body.properties);
      if (p.required) for (const name of body.required ?? []) required.add(name);
    } else httpSpec.bodyField = add(p.name, body, p.required);
  }
  for (const { required: mandatory, ...p } of parameters) {
    if (p.in === 'body') continue;
    if (p.in === 'header') {
      // 认证签名头由适配器独占，登录入口码由调用方提供。
      if (p.name === 'EntranceCode') add(p.name, { type: 'string', description: '安全入口的 Base64 编码' }, mandatory);
      continue;
    }
    if (p.in === 'path' && Object.hasOwn(properties, propertyKey(p.name))) {
      (httpSpec.sharedBodyParams ??= []).push(propertyKey(p.name));
    }
    if (p.in === 'formData' && p.type === 'file' && p.name === 'file') {
      add('file_base64', { type: 'string' }, mandatory);
      add('filename', { type: 'string' }, mandatory);
      continue;
    }
    const key = add(p.name, expandSchema(p, spec, describe), p.in === 'path' || mandatory);
    if (p.in === 'path') {
      pathParams.push(key);
      httpSpec.path = httpSpec.path.replaceAll(`{${p.name}}`, `{${key}}`);
    }
    if (p.in === 'query') queryParams.push(key);
  }
  // 容器接口使用 remove，兼容其他复合接口常用的 delete 拼写。
  if (op.key === 'POST /containers/operate' && properties.operation?.enum?.includes('remove')
      && !properties.operation.enum.includes('delete')) {
    properties.operation.enum.push('delete');
  }
  const inputSchema: InputSchema = { type: 'object', properties, required: [...required] };
  return { inputSchema, httpSpec };
}

export function addPanelFields({ properties }: InputSchema, isWrite: boolean) {
  properties.panel_id = { type: 'string', description: '目标 1Panel 面板 ID；多面板写操作必填，单面板或只读可省略使用默认面板' };
  if (isWrite) {
    properties.approval_id = { type: 'string', description: '高风险操作二次确认令牌' };
    properties.idempotency_key = { type: 'string', description: '防重复执行幂等键' };
  }
}
