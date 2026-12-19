// 由 pnpm run spec:generate 生成。
import type { ToolDefinition } from '../types/tool.js';
import catalog from './tools-catalog.json' with { type: 'json' };

export const toolsCatalog: ToolDefinition[] = catalog as ToolDefinition[];
export default toolsCatalog;
