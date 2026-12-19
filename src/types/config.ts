import { isIPv4 } from 'node:net';
import { z } from 'zod';
import { defaults as d } from '../config/defaults.js';
import { permissions } from './security.js';

const text = z.string().trim().min(1);
const secret = z.string().refine(s => s.trim().length > 0 && !/[\r\n]/.test(s), '密钥不能为空或包含换行');
const strings = z.array(text);
const permission = z.enum(permissions);
// 环境变量总是字符串，只有显式声明为整数或布尔的字段会转换。
const positive = (fallback: number, max = 2_147_483_647) =>
  z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
    .pipe(z.int().positive().max(max)).default(fallback);
const flag = (fallback: boolean) =>
  z.union([z.boolean(), z.enum(['true', 'false']).transform(s => s === 'true')]).default(fallback);

export function isLoopback(host: string): boolean {
  return ['localhost', '::1', '[::1]'].includes(host.toLowerCase()) ||
    (isIPv4(host) && host.startsWith('127.'));
}

const serverSchema = z.strictObject({
  transport: z.enum(['stdio', 'http']).default(d.server.transport),
  host: text.default(d.server.host),
  port: positive(d.server.port, 65535),
  path: text.regex(/^\/(?!\/)[^?#\s]*$/).default(d.server.path),
  auth_token: secret.optional(),
  allow_remote_http: flag(d.server.allow_remote_http),
  stateless: flag(d.server.stateless),
  max_output_chars: positive(d.server.max_output_chars),
}).superRefine((server, ctx) => {
  if (server.transport === 'http' && !isLoopback(server.host) &&
      (!server.allow_remote_http || !server.auth_token)) {
    ctx.addIssue({ code: 'custom', message: '非回环 HTTP 监听必须开启 allow_remote_http 并设置 auth_token' });
  }
});

const p = d.panel;
export const panelConfigSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, '面板 ID 需以字母或数字开头，仅限字母、数字、下划线和连字符，最长 64 位'),
  name: text,
  url: text.refine(s => {
    if (!URL.canParse(s)) return false;
    const url = new URL(s);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
      !/[?#\\]/.test(s) && /^https?:\/\//i.test(s);
  }, '面板地址必须是无凭据、查询和片段的 HTTP(S) 地址'),
  api_key: secret,
  key_id: text.regex(/^[!-~]+$/).optional(),
  signature_version: z.enum(['hmac-sha256', 'md5']).default(p.signature_version),
  api_version: z.enum(['v2', 'v1']).default(p.api_version),
  default: flag(false), protected: flag(false), tags: strings.default([]),
  timeout_ms: positive(p.timeout_ms), max_concurrency: positive(p.max_concurrency),
  max_permission: permission.optional(),
  tls: z.strictObject({
    reject_unauthorized: flag(p.tls.reject_unauthorized), ca_cert_path: text.optional(),
  }).prefault({}),
  ssh_fallback: z.strictObject({
    enabled: flag(p.ssh_fallback.enabled),
    default_port: positive(p.ssh_fallback.default_port, 65535),
    connect_timeout_ms: positive(p.ssh_fallback.connect_timeout_ms),
  }).prefault({}),
});

const a = d.security.approval;
const t = d.terminal;
export const configSchema = z.strictObject({
  server: serverSchema.prefault({}),
  panels: z.array(panelConfigSchema).min(1, '至少配置一个面板').superRefine((panels, ctx) => {
    const seen = new Set<string>();
    let hasDefault = false;
    for (const [i, panel] of panels.entries()) {
      if (seen.has(panel.id)) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: '面板 ID 重复' });
      seen.add(panel.id);
      if (panel.default && hasDefault) ctx.addIssue({ code: 'custom', path: [i, 'default'], message: '只能指定一个默认面板' });
      hasDefault ||= panel.default;
    }
  }),
  tools: z.strictObject({
    max_permission: permission.default(d.tools.max_permission),
    enabled_modules: strings.optional(), disabled_modules: strings.optional(),
    allow_tools: strings.optional(), deny_tools: strings.optional(),
  }).prefault({}),
  security: z.strictObject({
    approval: z.strictObject({
      enabled: flag(a.enabled), ttl_seconds: positive(a.ttl_seconds),
      require_for_admin_writes: flag(a.require_for_admin_writes),
      require_for_protected_panels: flag(a.require_for_protected_panels),
      require_for_batch_writes: flag(a.require_for_batch_writes),
      dangerous_command_patterns: z.array(text.refine(pattern => {
        try { new RegExp(pattern); return true; } catch { return false; }
      }, '危险命令正则表达式无效')).default([...a.dangerous_command_patterns]),
    }).prefault({}),
    idempotency: z.strictObject({ ttl_seconds: positive(d.security.idempotency.ttl_seconds) }).prefault({}),
    audit: z.strictObject({
      enabled: flag(d.security.audit.enabled), file_path: text.default(d.security.audit.file_path),
      max_payload_chars: positive(d.security.audit.max_payload_chars),
    }).prefault({}),
  }).prefault({}),
  terminal: z.strictObject({
    default_cols: positive(t.default_cols), default_rows: positive(t.default_rows),
    default_exec_timeout_ms: positive(t.default_exec_timeout_ms),
    max_sessions_per_panel: positive(t.max_sessions_per_panel),
    session_idle_timeout_ms: positive(t.session_idle_timeout_ms),
    ring_buffer_bytes: positive(t.ring_buffer_bytes), revalidate_grace_ms: positive(t.revalidate_grace_ms),
    ssh_fallback_enabled: flag(t.ssh_fallback_enabled),
  }).prefault({}),
  batch: z.strictObject({
    default_max_concurrency: positive(d.batch.default_max_concurrency),
    default_continue_on_error: flag(d.batch.default_continue_on_error),
  }).prefault({}),
  logging: z.strictObject({ level: z.enum(['debug', 'info', 'warn', 'error']).default(d.logging.level) }).prefault({}),
});

export type AppConfig = z.output<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;
export type PanelConfig = z.output<typeof panelConfigSchema>;
export type ServerConfig = AppConfig['server'];
export type LogLevel = AppConfig['logging']['level'];
