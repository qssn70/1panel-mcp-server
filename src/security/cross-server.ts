import type { PanelConfig } from '../types/config.js';

export function resolveSingle(panels: readonly PanelConfig[], id: unknown, isWrite: boolean): PanelConfig {
  if (id === undefined && panels.length > 1 && isWrite) {
    const choices = panels.map(p => p.id + '（' + p.name + '）').join('、');
    throw new Error('多面板写操作必须显式指定 panel_id，可选 ' + choices);
  }
  const panel = id === undefined
    ? (panels.length === 1 ? panels[0] : panels.find(p => p.default))
    : panels.find(p => p.id === id);
  if (!panel) throw new Error('未找到目标面板，请指定有效的 panel_id');
  return panel;
}

export function resolveBatch(panels: readonly PanelConfig[], ids?: readonly string[], tags?: readonly string[]) {
  const selected = ids && new Set(ids);
  const filter = tags && new Set(tags);
  if (selected && [...selected].some(id => !panels.some(p => p.id === id))) {
    throw new Error('panel_ids 含不存在的面板 ID，已拒绝整批操作');
  }
  const targets = panels.filter(p => (!selected || selected.has(p.id)) &&
    (!filter || p.tags.some(tag => filter.has(tag))));
  if (!targets.length) throw new Error('目标集合为空，请检查 panel_ids 和 tags');
  return targets;
}

export function protectedRisk(panels: readonly PanelConfig[], isWrite: boolean, required: boolean) {
  return required && isWrite && panels.some(p => p.protected) ? '写入受保护面板' : undefined;
}
