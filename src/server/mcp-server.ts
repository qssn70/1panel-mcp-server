import { Server } from '@modelcontextprotocol/server';
import { ToolDispatcher, type ServerDependencies } from './tool-dispatcher.js';

export function createOnePanelMcpServer(deps: ServerDependencies) {
  const dispatcher = new ToolDispatcher(deps);
  // SDK Server 只能连接一个 transport。目录、审批、幂等与审计跨连接共享。
  function createServer() {
    const server = new Server({ name: '1panel-mcp-server', version: '0.1.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: dispatcher.tools }));
    server.setRequestHandler('tools/call', async ({ params }, ctx) => {
      const result = await dispatcher.dispatch(params.name, params.arguments, ctx.mcpReq.signal);
      return { content: [{ type: 'text', text: result.text }], isError: result.isError };
    });
    return server;
  }
  const { config, panelManager, redactor, logger } = deps;
  return { createServer, dispatcher, config, panelManager, redactor, logger };
}

export type OnePanelMcpServer = ReturnType<typeof createOnePanelMcpServer>;
export type { ServerDependencies };
