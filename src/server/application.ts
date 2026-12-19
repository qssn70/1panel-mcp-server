import { toolsCatalog } from '../generated/tools-catalog.js';
import { MultiPanelManager } from '../panel/manager.js';
import { Redactor } from '../security/redactor.js';
import { createTerminalToolkit } from '../terminal/index.js';
import type { AppConfig } from '../types/config.js';
import { Logger } from '../utils/logger.js';
import { createOnePanelMcpServer } from './mcp-server.js';

/** 两种传输共用同一套目录、安全策略和终端会话。 */
export function createApplication(config: AppConfig) {
  const redactor = new Redactor();
  const logger = new Logger(config.logging.level, redactor);
  const panelManager = new MultiPanelManager(config.panels);
  const shared = { config, panelManager, redactor, logger };
  const terminal = createTerminalToolkit(shared);
  return createOnePanelMcpServer({
    ...shared, generatedTools: toolsCatalog, extraTools: terminal,
    terminalExec: ({ panelId, target, command, timeoutMs, signal }) =>
      terminal.sessionManager.execCommand(panelId, target, command, { timeoutMs, signal }),
  });
}
