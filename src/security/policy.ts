import { matchesGlob } from 'node:path';
import type { AppConfig, PanelConfig } from '../types/config.js';
import { permissions, type PermissionLevel } from '../types/security.js';
import type { ToolDefinition } from '../types/tool.js';

type Rules = AppConfig['tools'];

export function isToolEnabled(tool: ToolDefinition, rules: Rules): boolean {
  const matches = (pattern: string) => matchesGlob(tool.name, pattern);
  return permissions.includes(tool.permission) &&
    permissions.indexOf(tool.permission) <= permissions.indexOf(rules.max_permission) &&
    (!rules.enabled_modules || rules.enabled_modules.includes(tool.module)) &&
    !rules.disabled_modules?.includes(tool.module) &&
    (!rules.allow_tools || rules.allow_tools.some(matches)) &&
    !rules.deny_tools?.some(matches);
}

export function checkPanelPermission(level: PermissionLevel, rules: Rules, panel: PanelConfig) {
  const limit = Math.min(permissions.indexOf(rules.max_permission),
    permissions.indexOf(panel.max_permission ?? 'admin'));
  if (permissions.indexOf(level) > limit || !permissions.includes(level)) {
    throw new Error('面板 ' + panel.id + ' 权限不足，最高允许 ' + permissions[limit]);
  }
}

const dangerous: [RegExp, string][] = [
  [/\brm\s+(?:-\S+\s+)*(?:-\w*[rf]|--recursive|--force)/i, '递归或强制删除文件'],
  [/\b(?:mkfs|wipefs|dd|fdisk|shred|blkdiscard)\b/i, '格式化或覆盖磁盘数据'],
  [/\b(?:reboot|shutdown|poweroff|halt|init\s+[06]|systemctl\s+(?:reboot|poweroff))\b/i, '关闭或重启主机'],
  [/\b(?:drop|truncate)\s+(?:table|database)\b/i, '删除或清空数据库对象'],
  [/\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/i, '下载并直接运行远程脚本'],
  [/\b(?:chmod|chown)\s+-\w*R\b/, '递归修改文件权限'],
];

export const commandFields = ['command', 'input', 'shell', 'script', 'cmd'] as const;

export function commandRisk(args: Record<string, unknown>, patterns: readonly string[]): string | undefined {
  for (const key of commandFields) {
    const value = args[key];
    if (typeof value !== 'string') continue;
    const match = dangerous.find(([pattern]) => pattern.test(value));
    if (match) return match[1];
    if (patterns.some(pattern => new RegExp(pattern).test(value))) return '命中配置的高危命令规则';
  }
  return undefined;
}
