import type { PanelConfig } from '../types/config.js';
import type { PanelInfo } from '../types/panel.js';
import { defaultRedactor, Redactor } from '../security/redactor.js';

/** 显式白名单，避免新增的面板配置字段被意外暴露。 */
export function publicInfo(config: PanelConfig): PanelInfo {
  const { id, name, url, api_version, tags, max_permission, max_concurrency } = config;
  const local = new Redactor([config.api_key]);
  const clean = (value: string) => defaultRedactor.redactText(local.redactText(value));
  return {
    id: clean(id), name: clean(name), url: clean(url), api_version, default: config.default, protected: config.protected,
    tags: tags.map(clean), max_permission, max_concurrency,
    health: 'unknown', active: 0, queued: 0, circuit: 'closed', lastError: null, lastCheckedAt: null,
  };
}
