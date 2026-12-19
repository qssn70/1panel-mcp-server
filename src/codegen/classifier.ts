import type { ToolDefinition } from '../types/tool.js';
import type { Endpoint, Schema } from './swagger.js';

type Classification = Pick<ToolDefinition, 'isWrite' | 'permission' | 'riskLevel'>;

const queryAction = /^(?:batch )?(?:get|load|page|list|search|check|test|count|verify|discover|tree|read|preview|export|download|scan|query|inspect)\b/i;
const queryPath = /\/(?:get|search|list|info|details?|status|stats|load|tree|logs?|check|test|counts?|options|base|export|inspect|preview|read|query|download|chunkdownload|size)$/;
const writePath = /\/(?:del|delete|destroy|remove|uninstall|reset|restart|reboot|shutdown|start|stop|operate|op|exec|execute|run|format|restore|recover|rollback|update|create|clear|clean|prune|sync|install|upload|save|disable|enable|renew|kill|change|revoke|truncate)$/;
const writeAction = /^(?:batch )?(?:create|update|delete|operate|add|set|enable|disable|remove|change|reset|clean|upload|install|uninstall|run|exec|restart|start|stop|sync|upgrade|revoke|restore|recover|backup)\b/i;

function readOnly({ method, path, summary = '' }: Endpoint): boolean {
  if (method !== 'GET' && method !== 'POST') return false;
  // 跳过末尾路径变量，区分删除预检、真正的删除以及错误标成 Get 的更新接口。
  const route = path.toLowerCase().replace(/(\/\{[^}]+\})+$/, '');
  if (/\/(del|delete)\/check$/.test(route)) return true;
  if (writePath.test(route) || writeAction.test(summary)) return false;
  if (method === 'GET') return !/\/(del|delete|remove|restart|operate|exec|run|reboot)\//.test(route);
  // Docker load 导入文件，模型下载会在服务器写入数据。
  if (route === '/containers/image/load' || /\/model\/downloader\/[^/]+\/download$/.test(route)) return false;
  if (['/files/mount', '/files/user/group', '/files/ai-search', '/websites/ssl/resolve'].includes(route)) return true;
  return queryAction.test(summary) || queryPath.test(route);
}

function hasShellInput(schema: Schema): boolean {
  return Object.entries(schema.properties ?? {}).some(([name, child]) =>
    ['execShell', 'shell', 'script'].includes(name) || hasShellInput(child)) ||
    (!!schema.items && hasShellInput(schema.items));
}

export function classify(op: Endpoint, actions: string[], inputSchema: Schema): Classification {
  if (readOnly(op)) return { isWrite: false, permission: 'readonly', riskLevel: 'low' };
  const route = op.path.toLowerCase();
  const intent = `${route} ${op.summary ?? ''} ${actions.join(' ')}`.toLowerCase();
  // 上传恢复文件只暂存数据，真正的恢复、回滚等操作由独立接口执行。
  const critical = /\b(format|partition|truncate|wipe|restore|recover|rollback|passwd|password|reset|reboot|shutdown)\b/.test(route)
    || /\/(?:system\/restart|settings\/upgrade|auth\/mfa\/(?:close|disable)|firewall\/(?:operate|disable|stop)|files\/recycle\/clear)\b/.test(route)
    || actions.some(action => /^(?:reboot|shutdown|format|wipe|restore|rollback)$/i.test(action));
  if (critical) return { isWrite: true, permission: 'admin', riskLevel: 'critical' };

  const destructive = op.method === 'DELETE' || /\b(del|delete|destroy|uninstall|remove|revoke|prune|kill|drop|purge)\b/.test(intent)
    || (/\b(clean|clear)\b/.test(intent) && !/\b(cache|proxy)\b/.test(intent))
    || route === '/apps/installed/op';
  const privileged = /firewall|ssh|auth|api key|disk management|host network/i.test(op.tag)
    || /\/(ssh|firewall|password|passwd|privileges|grants|security|auths?|fail2ban)\b/.test(route);
  // 依据展开后的完整请求结构分类，即使本次未传入可选脚本也需要审批。
  const script = hasShellInput(inputSchema) || /\b(exec|execute|run)\b/.test(intent) || route === '/cronjobs/handle';
  if (destructive || privileged || script) {
    return { isWrite: true, permission: 'admin', riskLevel: 'high' };
  }
  return { isWrite: true, permission: 'maintenance', riskLevel: 'medium' };
}
