import { createHash, createHmac } from 'node:crypto';
import type { PanelConfig } from '../types/config.js';

export function buildAuthHeaders(
  config: Pick<PanelConfig, 'api_key' | 'key_id' | 'signature_version'>,
  timestamp = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const token = config.signature_version === 'md5'
    ? createHash('md5').update('1panel' + config.api_key + timestamp).digest('hex')
    : createHmac('sha256', config.api_key).update('1panel:' + timestamp).digest('hex');
  return {
    '1Panel-Token': token,
    '1Panel-Timestamp': String(timestamp),
    '1Panel-Signature-Version': config.signature_version,
    ...(config.key_id ? { '1Panel-Key-ID': config.key_id } : {}),
  };
}
