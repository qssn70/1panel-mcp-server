import { expect, it } from 'vitest';
import { buildAuthHeaders } from '../../src/panel/signer.js';

// 固定向量由 Python hashlib/hmac 按 core/app/auth/api_auth.go 的消息格式独立计算。
it('HMAC-SHA256 签名使用 Unix 秒及多密钥 ID', () => {
  expect(buildAuthHeaders({
    signature_version: 'hmac-sha256', api_key: 'fixture-only', key_id: '42',
  }, 1700000000)).toEqual({
    '1Panel-Token': '75cba5b07923f735355bb615756009777e5381b773eb414ccb33aa4ae320720a',
    '1Panel-Timestamp': '1700000000',
    '1Panel-Key-ID': '42',
    '1Panel-Signature-Version': 'hmac-sha256',
  });
});

it('MD5 消息没有冒号，默认不发送 Key ID', () => {
  expect(buildAuthHeaders({ signature_version: 'md5', api_key: 'fixture-only' }, 1700000000)).toEqual({
    '1Panel-Token': '62fdc7a24b7a21877ec99cedf2c38165',
    '1Panel-Timestamp': '1700000000',
    '1Panel-Signature-Version': 'md5',
  });
});
