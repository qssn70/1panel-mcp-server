import type { HttpMethod } from '../types/panel.js';
import type { ToolHttpSpec } from '../types/tool.js';

export interface Schema {
  $ref?: string;
  type?: string;
  format?: string;
  description?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  additionalProperties?: Schema | boolean;
  required?: string[];
  enum?: unknown[];
  allOf?: Schema[];
  [key: string]: unknown;
}

export interface Parameter extends Omit<Schema, 'required'> {
  name: string;
  in: 'path' | 'query' | 'body' | 'formData' | 'header';
  type?: string;
  required?: boolean;
  schema?: Schema;
  $ref?: string;
}

export interface Operation {
  tags?: string[];
  summary?: string;
  parameters?: Parameter[];
  consumes?: string[];
  produces?: string[];
  responses?: Record<string, { schema?: Schema }>;
}

const methods = ['get', 'post', 'put', 'patch', 'delete'] as const;
export interface Swagger {
  swagger: '2.0';
  basePath?: string;
  paths: Record<string, Partial<Record<typeof methods[number], Operation>> & { parameters?: Parameter[] }>;
  definitions?: Record<string, Schema>;
  parameters?: Record<string, Parameter>;
}

export interface Endpoint extends Operation {
  key: string;
  method: HttpMethod;
  path: string;
  tag: string;
  parameters: Parameter[];
}

export type Override = Partial<Pick<ToolHttpSpec, 'bodyMode' | 'responseMode' | 'uploadField'>> & { parameters?: Parameter[] };
export interface Overlay {
  exclude_session_only: Record<string, string>;
  specialized_ws_endpoints: Record<string, 'delegated_to_specialized_tool' | 'unsupported_ws'>;
  endpoint_overrides: Record<string, Override>;
}

export function normalizePath(path: string): string {
  return path.replace(/\/:([\w-]+)(?=\/|$)/g, '/{$1}');
}

function resolveParameter(spec: Swagger, param: Parameter): Parameter {
  const seen = new Set<string>();
  while (param.$ref) {
    const ref = param.$ref;
    const next = spec.parameters?.[ref.replace(/^#\/parameters\//, '')];
    if (!next || seen.has(ref)) throw new Error(`无效参数引用 ${ref}`);
    seen.add(ref);
    param = next;
  }
  return param;
}

export function operations(spec: Swagger): Endpoint[] {
  const result = new Map<string, Endpoint>();
  for (const [rawPath, item] of Object.entries(spec.paths)) {
    const path = normalizePath(rawPath);
    for (const verb of methods) {
      const operation = item[verb];
      if (!operation) continue;
      const method = verb.toUpperCase() as HttpMethod;
      const key = `${method} ${path}`;
      if (result.has(key)) throw new Error(`路径归一化后重复，${key}`);
      const params = [...(item.parameters ?? []), ...(operation.parameters ?? [])]
        .map(param => resolveParameter(spec, param));
      const parameters = [...new Map(params.map(p => [`${p.in}:${p.name}`, p])).values()];
      for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
        if (name && !parameters.some(p => p.in === 'path' && p.name === name)) {
          parameters.push({ name, in: 'path', required: true, type: 'string' });
        }
      }
      result.set(key, { ...operation, method, path, key, tag: operation.tags?.[0] ?? 'Other', parameters });
    }
  }
  return [...result.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}
