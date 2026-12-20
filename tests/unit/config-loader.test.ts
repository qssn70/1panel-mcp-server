import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { loadConfig, parseConfig } from '../../src/config/loader.js';
import { Redactor } from '../../src/security/redactor.js';

const panel = '  - {id: a, name: 测试, url: "http://localhost", api_key: "${KEY}"}';
const yaml = 'panels:\n' + panel;
const env = { KEY: 'fixture-only' };

describe('配置加载', () => {
  it('从文件解析嵌套变量和默认值，注册所有密钥，变量内容不重新解释为 YAML', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'panel-config-'));
    try {
      const file = join(dir, 'config.yaml');
      const redactor = new Redactor();
      await writeFile(file, [
        'server:', '  auth_token: ${AUTH}', '  port: ${PORT:-9000}', yaml,
        '  - id: b', '    name: 前缀-${NAME:-测试}', '    url: https://example.test',
        '    api_key: ${SECOND}', '    signature_version: hmac-sha256', '    tags: ["${TAG:-prod}"]', '    tls: {reject_unauthorized: "${TLS:-false}"}',
      ].join('\n'));
      const config = await loadConfig(file, { ...env, AUTH: 'fake-auth', SECOND: 'a: b # test', TAG: '' }, redactor);
      expect(config.server).toMatchObject({ transport: 'stdio', port: 9000, max_output_chars: 1800 });
      expect(config.panels[0]).toMatchObject({
        signature_version: 'md5', api_version: 'v2', tls: { reject_unauthorized: true },
        max_concurrency: 4, ssh_fallback: { enabled: false, default_port: 22 },
      });
      expect(config.panels[1]).toMatchObject({
        name: '前缀-测试', signature_version: 'hmac-sha256', tags: ['prod'], tls: { reject_unauthorized: false }, api_key: 'a: b # test',
      });
      expect(config.security.approval.ttl_seconds).toBe(300);
      expect(config.tools.max_permission).toBe('readonly');
      expect(redactor.redactText('fake-auth fixture-only a: b # test')).toBe('[REDACTED] [REDACTED] [REDACTED]');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('默认按风险审批，旧版显式批量开关、管理员写入字段和自定义正则仍可加载', () => {
    expect(parseConfig(yaml, env).security.approval).toMatchObject({
      enabled: true, require_for_batch_writes: false, dangerous_command_patterns: [],
    });
    const config = parseConfig([yaml, 'security:', '  approval:', '    require_for_batch_writes: true',
      '    require_for_admin_writes: false', "    dangerous_command_patterns: ['\\bdd\\b']"].join('\n'), env);
    expect(config.security.approval).toMatchObject({
      require_for_batch_writes: true, require_for_admin_writes: false, dangerous_command_patterns: ['\\bdd\\b'],
    });
  });

  it('全局和面板均接受 manual，严格拒绝已移除的旧配置项', () => {
    const manual = parseConfig(yaml.replace('id: a', 'id: a, max_permission: manual') +
      '\ntools: {max_permission: manual}', env);
    expect(manual.tools.max_permission).toBe('manual');
    expect(manual.panels[0]?.max_permission).toBe('manual');
    expect(() => parseConfig(yaml.replace('id: a', 'id: a, protected: false'), env))
      .toThrow(/panels\.0.*未知配置项/);
    expect(() => parseConfig(yaml + '\nsecurity: {approval: {require_for_protected_panels: true}}', env))
      .toThrow(/security\.approval.*未知配置项/);
  });

  it('中文报错不包含已经解析的值或原始 YAML 片段', () => {
    const missing = () => parseConfig(yaml + '\nserver: {auth_token: "${MISSING}"}', env);
    expect(missing).toThrow('缺少环境变量 MISSING');
    expect(missing).not.toThrow(/fixture-only/);
    expect(() => parseConfig(yaml + '\nserver: {port: "${KEY}"}', env)).not.toThrow(/fixture-only/);
    expect(() => parseConfig('panels: [fixture-only')).toThrow(/^YAML 配置解析失败，请检查语法、重复键和别名$/);
  });

  it('拒绝重复、缺少或非法的面板，以及 URL 内嵌凭据', () => {
    expect(() => parseConfig(yaml + '\n' + panel, env)).toThrow('面板 ID 重复');
    expect(() => parseConfig('panels: []')).toThrow('至少配置一个面板');
    expect(() => parseConfig(yaml.replace('id: a', 'id: a/b'), env)).toThrow('面板 ID');
    expect(() => parseConfig(yaml.replace('localhost', 'a:b@localhost'), env)).toThrow('面板地址');
  });

  it('非回环 HTTP 需要显式放行并鉴权，错误的布尔值不会变成 true', () => {
    const load = (options: string) => parseConfig(yaml + '\nserver: {transport: http, host: 0.0.0.0, ' + options + '}', env);
    expect(() => load('allow_remote_http: true')).toThrow('auth_token');
    expect(() => load('auth_token: demo')).toThrow('allow_remote_http');
    expect(() => load('auth_token: demo, allow_remote_http: "false"')).toThrow('非回环');
    expect(load('auth_token: demo, allow_remote_http: true').server.transport).toBe('http');
  });
});
