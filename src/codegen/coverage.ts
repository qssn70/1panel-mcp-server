import type { Catalog, CoverageEntry } from './catalog.js';

function counts() {
  return { total: 0, generated: 0, delegated_to_specialized_tool: 0, excluded_session_only: 0, unsupported_ws: 0 };
}

function percent(n: number, d: number) {
  return d === 0 ? 0 : Number((100 * n / d).toFixed(2));
}

export function calculateCoverage({ tools, entries }: Catalog) {
  const totals = counts();
  const modules = new Map<string, ReturnType<typeof counts> & { label: string }>();
  const exceptions: CoverageEntry[] = [];
  for (const entry of entries) {
    const row = modules.get(entry.module) ?? { label: entry.label, ...counts() };
    row.total++;
    row[entry.status]++;
    totals.total++;
    totals[entry.status]++;
    modules.set(entry.module, row);
    if (entry.status !== 'generated') exceptions.push(entry);
  }
  if (totals.generated !== tools.length) throw new Error('覆盖率统计与工具数量不一致');
  const permissions = { readonly: 0, manual: 0, maintenance: 0, admin: 0 };
  const risks = { low: 0, medium: 0, high: 0, critical: 0 };
  for (const tool of tools) {
    permissions[tool.permission]++;
    risks[tool.riskLevel]++;
  }
  const covered = totals.generated + totals.delegated_to_specialized_tool;
  const nonSession = totals.total - totals.excluded_session_only;
  const available = nonSession - totals.unsupported_ws;
  const http = available - totals.delegated_to_specialized_tool;
  return {
    ...totals, available, covered, coveragePercent: percent(covered, available),
    nonSession, nonSessionPercent: percent(covered, nonSession), http, httpPercent: percent(tools.length, http),
    moduleCount: modules.size, permissions, risks, modules: Object.fromEntries([...modules].sort(([a], [b]) => a.localeCompare(b, 'en'))),
    exceptions,
  };
}

export function renderCoverage(c: ReturnType<typeof calculateCoverage>, customSource = false): string {
  const labels = {
    generated: '已生成', delegated_to_specialized_tool: '由专用终端工具接管',
    unsupported_ws: '暂不支持此 WebSocket 代理', excluded_session_only: '仅登录会话可用',
  };
  return [
    '# 1Panel v2 API 覆盖率', '',
    customSource
      ? '> 本覆盖率基于指定的 Swagger 输入，尚未经真实 1Panel 实例逐接口实测。'
      : '> 本覆盖率基于 1Panel v2.6.1 上游源码快照，尚未经真实 1Panel 实例逐接口实测。', '',
    '以 HTTP 方法和归一化路径为统计单位。专用终端接管表示接口归属，不代表已验证终端连通性。', '',
    '| 统计项 | 数量 |', '| --- | ---: |',
    `| 上游操作 | ${c.total} |`, `| 模块 | ${c.moduleCount} |`,
    `| 已生成 MCP 工具 | ${c.generated} |`,
    `| 专用终端工具接管 | ${c.delegated_to_specialized_tool} |`,
    `| 仅登录会话（excluded_session_only） | ${c.excluded_session_only} |`,
    `| 暂不支持的 WebSocket | ${c.unsupported_ws} |`, '',
    `- 可用 API 覆盖率为 **${c.coveragePercent}%**（${c.covered}/${c.available}），排除仅登录会话和暂不支持的 WebSocket，计入终端接管。`,
    `- 可用 HTTP 接口生成率为 **${c.httpPercent}%**（${c.generated}/${c.http}）。`,
    `- 仅排除登录会话、保留全部 WebSocket 时，覆盖率为 **${c.nonSessionPercent}%**（${c.covered}/${c.nonSession}）。`, '',
    '## 未生成通用工具的操作', '',
    ...c.exceptions.map(e => `- \`${e.key}\` ${e.reason ?? labels[e.status]}`), '',
    '## 工具权限与风险分布', '', '| 类别 | 等级 | 工具数 |', '| --- | --- | ---: |',
    ...Object.entries(c.permissions).map(([k, v]) => `| 权限 | ${k} | ${v} |`),
    ...Object.entries(c.risks).map(([k, v]) => `| 风险 | ${k} | ${v} |`), '',
    '## 模块明细', '',
    '| 模块 | 标识 | 总数 | 已生成 | 终端接管 | 仅登录会话 | 暂不支持 WS |', '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(c.modules).map(([slug, r]) =>
      `| ${r.label} | ${slug} | ${r.total} | ${r.generated} | ${r.delegated_to_specialized_tool} | ${r.excluded_session_only} | ${r.unsupported_ws} |`),
    '', '## 调用时需要单独处理的请求', '',
    '以下特殊映射由生成目录和执行器共同处理。覆盖率统计工具定义，实际调用仍需在目标面板验证。', '',
    '- `POST /containers/operate` 将容器删除动作 `delete` 转换为上游的 `remove`。',
    '- `POST /core/auth/login` 将 `EntranceCode` 作为独立请求头发送。',
    '- `POST /core/commands/upload` 将 `file_base64` 解码到表单的 `file` 字段，文件名取自 `filename`。',
    '- `POST /toolbox/clean` 的请求体是数组，发送时需要取出 `request` 字段的值。',
    '- `POST /websites/ssl/upload/file` 需要分别解码 `privateKeyFile` 和 `certificateFile` 并组成多文件表单。',
    '- `POST /databases/pg/{database}/load` 和 `POST /files/read/{type}` 的路径与请求体存在同名字段，需要同时填入两处。',
    '', '## 重新生成与对比', '',
    '默认从 `specs/upstream/docs.go` 生成。抓取命令只更新 `specs/upstream/swagger-v2.json`，保留 Go 基线。', '',
    '```sh', 'pnpm run spec:generate', 'pnpm run spec:coverage --out docs/api-coverage.md',
    '# 从 GitHub 或面板抓取，二选一', 'pnpm run spec:fetch --source github', '# pnpm run spec:fetch --url https://panel.example.com',
    'pnpm run spec:diff --old specs/upstream/docs.go --new specs/upstream/swagger-v2.json',
    'pnpm run spec:generate --input specs/upstream/swagger-v2.json', '```', '',
  ].join('\n');
}
