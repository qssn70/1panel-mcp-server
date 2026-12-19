import type { PanelConfig } from '../types/config.js';
import { PanelApiError, type PanelApiAdapter, type PanelInfo } from '../types/panel.js';
import type { CircuitOptions } from './circuit-breaker.js';
import { V1Adapter } from './v1-adapter.js';
import { V2Adapter } from './v2-adapter.js';

export interface PanelFilter {
  panelIds?: readonly string[];
  tags?: readonly string[];
}

export class MultiPanelManager {
  readonly #panels = new Map<string, PanelApiAdapter>();
  readonly #tags = new Map<string, readonly string[]>();
  readonly #defaultId: string | undefined;

  constructor(panels: readonly PanelConfig[], circuit?: CircuitOptions) {
    if (!panels.length) throw new PanelApiError('至少配置一个面板', 'NO_PANEL');
    if (panels.filter(p => p.default).length > 1) throw new PanelApiError('只能指定一个默认面板', 'DUPLICATE_DEFAULT');
    this.#defaultId = panels.length === 1 ? panels[0]?.id : panels.find(p => p.default)?.id;
    for (const config of panels) {
      if (this.#panels.has(config.id)) throw new PanelApiError('面板 ID 重复', 'DUPLICATE_PANEL');
      this.#tags.set(config.id, [...config.tags]);
      this.#panels.set(config.id, config.api_version === 'v2'
        ? new V2Adapter(config, circuit) : new V1Adapter(config));
    }
  }

  listPanels(): PanelInfo[] {
    return Array.from(this.#panels.values(), panel => panel.getInfo());
  }

  resolvePanel(panelId: string | undefined, { isWrite }: { isWrite: boolean }): PanelApiAdapter {
    if (panelId == null && isWrite && this.#panels.size > 1) {
      throw new PanelApiError('多面板写操作必须显式指定 panel_id', 'PANEL_REQUIRED');
    }
    const id = panelId ?? this.#defaultId;
    if (id === undefined) throw new PanelApiError('未设置默认面板，请指定 panel_id', 'PANEL_REQUIRED');
    const panel = this.#panels.get(id);
    if (!panel) throw new PanelApiError('未找到指定面板，请检查 panel_id', 'PANEL_NOT_FOUND');
    return panel;
  }

  /** 两类条件取交集，标签任一匹配即可。显式空数组不扩大为全部面板。 */
  getPanelsByFilter({ panelIds, tags }: PanelFilter = {}): PanelApiAdapter[] {
    const ids = panelIds && new Set(panelIds);
    const selectedTags = tags && new Set(tags);
    // 路由使用原始 ID 与标签，展示用的脱敏字符串不可作为匹配依据。
    const matches: PanelApiAdapter[] = [];
    for (const [id, panel] of this.#panels) {
      if (ids && !ids.has(id)) continue;
      if (selectedTags && !this.#tags.get(id)?.some(tag => selectedTags.has(tag))) continue;
      matches.push(panel);
    }
    return matches;
  }

  async healthCheck(panelId: string): Promise<PanelInfo> {
    const panel = this.resolvePanel(panelId, { isWrite: false });
    try { return await panel.healthCheck(); }
    catch { return { ...panel.getInfo(), health: 'unhealthy', lastError: '面板健康检查失败' }; }
  }

  healthCheckAll(): Promise<PanelInfo[]> {
    return Promise.all(Array.from(this.#panels.keys(), id => this.healthCheck(id)));
  }

  async close() {
    await Promise.all([...this.#panels.values()].map(panel => panel.close()));
  }
}
