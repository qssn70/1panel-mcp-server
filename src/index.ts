#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig } from './config/loader.js';
import { logger } from './utils/logger.js';

// Phase 1 入口只校验配置，不启动 MCP 传输或连接面板。
async function main() {
  let path: string;
  try {
    const { values } = parseArgs({ options: { config: { type: 'string', default: 'config.yaml' } } });
    path = values.config;
  } catch {
    throw new Error('用法：1panel-mcp-server --config <配置文件>');
  }
  const config = await loadConfig(path);
  logger.info('配置校验通过，当前阶段尚未启动 MCP 服务', { panelCount: config.panels.length });
}

main().catch((error: unknown) => {
  logger.error(error instanceof Error ? error.message : '配置校验失败');
  process.exitCode = 1;
});
