import { matchesGlob } from 'node:path';
import type { AppConfig, PanelConfig } from '../types/config.js';
import { permissions, type PermissionLevel, type RiskLevel } from '../types/security.js';
import type { ToolDefinition } from '../types/tool.js';

type Rules = AppConfig['tools'];

function allows(mode: PermissionLevel, level: PermissionLevel, isWrite: boolean) {
  return permissions.includes(level) && (mode === 'maintenance' || mode === 'admin' ||
    (mode === 'readonly' && level === 'readonly' && isWrite === false));
}

export function isToolEnabled(tool: ToolDefinition, rules: Rules): boolean {
  const matches = (pattern: string) => matchesGlob(tool.name, pattern);
  return allows(rules.max_permission, tool.permission, tool.isWrite) &&
    (!rules.enabled_modules || rules.enabled_modules.includes(tool.module)) &&
    !rules.disabled_modules?.includes(tool.module) &&
    (!rules.allow_tools || rules.allow_tools.some(matches)) &&
    !rules.deny_tools?.some(matches);
}

export function checkPanelPermission(level: PermissionLevel, rules: Rules, panel: PanelConfig, isWrite = false) {
  const mode = permissions[Math.min(permissions.indexOf(rules.max_permission),
    permissions.indexOf(panel.max_permission ?? 'admin'))];
  if (!mode || !allows(mode, level, isWrite)) {
    throw new Error('面板 ' + panel.id + ' 权限不足，最高允许 ' + mode);
  }
  return mode;
}

const routineActions = new Set(['start', 'stop', 'restart', 'reload', 'pause', 'unpause', 'enable']);
const destructiveActions = new Set(['delete', 'remove', 'kill', 'destroy', 'uninstall', 'purge', 'drop', 'wipe', 'clear', 'prune']);

export function operationRisk(tool: ToolDefinition, args: Record<string, unknown>): RiskLevel {
  const { riskLevel, httpSpec, inputSchema } = tool;
  if (!httpSpec || !tool.isWrite) return riskLevel;
  // 只信任接口声明的动作字段，避免给删除等单一用途接口附加 operation 来降级。
  const fields = inputSchema.properties as Record<string, unknown> | undefined;
  const actions = ['operation', 'operate'].filter(k => fields && Object.hasOwn(fields, k) && Object.hasOwn(args, k))
    .map(k => String(args[k]).toLowerCase());
  if (!actions.length) return riskLevel;
  // 宿主机重启和停用防火墙有系统级影响，不能按普通服务启停处理。
  if (httpSpec.path === '/dashboard/system/restart/{operation}' ||
      (httpSpec.path === '/hosts/firewall/operate' && actions.includes('stop'))) return riskLevel;
  if (actions.every(action => routineActions.has(action))) return 'medium';
  if (riskLevel !== 'critical' && actions.some(action => destructiveActions.has(action))) return 'high';
  return riskLevel;
}

// 定位命令位置，避免把 ls /sbin/reboot、echo reboot 等查询参数当作执行指令。
function executable(pattern: RegExp) {
  const start = /(?:^|[;&|()\n\r]|(?:ba)?sh\s+-[a-z]*c\s+['"])[ \t]*/;
  const wrappers = /(?:(?:sudo|env|command|exec|doas|busybox|\w+=\S+|-(?:u|g|-user)\s+\S+|-(?!(?:u|g|-user)\s)\S+)[ \t]+)*/;
  const directory = /(?:\/(?:[\w.-]+\/)*)?/;
  return new RegExp(start.source + wrappers.source + directory.source + pattern.source);
}

const dangerous: [RegExp, string][] = [
  [executable(/rm(?=[ \t])[^;&|\n\r]*?[ \t]['"]?\/+(?:(?:bin|boot|dev|etc|lib64|lib|proc|root|sbin|sys|usr|var)(?:\/+\*?)?|\*)?['"]?(?=$|[\s;&|<>)])/), '删除根目录或关键系统目录'],
  [executable(/(?:mkfs[\w.-]*|wipefs|fdisk|parted|blkdiscard|shred)(?=$|[\s;&|<>)'"])/), '格式化或覆盖磁盘数据'],
  [executable(/dd(?=[ \t])[^;&|\n\r]*?[ \t]['"]?of=['"]?\/dev\/(?:sd|vd|hd|nvme|xvd|mmcblk|loop|md|dm-)/), '写入裸磁盘设备'],
  [executable(/(?:reboot|shutdown|poweroff|halt|init\s+[06]|systemctl\s+(?:-\S+\s+)*(?:reboot|poweroff|halt))(?=$|[\s;&|<>)'"])/), '关闭或重启主机'],
  [/\b(?:drop\s+(?:table|database)|truncate\s+table)\b/i, '删除或清空数据库对象'],
  [executable(/(?:curl|wget)\b[^;\n|]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba)?sh\b/), '下载并直接运行远程脚本'],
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
