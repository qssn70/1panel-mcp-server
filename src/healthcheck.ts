import { isIPv6 } from 'node:net';
import { loadConfig } from './config/loader.js';

function probeHost(host: string) {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '[::1]';
  return isIPv6(host) ? '[' + host + ']' : host;
}

// 与主进程读取同一份只读配置，避免将 Bearer 令牌写进镜像、命令行或探针日志。
try {
  const { server } = await loadConfig(process.env.ONEPANEL_MCP_CONFIG ?? 'config.yaml');
  const response = await fetch('http://' + probeHost(server.host) + ':' + server.port + '/healthz', {
    headers: server.auth_token ? { Authorization: 'Bearer ' + server.auth_token } : {},
    redirect: 'error', signal: AbortSignal.timeout(3500),
  });
  if (!response.ok || (await response.json()).ok !== true) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
