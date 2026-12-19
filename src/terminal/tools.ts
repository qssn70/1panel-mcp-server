import { z } from 'zod';
import type { MultiPanelManager } from '../panel/manager.js';
import type { Redactor } from '../security/redactor.js';
import type { AppConfig } from '../types/config.js';
import type { PanelApiAdapter } from '../types/panel.js';
import type { ToolDefinition, ToolExecutionContext, ToolHandler } from '../types/tool.js';
import type { Logger } from '../utils/logger.js';
import { commandGuidance } from './command.js';
import { TerminalSessionManager } from './session-manager.js';
import { TerminalTaskManager } from './task-manager.js';
import type { Target } from './transport.js';

export interface TerminalToolkitOptions {
  config: AppConfig;
  panelManager: Pick<MultiPanelManager, 'resolvePanel'>;
  redactor: Redactor;
  logger: Logger;
}

const text = (description: string) => z.string().min(1).describe(description);
const positive = (description: string) => z.int().positive().max(2_147_483_647).describe(description);
const dimensions = { cols: positive('终端列数'), rows: positive('终端行数') };
const targetFields = {
  mode: z.enum(['local', 'ssh', 'container']).describe('目标类型，分别为本机、远程主机、容器'),
  host_id: positive('面板保存的 SSH 主机 ID').optional(),
  container_id: text('容器 ID 或名称').optional(),
  shell: text('容器启动程序的绝对路径，默认 /bin/sh').optional(),
  user: text('容器内运行用户').optional(),
  transport: z.enum(['auto', 'ws', 'ssh']).describe('默认自动选择，优先面板代理，SSH 直连需单独开启').optional(),
  cols: dimensions.cols.optional(), rows: dimensions.rows.optional(),
};
const application = {
  source: z.enum(['container', 'database', 'redis', 'redis-cluster', 'ollama'])
    .describe('容器终端来源，默认为普通容器，应用终端使用容器模式').optional(),
  name: text('数据库实例名、Redis 实例名或 Ollama 模型名').optional(),
  database_type: z.enum(['mysql', 'mysql-cluster', 'mariadb', 'mongodb', 'postgresql', 'postgresql-cluster'])
    .describe('数据库终端类型').optional(),
  from: z.enum(['local', 'remote']).describe('Redis 实例位置，默认本机').optional(),
};
const commandFields = {
  ...targetFields, command: text('要执行的 Shell 命令，通过终端标准输入发送'),
  timeout_ms: positive('命令超时时间，单位为毫秒').optional(),
};
const formatting = {
  strip_ansi: z.boolean().describe('清除颜色和光标控制序列，默认开启').optional(),
  max_chars: positive('最多返回的字符数，受服务端输出上限约束').optional(),
};
const paging = {
  ...formatting, cursor: z.int().nonnegative().describe('上次返回的字节游标，首次读取从零开始').optional(),
};
const session = { session_id: text('交互会话 ID') };
const task = { task_id: text('后台任务 ID') };
const openSchema = z.object({ ...targetFields, ...application });
type OpenArgs = z.infer<typeof openSchema>;

function parseTarget(args: OpenArgs): Target {
  if (args.mode === 'local') return { mode: 'local' };
  if (args.mode === 'ssh') {
    if (!args.host_id) throw new Error('远程终端必须提供 host_id');
    return { mode: 'ssh', hostId: args.host_id };
  }
  const source = args.source ?? 'container';
  const containerId = source === 'container' ? args.container_id : args.name;
  if (!containerId) throw new Error('普通容器请指定 container_id，应用终端请指定 name');
  return {
    mode: 'container', containerId, command: args.shell ?? '/bin/sh', source,
    ...(args.user && { user: args.user }), ...(args.from && { from: args.from }),
    ...(args.database_type && { databaseType: args.database_type }),
  };
}

function options(args: Partial<OpenArgs & z.infer<z.ZodObject<typeof paging>>> & { timeout_ms?: number | undefined }) {
  return {
    ...(args.cols && { cols: args.cols }), ...(args.rows && { rows: args.rows }),
    ...(args.transport && { transport: args.transport }), ...(args.timeout_ms && { timeoutMs: args.timeout_ms }),
    ...(args.strip_ansi !== undefined && { stripAnsi: args.strip_ansi }),
    ...(args.max_chars && { maxChars: args.max_chars }), ...(args.cursor !== undefined && { cursor: args.cursor }),
  };
}

async function sshHosts(panel: PanelApiAdapter, page: number, pageSize: number, info: string) {
  type Row = Record<string, unknown>;
  const { data } = await panel.request<Row[] | { items?: Row[]; total?: number }>({
    method: 'POST', path: '/hosts/search', body: { page, pageSize, info }, isWrite: false,
  }).catch(() => { throw new Error('查询 SSH 主机失败，请检查面板权限'); });
  const rows = Array.isArray(data) ? data : data?.items ?? [];
  const fields = ['id', 'name', 'addr', 'port', 'user', 'authMode', 'groupID', 'groupBelong'];
  return {
    total: !Array.isArray(data) && typeof data?.total === 'number' ? data.total : rows.length,
    items: rows.map(row => Object.fromEntries(fields.flatMap(key => {
      const value = row[key];
      return typeof value === 'string' || typeof value === 'number' ? [[key, value]] : [];
    }))),
  };
}

export function createTerminalToolkit({ config, panelManager, redactor }: TerminalToolkitOptions) {
  const sessionManager = new TerminalSessionManager(config, panelManager, redactor);
  const taskManager = new TerminalTaskManager(sessionManager, redactor);
  const definitions: ToolDefinition[] = [];
  const handlers = new Map<string, ToolHandler>();

  function register<S extends z.ZodRawShape>(
    name: string, description: string, searchHint: string, permission: ToolDefinition['permission'],
    riskLevel: ToolDefinition['riskLevel'], fields: S,
    run: (args: z.infer<z.ZodObject<S>>, id: string, context: ToolExecutionContext, panel: PanelApiAdapter) => unknown,
  ) {
    const schema = z.strictObject({ ...fields, panel_id: text('面板 ID，多面板写操作必须指定').optional() });
    const inputSchema = z.toJSONSchema(schema, { target: 'draft-7' });
    delete inputSchema.$schema;
    const isWrite = permission !== 'readonly';
    definitions.push({
      name, module: 'terminal', description, searchHint, permission, riskLevel, isWrite, requiresPanel: true, inputSchema,
    });
    handlers.set(name, async (raw, context) => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) return { ok: false, code: 'INVALID_ARGUMENT', message: '终端参数无效，请检查必填项、类型和取值范围' };
      try {
        const requested = raw.panel_id as string | undefined;
        const scoped = context.panelId ?? context.panel?.getInfo().id;
        if (requested && scoped && requested !== scoped) throw new Error('请求面板与当前上下文不一致');
        const panel = panelManager.resolvePanel(scoped ?? requested, { isWrite });
        const data = await run(parsed.data as z.infer<z.ZodObject<S>>, panel.getInfo().id, context, panel);
        return { ok: true, data: redactor.redact(data).value };
      } catch (error) {
        return { ok: false, code: 'TERMINAL_ERROR',
          message: redactor.redactText(error instanceof Error ? error.message : '终端操作失败') };
      }
    });
  }

  register('terminal_exec', '在本机、远程 SSH 主机或容器执行一次性命令并返回输出与退出码.' + commandGuidance,
    'terminal shell exec command ssh container exit code', 'admin', 'medium', { ...commandFields, ...formatting },
    (a, id, ctx) => sessionManager.execCommand(id, parseTarget(a), a.command,
      { ...options(a), ...(ctx.signal && { signal: ctx.signal }) }));
  register('terminal_session_open', '打开本机、远程 SSH、容器或应用交互式终端会话.',
    'terminal open session ssh container database redis ollama', 'admin', 'high', openSchema.shape,
    (a, id) => sessionManager.openSession(id, parseTarget(a), options(a)));
  register('terminal_session_send', '向交互式终端会话发送输入或控制键.' + commandGuidance,
    'terminal session send input control key enter', 'admin', 'medium', {
      ...session, ...paging, input: text('原样发送的文本，执行命令可同时指定回车键').optional(),
      key: z.enum(['ctrl_c', 'ctrl_d', 'ctrl_z', 'enter']).describe('在文本之后发送的控制键').optional(),
      wait_ms: z.int().min(0).max(10_000).describe('等待回显的毫秒数，最多十秒').optional(),
    }, (a, id) => sessionManager.sendInput(id, a.session_id, a.input, {
      ...options(a), ...(a.key && { key: a.key }), ...(a.wait_ms && { waitMs: a.wait_ms }),
    }));
  register('terminal_session_read', '增量读取交互式终端会话输出.',
    'terminal session read output cursor', 'readonly', 'low', { ...session, ...paging },
    (a, id) => sessionManager.readOutput(id, a.session_id, options(a)));
  register('terminal_session_resize', '调整交互式终端窗口尺寸.',
    'terminal session resize window', 'maintenance', 'low', { ...session, ...dimensions },
    (a, id) => sessionManager.resizeSession(id, a.session_id, a.cols, a.rows));
  register('terminal_session_list', '列出当前面板活跃的终端交互会话.',
    'terminal list active sessions', 'readonly', 'low', {}, (_, id) => sessionManager.listSessions(id));
  register('terminal_session_close', '关闭指定终端交互会话并释放后端进程.',
    'terminal close session disconnect', 'maintenance', 'low', session,
    (a, id) => sessionManager.closeSession(id, a.session_id));
  register('terminal_task_start', '启动长时间后台终端运维任务.' + commandGuidance,
    'terminal start background task job shell', 'admin', 'medium', commandFields,
    (a, id) => taskManager.startTask(id, parseTarget(a), a.command, options(a)));
  register('terminal_task_status', '查询后台终端任务状态、耗时与增量输出.',
    'terminal background task status output cursor', 'readonly', 'low', { ...task, ...paging },
    (a, id) => taskManager.getTaskStatus(id, a.task_id, options(a)));
  register('terminal_task_cancel', '中断正在运行的后台终端任务并关闭会话.',
    'terminal cancel stop background task', 'maintenance', 'medium', task,
    (a, id) => taskManager.cancelTask(id, a.task_id));
  register('terminal_ssh_hosts', '列出指定面板已保存的 SSH 主机，仅返回脱敏的连接概要与分组.',
    'terminal ssh list saved hosts groups', 'readonly', 'low', {
      page: positive('页码，默认第一页').optional(),
      page_size: positive('每页数量，默认二十条').optional(), info: text('主机搜索关键词').optional(),
    }, (a, _, __, panel) => sshHosts(panel, a.page ?? 1, a.page_size ?? 20, a.info ?? ''));

  return {
    definitions, handlers, sessionManager, taskManager,
    async close() {
      try { await taskManager.close(); }
      finally { sessionManager.close(); }
    },
  };
}
