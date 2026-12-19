import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import type { OnePanelMcpServer } from './mcp-server.js';

export async function startStdioTransport(app: OnePanelMcpServer, transport = new StdioServerTransport()) {
  const server = app.createServer();
  let closing: Promise<void> | undefined;
  function close() {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    return closing ??= Promise.resolve().then(() => server.close()).finally(() => app.panelManager.close());
  }
  function shutdown() {
    void close().catch(() => app.logger.warn('标准输入输出服务关闭失败'));
  }
  await server.connect(transport);
  server.onclose = shutdown;
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { server, close };
}
