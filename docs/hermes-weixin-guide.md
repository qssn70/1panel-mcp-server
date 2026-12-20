# Hermes Agent 与微信运维指南

本文档面向使用 **Hermes Agent**（特别是结合微信渠道）通过 1Panel MCP Server 运维多台独立 1Panel v2 社区版 VPS 的用户，介绍接入配置、原生 Tool Search 适配原理及移动端日常运维实战方法。

> **状态说明**：以下接入配置与交互流程基于当前源码与本地 Mock 自动化测试结果编写，尚未在真实 Hermes Agent + 微信线上环境中完成端到端实测；首次上线请先在测试面板验证。

---

## 一、Hermes Agent 接入配置

1Panel MCP Server 同时支持本地子进程（`stdio`）和远程共享服务（`Streamable HTTP`）两种接入方式。

> **重要并发设置**：请务必在 Hermes 的 MCP 服务端配置中开启 `supports_parallel_tool_calls: true`，并确保**关闭 `sampling` 与 `elicitation`**。1Panel MCP Server 服务端仅声明 `tools` 能力，不主动发起服务端 `sampling` / `elicitation` 回调；在 Hermes 侧显式启用并行工具调用并关闭这两项交互能力后，Hermes 才能在同一轮对话中并发调用多个只读查询或跨面板检查工具，显著降低微信端等待延迟。

### 模式 A：`stdio` 本地子进程模式（单机部署推荐）

适合 Hermes Agent 与 1Panel MCP Server 运行在同一台宿主机上。所有协议消息走标准输入输出，服务端日志仅输出到 `stderr`，不会干扰 JSON-RPC 通信。

在 Hermes Agent 配置文件中添加 MCP Server 项（按实际安装目录替换工作路径与配置文件路径）：

```yaml
mcp_servers:
  onepanel:
    transport: stdio
    command: node
    args:
      - /opt/1panel-mcp-server/dist/index.js
      - --config
      - /etc/1panel-mcp/config.yaml
    env:
      PANEL_API_KEY: "${PANEL_API_KEY}"
      STAGING_API_KEY: "${STAGING_API_KEY}"
    supports_parallel_tool_calls: true
    sampling:
      enabled: false
    elicitation:
      enabled: false
```

> 使用纯 `stdio` 模式时，可以在 `config.yaml` 中将 `server.transport` 设为 `stdio`、`server.allow_remote_http` 设为 `false`，并移除 `server.auth_token`。

### 模式 B：`Streamable HTTP` 中心服务模式（Docker / 远程部署推荐）

适合通过 `docker compose up -d` 将 1Panel MCP Server 部署为独立常驻服务，再由 Hermes Agent 通过 HTTP(S) + Bearer 令牌接入。

1. 启动服务端（默认监听容器内 `0.0.0.0:3000/mcp`，通过 Compose 绑定宿主机 `127.0.0.1:3000`，远程访问请经由 HTTPS 反向代理）。
2. 在 Hermes Agent 配置中填写端点与鉴权请求头：

```yaml
mcp_servers:
  onepanel:
    transport: streamable_http
    url: https://mcp.example.invalid/mcp   # 同机部署可写 http://127.0.0.1:3000/mcp
    headers:
      Authorization: "Bearer ${MCP_AUTH_TOKEN}"
    supports_parallel_tool_calls: true
    sampling:
      enabled: false
    elicitation:
      enabled: false
```

**模式特性说明**：
- 服务端默认 `server.stateless: true`，每次 HTTP 请求独立处理且返回标准 JSON 响应，重连成本极低；审批单、幂等缓存、审计日志、面板熔断状态以及长耗时终端会话/任务均在同一服务进程内共享。
- 若反向代理或客户端需要传统有状态 MCP 会话，可将 `server.stateless` 改为 `false`，客户端通过 `mcp-session-id` 请求头复用会话。
- 健康探针地址为 `GET /healthz`，当配置了 `server.auth_token` 时，探针请求同样必须携带相同的 `Authorization: Bearer <token>` 头。

---

## 二、Hermes 原生 Tool Search 深度适配原理

当服务端开放全部 1Panel v2 能力时，工具总数可达 **861 个**（841 个生成 API 工具 + 11 个终端工具 + 3 个批量工具 + 6 个内置安全与管理工具）。为确保 Hermes 原生 Tool Search 在数百个工具中保持高召回率与低 Token 占用，本服务端在工具元信息设计上遵循以下约束：

### 1. 工具名 ≤ 40 字符且不含冗余 `1panel_` 前缀

- **长度与字符集校验**：每个对外暴露的工具名在注册前都会通过正则 `/^[a-zA-Z][a-zA-Z0-9_.-]{0,39}$/` 校验（最长 40 字符）。
- **无 `1panel_` 前缀**：Hermes 在挂载 MCP Server 时通常会按服务端名进行命名空间隔离，因此服务端生成规则刻意不加 `1panel_` 前缀（上游路由中若出现 `1panel_` 也会被归一化为 `panel_`），并自动省略与模块名重复的路径段（例如 `docker` 模块不再重复 `container`），超长路径使用固定缩写词表与 8 位哈希后缀兜底。
- **效果**：工具名短小直观（如 `docker_search`、`docker_operate`、`website_list`、`terminal_exec`、`batch_health_check`），在工具列表与模型上下文中更省 Token，也不会因过长被截断。

### 2. 中文摘要 + `_meta["anthropic/searchHint"]` 双轨检索

- **面向人机可读的简体中文描述**：所有工具的 `description` 在第一个英文句点（`.`）之前都提供不超过 60 字符的精简简体中文摘要（例如 `查询容器日志. [docker]`、`按面板或标签批量巡检健康状态、熔断状态和响应延迟.`），便于模型理解业务含义，也便于向微信用户解释即将执行的操作。
- **解决 ASCII 分词问题的 `searchHint`**：许多客户端的原生 Tool Search 检索器以英文/ASCII 词元分词为主，纯中文描述容易导致搜索漏召回。因此，全部 861 个工具都会在 MCP 工具定义中附带：
  ```json
  "_meta": {
    "anthropic/searchHint": "docker container operate start stop restart op lifecycle ..."
  }
  ```
  - 生成工具由代码生成器根据模块标识、上游 Tag、路由路径、英文 Summary、枚举动作词并结合运维同义词表（如 `list/get/query/search`、`start/stop/restart/operate`、`ssl/https/certificate/cert`、`backup/snapshot` 等）自动生成。
  - 内置、终端与批量工具均手工编写了高覆盖英文关键词。
- **扁平化 JSON Schema**：所有上游 Swagger `$ref` 与 `allOf` 均在生成期展开为 Hermes 可直接消费的 JSON Schema 子集（带循环引用保护），并按需自动注入 `panel_id` 及审批/幂等控制字段（`approval_id`、`idempotency_key`、`confirm_approved`、`require_approval`、`risk_reason`）。

---

## 三、微信渠道日常运维实战示例

以下示例采用[四面板配置](../examples/config.multi-panel.yaml)。按 `readonly < manual < maintenance < admin` 取全局和目标面板的较低权限，批量写入按最严格的目标统一处理。

- `readonly` 仅允许查询，写入直接拒绝。
- `manual` 对所有写入和显式申请审批的调用要求用户批准，关闭维护审批也不例外。查询与审批单管理默认直接执行。
- `maintenance` 默认放行常规操作，遇到高危请求先向用户申请。
- `admin` 对已启用操作免审批。

### 场景 1：跨 VPS 批量巡检

> **微信消息**：帮我巡检一下所有生产节点的健康状态，顺便看看它们的节点资源占用。

Hermes Agent 依次或并发调用只读工具（无需审批）：

1. 调用 `batch_health_check` 检查标签为 `production` 的面板连通性、熔断状态与响应延迟：
   ```json
   {
     "tags": ["production"]
   }
   ```
2. 调用 `batch_api_call` 跨面板并发调用只读 API `dashboard_current_node_get` 获取实时资源概览：
   ```json
   {
     "tags": ["production"],
     "tool_name": "dashboard_current_node_get",
     "args": {}
   }
   ```

若某台 VPS 离线，该面板熔断器会在连续 3 次网络/5xx 失败后独立熔断 30 秒，不会拖慢其他健康节点的返回。

### 场景 2：定位并重启生产容器（含两阶段审批）

> **微信消息**：看看生产站点的 nginx 容器状态，帮我重启一下。

1. **只读查询**（直接执行）：Hermes 调用 `docker_search` 确认准确容器名，并使用分页避免长输出：
   ```json
   {
     "panel_id": "production",
     "name": "nginx",
     "page": 1,
     "pageSize": 10
   }
   ```
2. **首次发起写操作**（触发审批门禁）：
   `production` 使用 `manual`，重启容器也必须先取得用户批准。相同的 `restart` 在 `business` 的维护模式下默认直接执行。
   ```json
   {
     "panel_id": "production",
     "names": ["nginx"],
     "operation": "restart",
     "idempotency_key": "restart-prod-nginx-20261219-01"
   }
   ```
   服务端返回待审批提示（包含唯一 `approval_id`、目标面板、风险等级、触发原因及过期时间）：
   ```text
   等待用户审批，未执行。approval_id=apr_9f3c2a1b4e7d
   工具 docker_operate，目标面板 production
   风险 high，手动批准模式写操作
   过期时间 2026-12-19T11:05:00.000Z
   请向用户展示审批详情。仅在用户明确回复同意后，携带原参数、approval_id 和 confirm_approved: true 重试，或调用 approval_approve 后携带原参数及 approval_id 重试。禁止自行批准。
   ```
3. **微信端人工确认**：Hermes 将上述详情发给用户确认。用户检查无误后在微信回复：
   > **微信消息**：确认重启，同意执行 `apr_9f3c2a1b4e7d`。
4. **携带原参数与审批编号重试执行**（推荐快捷路径，无需额外调用 `approval_approve`）：
   ```json
   {
     "panel_id": "production",
     "names": ["nginx"],
     "operation": "restart",
     "idempotency_key": "restart-prod-nginx-20261219-01",
     "approval_id": "apr_9f3c2a1b4e7d",
     "confirm_approved": true
   }
   ```
   服务端校验 `toolName`、目标面板列表与业务参数的 SHA-256 哈希完全一致后，一次性核销审批单并执行重启。若用户改变主意，可让 Hermes 调用 `approval_reject` 作废该审批单。

### 场景 3：长耗时终端任务与增量日志查询

适合数据库备份、镜像构建、批量拉取或大目录清理等超过单次 30 秒超时的命令。相比阻塞等待的 `terminal_exec`，推荐使用后台任务工具：

1. **启动后台任务**（手动模式每次审批，维护模式按风险审批，管理员模式免审批）。遇到 `rm`、`dd` 等命令请评估实际影响，确有风险时传 `require_approval: true` 和中文 `risk_reason`。
   调用 `terminal_task_start`（默认后台超时 24 小时，不受交互会话 30 分钟空闲回收影响，期间自动完成 WS `4410` 无损续租）：
   ```json
   {
     "panel_id": "staging",
     "mode": "local",
     "command": "docker compose -f /opt/app/docker-compose.yml pull && docker compose -f /opt/app/docker-compose.yml up -d"
   }
   ```
   任务启动后返回 `id`（即 `task_id`）、初始状态 `running` 与初始游标 `cursor: 0`。
2. **增量轮询输出**（只读，无需审批）：
   在微信中随时询问进度，Hermes 调用 `terminal_task_status`，传入上一次返回的 `cursor`：
   ```json
   {
     "panel_id": "staging",
     "task_id": "<上一步返回的 task_id>",
     "cursor": 0,
     "strip_ansi": true,
     "max_chars": 1500
   }
   ```
   响应会返回增量文本、新的 `cursor`、`hasMore`、`truncated`（若产出超过 256 KiB 环形缓冲区旧数据会被覆盖）以及 `status`（`running` / `completed` / `failed` / `cancelled` / `timed_out`）和 `exitCode`。下次查询只需把新的 `cursor` 传回即可接着看新日志，不会重复刷屏。
3. **中途取消任务**（手动批准、维护或管理员模式）
   若发现异常，可调用 `terminal_task_cancel` 向终端发送 `Ctrl+C` 并关闭会话：
   ```json
   {
     "panel_id": "staging",
     "task_id": "<task_id>"
   }
   ```

> **提示**：如果需要进入数据库 CLI、Redis CLI 或 Ollama 交互界面（`source` 为 `database` / `redis` / `redis-cluster` / `ollama`），它们仅支持交互会话模式，请使用 `terminal_session_open` → `terminal_session_send` → `terminal_session_read` → `terminal_session_close`。

---

## 四、微信输出截断与分页建议

微信消息屏宽有限，单条超长 JSON 既消耗上下文 Token 又难以阅读。1Panel MCP Server 默认配置 `server.max_output_chars: 1800`，并采用三级缩减策略：

1. 优先返回缩进 JSON（长度 `<= max_output_chars` 时）。
2. 超限时切换为紧凑单行 JSON。
3. 仍超限时按结构化方式裁剪数组元素或长字符串，尽量保留可解析 JSON，并在末尾追加提示：
   `内容已截断，请缩小查询范围或使用分页参数分批查看。`

**实用建议**：
- **列表查询优先传分页与过滤词**：调用 `*_search` / `*_list` 类 API 时，显式传递 `page: 1`、`pageSize: 10` 及 `info` / `name` 等关键词。
- **容器日志控制行数与时间窗口**：调用 `docker_search_log` 时传入较小的 `tail`（如 `50`）或 `since` 参数，避免拉取全量历史日志。
- **终端输出始终启用游标与 ANSI 清洗**：`terminal_session_read` 与 `terminal_task_status` 默认 `strip_ansi: true`，建议配合 `cursor` 逐页查看；如需单次查看更多内容，可适当调大 `server.max_output_chars`（但微信场景建议保持在 `1500`–`3000` 之间）。
- **善用 `tools.disabled_modules` 精简工具集**：若不使用虚拟机或 AI 模块，在 `config.yaml` 中设置 `disabled_modules: [ai, vm]` 可减少约 142 个无关工具，进一步提升搜索精度。
