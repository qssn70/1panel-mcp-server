#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig } from './config/loader.js';
import { createApplication, serverInfo, startHttpTransport, startStdioTransport } from './server/index.js';
import { logger } from './utils/logger.js';

const help = `用法：1panel-mcp-server [选项]
  --config <路径>          配置文件，默认读取 ONEPANEL_MCP_CONFIG 或 config.yaml
  --transport stdio|http  覆盖配置中的传输方式
  --host <地址>           覆盖 HTTP 监听地址（优先于 ONEPANEL_MCP_HOST）
  --port <端口>           覆盖 HTTP 监听端口（1–65535，优先于 ONEPANEL_MCP_PORT）
  --check-config          仅校验配置并将脱敏摘要写入标准错误
  --help, -h              显示帮助
  --version, -v           显示版本
`;

function parseCli() {
  try {
    return parseArgs({ options: {
      config: { type: 'string' }, transport: { type: 'string' },
      host: { type: 'string' }, port: { type: 'string' },
      'check-config': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    } }).values;
  } catch {
    throw new Error('命令行参数无效，请使用 --help 查看用法');
  }
}

async function main() {
  const { config: path, help: showHelp, version, 'check-config': check, ...overrides } = parseCli();
  if (showHelp) return process.stdout.write(help);
  if (version) return process.stdout.write(serverInfo.version + '\n');

  const config = await loadConfig(path ?? process.env.ONEPANEL_MCP_CONFIG ?? 'config.yaml',
    process.env, undefined, overrides);
  const { transport, host, port } = config.server;
  const summary = { transport, ...(transport === 'http' && { host, port }),
    panelCount: config.panels.length, maxPermission: config.tools.max_permission };
  if (check) return logger.info('配置校验通过', summary);

  const app = createApplication(config);
  try {
    const service = await (transport === 'http' ? startHttpTransport(app) : startStdioTransport(app));
    const shutdown = () => {
      void service.close().catch(() => {
        app.logger.error('服务关闭失败');
        process.exitCode = 1;
      });
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    app.logger.info('MCP 服务已启动', { ...summary, toolCount: app.dispatcher.tools.length });
  } catch (error) {
    await app.close();
    throw error;
  }
}

main().catch((error: unknown) => {
  logger.error(error instanceof Error ? error.message : '服务启动失败');
  process.exitCode = 1;
});
