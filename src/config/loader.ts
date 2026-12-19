import { readFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import { configSchema, type AppConfig } from '../types/config.js';
import { defaultRedactor } from '../security/redactor.js';

type Env = Readonly<Record<string, string | undefined>>;

type ServerOverrides = Partial<Record<'transport' | 'host' | 'port', string>>;

function interpolate(value: unknown, env: Env, depth = 0): unknown {
  if (depth > 100) throw new Error('配置层级过深或存在循环引用');
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g,
      (_, name: string, fallback?: string) => {
        const found = Object.hasOwn(env, name) ? env[name] : undefined;
        if (!found && fallback !== undefined) return fallback;
        if (found === undefined) throw new Error('缺少环境变量 ' + name + '，请设置该变量或提供默认值');
        return found;
      });
  }
  if (Array.isArray(value)) return value.map(v => interpolate(v, env, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, env, depth + 1)]));
  }
  return value;
}

export function parseConfig(yaml: string, env: Env = process.env, redactor = defaultRedactor,
  overrides: ServerOverrides = {}): AppConfig {
  let raw: unknown;
  try {
    const doc = parseDocument(yaml, { prettyErrors: false });
    if (doc.errors.length || doc.warnings.length) throw new Error();
    // 先合并 CLI 参数，再对最终监听地址、鉴权和端口执行同一次校验。
    for (const [key, value] of Object.entries(overrides)) {
      doc.setIn(['server', key], value);
    }
    raw = doc.toJS({ maxAliasCount: 100 });
  } catch {
    // YAML 原始错误包含源文件片段，禁止向调用方转发。
    throw new Error('YAML 配置解析失败，请检查语法、重复键和别名');
  }
  const result = configSchema.safeParse(interpolate(raw, env));
  if (!result.success) {
    const errors = result.error.issues.map(issue => {
      const path = issue.path.join('.') || '根节点';
      let reason = '缺少必填项或格式、取值不正确';
      if (issue.code === 'unrecognized_keys') reason = '含未知配置项';
      if (issue.code === 'custom' ||
          (issue.code === 'invalid_format' && issue.path.at(-1) === 'id') ||
          (issue.code === 'too_small' && path === 'panels')) {
        reason = issue.message;
      }
      return path + '：' + reason;
    });
    throw new Error('配置校验失败：' + errors.join('；'));
  }
  const config = result.data;
  redactor.registerSecrets([...config.panels.map(p => p.api_key), config.server.auth_token ?? '']);
  return config;
}

export async function loadConfig(path: string, env: Env = process.env, redactor = defaultRedactor,
  overrides: ServerOverrides = {}): Promise<AppConfig> {
  let yaml: string;
  try { yaml = await readFile(path, 'utf8'); }
  catch { throw new Error('无法读取配置文件，请检查文件路径和访问权限'); }
  // CLI 与独立健康探针共享环境覆盖，显式命令行参数优先。
  return parseConfig(yaml, env, redactor, {
    ...(env.ONEPANEL_MCP_HOST !== undefined && { host: env.ONEPANEL_MCP_HOST }),
    ...(env.ONEPANEL_MCP_PORT !== undefined && { port: env.ONEPANEL_MCP_PORT }),
    ...overrides,
  });
}
