import type { PanelConfig } from '../types/config.js';
import {
  PanelApiError, type PanelApiAdapter, type PanelApiResponse, type PanelDownload, type PanelInfo,
} from '../types/panel.js';
import { publicInfo } from './info.js';

const message = '1Panel v1 适配器尚未实现，当前版本仅完整支持 1Panel v2';
const unsupported = () => new PanelApiError(message, 'UNSUPPORTED_VERSION');

export class V1Adapter implements PanelApiAdapter {
  readonly #info: PanelInfo;

  constructor(config: PanelConfig) {
    this.#info = { ...publicInfo(config), health: 'unsupported', lastError: message };
  }
  getInfo() { return structuredClone(this.#info); }
  async healthCheck() { return this.getInfo(); }
  async request<T>(): Promise<PanelApiResponse<T>> { throw unsupported(); }
  async uploadFile<T>(): Promise<PanelApiResponse<T>> { throw unsupported(); }
  async downloadFile(): Promise<PanelDownload> { throw unsupported(); }
  buildAuthHeaders(): never { throw unsupported(); }
  buildWsUrl(): never { throw unsupported(); }
  async close() {}
}
