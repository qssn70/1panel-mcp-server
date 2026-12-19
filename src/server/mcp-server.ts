import { Server } from '@modelcontextprotocol/server';
import { ToolDispatcher, type ServerDependencies } from './tool-dispatcher.js';

export const serverInfo = { name: '1panel-mcp-server', version: '0.1.0' };

export function createOnePanelMcpServer(deps: ServerDependencies) {
  const dispatcher = new ToolDispatcher(deps);
  // SDK Server 只能连接一个 transport。目录、审批、幂等与审计跨连接共享。
  function createServer() {
    const server = new Server(serverInfo, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: dispatcher.tools }));
    server.setRequestHandler('tools/call', async ({ params }, ctx) => {
      const result = await dispatcher.dispatch(params.name, params.arguments, ctx.mcpReq.signal);
      return { content: [{ type: 'text', text: result.text }], isError: result.isError };
    });
    return server;
  }
  const { config, panelManager, redactor, logger } = deps;
  let closing: Promise<void> | undefined;
  async function shutdown() {
    try { await deps.extraTools?.close?.(); }
    finally { await panelManager.close(); }
  }
  return { createServer, dispatcher, config, panelManager, redactor, logger, close: () => closing ??= shutdown() };
}

export type OnePanelMcpServer = ReturnType<typeof createOnePanelMcpServer>;
export type { ServerDependencies };
