# 配置参考

1Panel MCP Server 使用单个 YAML 配置文件驱动所有服务端、面板、工具过滤、安全策略、终端与批量行为。配置加载时通过严格的 Zod Schema（`strictObject`）校验，任何未声明的未知键都会导致启动失败。

可使用 `--check-config` 离线验证配置，该命令不会发起任何网络连接，仅向标准错误输出脱敏摘要：

```sh
node dist/index.js --config config.yaml --check-config
```

---

## 配置文件定位与 CLI / 环境变量覆盖

1. **配置文件路径解析优先级**：
   1. 命令行 `--config <路径>`
   2. 环境变量 `ONEPANEL_MCP_CONFIG`（Docker 镜像默认设置为 `/etc/1panel-mcp/config.yaml`）
   3. 默认值 `config.yaml`（相对于当前进程工作目录）
2. **命令行覆盖**：
   - `--transport stdio|http` 覆盖 `server.transport`
   - `--host <地址>` 覆盖 `server.host`
   - `--port <端口>` 覆盖 `server.port`
   - 覆盖值会先写入已解析的 YAML 文档，再与其余字段一起执行完整的 Schema 与安全规则校验（例如用 `--host 0.0.0.0` 覆盖监听地址时，依然要求 `allow_remote_http: true` 且存在 `auth_token`）。
3. **相对路径基准**：配置中所有相对路径（如 `security.audit.file_path`、`panels[].tls.ca_cert_path`）均以**进程当前工作目录**为准。在官方 Docker 镜像中工作目录为 `/app`。

---

## 环境变量密钥引用规则

配置加载顺序为：**先解析 YAML 结构 → 合并 CLI 覆盖 → 递归替换所有字符串值中的变量占位符 → 执行 Schema 类型校验**。

支持两种占位符语法（变量名须符合 `[A-Za-z_][A-Za-z0-9_]*`）：

| 语法 | 行为 |
| --- | --- |
| `${ENV_VAR}` | 读取进程环境变量 `ENV_VAR`；若该变量未定义，直接报错退出。 |
| `${ENV_VAR:-default}` | 若 `ENV_VAR` 未定义或为空字符串（`""`），回退为 `default`（支持空默认值 `${ENV_VAR:-}`）。 |

**关键细节与最佳实践**：

- **结构隔离防注入**：变量替换发生在 YAML 解析之后，环境变量中包含冒号、换行或 YAML 语法片段不会改变配置树结构。
- **标量类型转换**：由于环境变量始终是字符串，Schema 对显式声明为正整数的字段接受纯数字字符串（如 `"3000"`），对布尔字段接受 `"true"` / `"false"`；其他值会校验失败。
- **敏感值格式限制**：`server.auth_token` 与 `panels[].api_key` 均不允许空白字符串，且禁止包含换行符（`\r` / `\n`）。
- **自动注册脱敏**：配置加载成功后，所有面板的 `api_key` 以及 `server.auth_token` 会自动注册到全局 `Redactor`，后续日志、工具响应与审计记录中出现对应明文都会被替换为 `[REDACTED]`。
- **文件权限**：建议将密钥放在独立 `.env` 文件或进程环境变量中，将 `.env` 权限设为 `600`，不要把包含真实地址或密钥的 `config.yaml`、`.env` 提交到版本控制。

---

## YAML 全字段参考

### 1. `server` — MCP 传输与输出设置

整个 `server` 块可省略，省略时全部采用默认值。

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `transport` | `'stdio' \| 'http'` | `'stdio'` | MCP 传输方式。本地托管建议 `stdio`，远程共享服务使用 `http`（Streamable HTTP）。 |
| `host` | `string` | `'127.0.0.1'` | HTTP 监听地址。回环地址包括 `localhost`、`127.*`、`::1`、`[::1]`。 |
| `port` | `integer` | `3000` | HTTP 监听端口，正整数，范围 `1`–`65535`。 |
| `path` | `string` | `'/mcp'` | Streamable HTTP 端点路径，须以单个 `/` 开头且不含 `?`、`#`、空白字符。 |
| `auth_token` | `string`（可选） | 未设置 | HTTP Bearer 鉴权令牌（客户端和 `GET /healthz` 均须携带 `Authorization: Bearer <token>`）。非空白且不含换行。 |
| `allow_remote_http` | `boolean` | `false` | 是否允许绑定非回环地址。当 `transport: http` 且 `host` 非回环地址时，**必须同时设置 `allow_remote_http: true` 和 `auth_token`**，否则拒绝启动。 |
| `stateless` | `boolean` | `true` | Streamable HTTP 是否无状态处理单次请求。无论是否开启，审批单、幂等缓存、审计日志、面板熔断器与终端会话均在进程内共享；设为 `false` 时通过 `mcp-session-id` 请求头维持 MCP 会话。 |
| `max_output_chars` | `integer` | `1800` | 单次工具返回文本的字符上限（正整数）。超限时先转为紧凑 JSON，仍超限则结构化裁剪并附分页提示。 |

> 当 HTTP 模式监听回环地址时，服务端还会校验请求头 `Host`（以及若存在时的 `Origin`）必须指向回环地址，否则返回 `403`，防止 DNS Rebinding 或浏览器跨站调用。

---

### 2. `panels` — 纳管面板列表（必填）

必填数组，**至少包含 1 项**；每台面板的 `id` 必须全局唯一，且最多只能有 1 台面板设置 `default: true`。

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `id` | `string`（必填） | — | 面板唯一标识。必须以字母或数字开头，仅允许字母、数字、下划线（`_`）和连字符（`-`），最长 64 字符。 |
| `name` | `string`（必填） | — | 面板显示名称（如 `生产站点`、`东京节点`），非空字符串。 |
| `url` | `string`（必填） | — | 面板访问根地址，必须是 `http://` 或 `https://`，不能包含内嵌用户名密码、查询参数（`?`）、片段（`#`）或反斜杠（`\`），**不要附加 1Panel 登录安全入口路径**。 |
| `api_key` | `string`（必填） | — | 面板 API 密钥，强烈建议使用 `${ENV_VAR}` 注入。非空白且不含换行。 |
| `key_id` | `string`（可选） | 未设置 | 1Panel v2 独立 API Key 编号（按面板显示填字符串，仅限可见 ASCII 字符，请求时作为 `1Panel-Key-ID` 头发送）。 |
| `signature_version` | `'hmac-sha256' \| 'md5'` | `'md5'` | 默认使用 `md5`，兼容全系列 1Panel v2。v2.6 及以上面板可单独切换为 `hmac-sha256`。显式配置的签名算法不会自动切换。 |
| `api_version` | `'v2' \| 'v1'` | `'v2'` | 面板 API 版本。当前仅完整实现 `v2`；设为 `v1` 会加载占位适配器，所有调用返回 `UNSUPPORTED_VERSION`。 |
| `default` | `boolean` | `false` | 是否作为默认面板。多面板环境下，只读工具未传 `panel_id` 时路由到默认面板；**多面板写操作始终要求显式指定 `panel_id`**。单面板配置无需手动设置即可自动作为默认面板。 |
| `protected` | `boolean` | `false` | 在维护模式下，默认对受保护面板的所有写操作申请审批。管理员模式免审批，生产面板建议单独设置维护或只读上限。 |
| `tags` | `string[]` | `[]` | 分组标签数组（如 `[production, web, hk]`），供批量工具按 `tags` 筛选目标（多标签按“任一匹配”过滤，与 `panel_ids` 同时传入时取交集）。 |
| `timeout_ms` | `integer` | `15000` | 单次 HTTP 请求与终端 WS 握手的超时预算（毫秒，正整数）。 |
| `max_concurrency` | `integer` | `4` | 发往该面板的并发请求信号量上限（正整数）。 |
| `max_permission` | `'readonly' \| 'maintenance' \| 'admin'`（可选） | 未设置（按 `'admin'` 计算） | 单面板权限上限。执行时取 `min(tools.max_permission, panel.max_permission)`；不隐藏 `tools/list` 中的工具，仅在对该面板执行时拦截越权调用。 |
| `tls.reject_unauthorized` | `boolean` | `true` | 是否校验面板 HTTPS 证书与主机名。生产环境务必保持 `true`。 |
| `tls.ca_cert_path` | `string`（可选） | 未设置 | 自签或内网 CA 证书 PEM 文件路径（HTTP API 与终端 WSS 均会加载该证书）。 |
| `ssh_fallback.enabled` | `boolean` | `false` | 单面板 SSH 直连兜底开关。**仅当 `terminal.ssh_fallback_enabled` 与本项同时为 `true` 时**，才允许对远程 SSH 主机启用 `ssh2` 直连兜底。 |
| `ssh_fallback.default_port` | `integer` | `22` | 当面板主机信息未返回端口时的默认 SSH 端口（`1`–`65535`）。 |
| `ssh_fallback.connect_timeout_ms` | `integer` | `10000` | SSH 直连建连超时时间（毫秒，正整数）。 |

---

### 3. `tools` — 全局工具权限与过滤

整个 `tools` 块可省略。

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `max_permission` | `'readonly' \| 'maintenance' \| 'admin'` | `'readonly'` | 默认只读，仅开放 386 个查询工具。维护（Auto Mode）与管理员（Full Access）均开放 861 个工具，含终端和审批。维护模式默认放行常规操作，高危需审批。管理员模式允许所有已启用操作，免审批。数量均为名单过滤前的值。 |
| `enabled_modules` | `string[]`（可选） | 未设置（允许所有模块） | 模块白名单。一旦设置，仅属于所列模块的工具会被启用；**如需使用面板管理、审批、审计或批量工具，请记得把 `panel`、`approval`、`audit`、`batch` 一并列入**。 |
| `disabled_modules` | `string[]`（可选） | 未设置 | 模块黑名单。**黑名单优先级高于白名单**。 |
| `allow_tools` | `string[]`（可选） | 未设置（允许所有工具） | 工具名白名单，支持 glob 通配符（使用 Node.js `path.matchesGlob`，如 `panel_*`、`docker_*`）。 |
| `deny_tools` | `string[]`（可选） | 未设置 | 工具名黑名单，支持 glob 通配符。**黑名单优先级高于白名单**。 |

> 完整可用模块标识包括 60 个生成的 1Panel 业务模块（详见 [1Panel v2 API 覆盖率明细](api-coverage.md) 中的「标识」列，其中 `terminal` 同时包含生成的终端接口与 11 个专用终端工具），以及 4 个服务内置模块：`panel`、`approval`、`audit`、`batch`。

---

### 4. `security` — 审批、幂等与审计

整个 `security` 块及其子块均可省略。

#### `security.approval`

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | 维护模式审批总开关，关闭后也跳过批量和受保护面板审批。只读限制始终有效。 |
| `ttl_seconds` | `integer` | `300` | 审批单有效期（秒）。过期后无法批准或消费。 |
| `require_for_admin_writes` | `boolean` | `true` | 兼容旧 YAML。工具标为 `admin` 不再单独触发审批，此字段不改变风险判定。 |
| `require_for_protected_panels` | `boolean` | `true` | 维护模式下写入任意受保护目标均需审批，包括终端命令。 |
| `require_for_batch_writes` | `boolean` | `false` | 显式开启后，维护模式下所有批量写 API 和批量终端命令均需审批。关闭时仍检查具体接口、命令和目标。 |
| `dangerous_command_patterns` | `string[]` | `[]` | 维护模式下补充内置灾难命令规则，检查 `command`、`input`、`shell`、`script`、`cmd`。正则建议用 YAML 单引号，无效表达式会在启动时被拒绝。 |

批量写入先逐台检查，含只读目标则整批拒绝，含维护目标则整批按维护模式判断，全为管理员则跳过审批。无特定面板的内置工具使用全局模式。

维护模式下，非终端高危和极高危 API（包括批量嵌套调用）、灾难命令和自定义规则命中时均需审批。容器 `restart` 等明确常规动作默认放行。对普通 `rm`、`dd` 等命令，模型按上下文判断，确有风险时在调用顶层传 `require_approval: true` 和可选中文 `risk_reason`。详见[审批条件与命令规则](security.md)。

**升级提示** 旧 YAML 中显式配置的批量审批和正则继续生效。如需默认行为，改为 `require_for_batch_writes: false` 和 `dangerous_command_patterns: []`。原先依靠 `admin` 模式下的审批保护生产环境时，请将全局或生产面板上限改为 `maintenance`。

#### `security.idempotency`

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `ttl_seconds` | `integer` | `60` | 携带 `idempotency_key` 的请求结果缓存时长（秒）。 |

#### `security.audit`

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | 是否写入 JSONL 审计日志并支持 `audit_query` 查询。 |
| `file_path` | `string` | `'./logs/audit.jsonl'` | 审计日志文件路径，自动创建父目录，文件创建权限为 `0600`。 |
| `max_payload_chars` | `integer` | `4096` | 单条审计记录中脱敏后的 `payload` JSON 序列化字符串及 `error` 文本的最大字符数。 |

---

### 5. `terminal` — 终端会话与缓冲设置

整个 `terminal` 块可省略。终端优先连接 v2.6+ 端点并等待 `session` 首帧。仅首次握手返回 HTTP 404 时，服务会改用经典 v2 端点重试一次。经典端点在 WebSocket 握手成功后即可收发数据，不支持持久会话和 `4410` 续租。连接异常中断后，请先核实命令的执行结果。

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `default_cols` | `integer` | `120` | 终端默认列数。 |
| `default_rows` | `integer` | `40` | 终端默认行数。 |
| `default_exec_timeout_ms` | `integer` | `30000` | `terminal_exec` 与 `batch_terminal_exec` 的默认命令超时时间（毫秒）。 |
| `max_sessions_per_panel` | `integer` | `4` | 每台面板同时活跃的终端连接上限（交互会话、一次性命令执行与后台任务共享该配额）。 |
| `session_idle_timeout_ms` | `integer` | `1800000` | 交互会话空闲自动回收时间（毫秒，默认 30 分钟）。后台任务不受交互空闲超时影响。 |
| `ring_buffer_bytes` | `integer` | `262144` | 每个终端会话/任务的环形输出缓冲区容量（字节，默认 256 KiB）。 |
| `revalidate_grace_ms` | `integer` | `30000` | WS 断线重连及 `4410` 续租宽限期（毫秒）。运行时实际宽限期取 `min(30000, revalidate_grace_ms)`。 |
| `ssh_fallback_enabled` | `boolean` | `false` | 全局 SSH 直连兜底开关，需与单面板 `ssh_fallback.enabled` 同时为 `true` 才生效。 |

---

### 6. `batch` — 批量执行默认策略

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `default_max_concurrency` | `integer` | `4` | 单次批量调用默认并行处理的目标数。 |
| `default_continue_on_error` | `boolean` | `true` | 单个目标失败后是否继续执行其余目标。调用时传入 `fail_fast: true` 或 `continue_on_error: false` 可改为遇错即停。 |

---

### 7. `logging` — 服务日志

| 字段 | 类型 | 默认值 | 说明与约束 |
| --- | --- | --- | --- |
| `level` | `'debug' \| 'info' \| 'warn' \| 'error'` | `'info'` | 服务日志输出级别。所有日志均经过脱敏处理，且**只写入标准错误（`stderr`）**，避免污染 `stdio` 模式的 JSON-RPC 通道。 |

---

## 典型场景配置示例

### 场景一：多台独立 1Panel 社区版 + 生产保护 + 自签 CA

以下配置让香港生产面板对每次写入申请审批，新加坡生产面板只读，测试面板免审批并作为默认查询目标。

```yaml
tools:
  max_permission: admin
panels:
  - id: prod-hk
    name: 香港生产节点
    url: https://prod-hk.example.invalid:8090
    api_version: v2
    api_key: "${PROD_HK_API_KEY}"
    key_id: "2"
    signature_version: md5
    default: false
    protected: true
    tags: [production, web, hk]
    max_permission: maintenance
    tls:
      reject_unauthorized: true
      ca_cert_path: /etc/1panel-mcp/prod-ca.pem

  - id: prod-sg
    name: 新加坡生产节点
    url: https://prod-sg.example.invalid:8090
    api_version: v2
    api_key: "${PROD_SG_API_KEY}"
    signature_version: md5
    default: false
    protected: true
    tags: [production, db, sg]
    max_permission: readonly
    tls:
      reject_unauthorized: true

  - id: staging
    name: 预发测试节点
    url: https://staging.example.invalid:8090
    api_version: v2
    api_key: "${STAGING_API_KEY}"
    default: true
    protected: false
    tags: [staging, web]
    max_permission: admin
```

> 在 Docker Compose 中挂载自签 CA 时，在 `docker-compose.yml` 的 `volumes` 下取消注释或新增只读挂载（如 `./prod-ca.pem:/etc/1panel-mcp/prod-ca.pem:ro`），并在 `ca_cert_path` 填写容器内路径 `/etc/1panel-mcp/prod-ca.pem`。

### 场景二：按模块、工具 glob 与权限等级精细启停

#### 1. 日常运维推荐：按模块白名单暴露常用能力，并封禁高危删库/删站工具

```yaml
tools:
  max_permission: admin
  enabled_modules:
    - panel
    - approval
    - audit
    - batch
    - dashboard
    - docker
    - docker_compose
    - website
    - ssl
    - logs
    - terminal
  deny_tools:
    - website_del
    - docker_prune
    - batch_terminal_exec
```

> 使用 `enabled_modules` 白名单时，若希望正常使用面板检查、审批管理与审计查询，请务必包含 `panel`、`approval`、`audit`。若不设置 `enabled_modules`，仅用 `disabled_modules` 屏蔽不需要的模块（如 `[ai, vm]`）更不容易遗漏基础模块。

#### 2. 极简巡检账号：仅允许只读与特定工具模式

```yaml
tools:
  max_permission: readonly
  allow_tools:
    - "panel_*"
    - "audit_query"
    - "batch_health_check"
    - "dashboard_*"
    - "docker_list*"
    - "docker_search*"
    - "docker_stats_*"
    - "website_list"
```
