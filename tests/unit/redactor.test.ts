import { describe, expect, it, vi } from 'vitest';
import { Redactor } from '../../src/security/redactor.js';
import { Logger } from '../../src/utils/logger.js';

describe('敏感信息脱敏', () => {
  it('规范化字段，保留重复引用的结构并切断环', () => {
    const redactor = new Redactor();
    const keys = [
      'password', 'dbPassWd', 'sshPrivateKey', 'private_key', 'pass_phrase', 'passPhrase',
      'ApiKey', 'api_key', 'secretId', 'aToken', 'AUTHORIZATION', 'Access_Key', 'accessKey',
      '1Panel-Token', 'Set-Cookie', 'credential', 'eabHmacKey', 'hmac_key', 'clientKey', 'mfaSession',
    ];
    const fields = Object.fromEntries(keys.map(key => [key, { raw: 'hidden' }]));
    const obj: Record<string, unknown> = { rows: [fields, fields], ok: true };
    obj.self = obj;
    const result = redactor.redact(obj);
    expect(result.redactedCount).toBe(keys.length * 2);
    expect(result.value).toMatchObject({ self: '[Circular]', ok: true });
    expect(JSON.stringify(result.value)).not.toContain('hidden');
    expect(fields.password).toEqual({ raw: 'hidden' });
  });

  it('移除不同格式的私钥、Bearer 和动态注册的字面量密钥', () => {
    const redactor = new Redactor(['demo.*']);
    redactor.registerSecrets(['demo.*$&', '']);
    for (const kind of ['', 'RSA ', 'OPENSSH ', 'ENCRYPTED ']) {
      const label = kind + 'PRIVATE KEY';
      expect(redactor.redactText('x-----BEGIN ' + label + '-----\nfixture\n-----END ' + label + '-----y')).toBe('x[REDACTED]y');
    }
    expect(redactor.redactText('demo.*$& demo.* bearer xyz.abc-123')).toBe('[REDACTED] [REDACTED] [REDACTED]');
  });

  it('日志过滤级别，脱敏后只写一行 stderr', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const logger = new Logger('warn', new Redactor(['example-private']));
    logger.info('ignored');
    logger.warn('example-private\nBearer hidden', { cookie: 'hidden', error: new Error('example-private'), toJSON: () => 'hidden' });
    expect(out).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledOnce();
    const line = String(err.mock.calls[0]?.[0]);
    expect(line.trim()).not.toMatch(/hidden|example-private|\n/);
    expect(JSON.parse(line)).toMatchObject({ level: 'warn', context: { cookie: '[REDACTED]' } });
  });
});

it('文本文件和错误中的敏感赋值统一脱敏，保留普通统计项', () => {
  const redactor = new Redactor();
  const content = [
    'DB_PASSWORD=hidden1 hidden-tail', 'api_key = "hidden2 with spaces"', "secret: 'hidden3 value'",
    'token=hidden4', 'credential: hidden5', 'clientKey=hidden6', 'mfaSession: hidden7',
    'eabHmacKey=hidden8', 'Key_reads=23', 'keyspace_hits: 42',
  ].join('\n');
  const stats = { Key_reads: 23, keyspace_hits: 42 };
  const result = redactor.redact({ content, stats, error: new Error('error: password=hidden9') });
  expect(result.redactedCount).toBe(9);
  expect(redactor.redactText('{"message":"token=hidden"}')).not.toContain('hidden');
  expect(JSON.stringify(result.value)).not.toContain('hidden');
  expect(result.value).toMatchObject({ stats, content: expect.stringContaining('Key_reads=23\nkeyspace_hits: 42') });
});
