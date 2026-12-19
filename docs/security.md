# 安全机制与排错指南

1Panel MCP Server 默认遵循**最小权限、显式目标、高危人工审批、全链路脱敏、写操作不盲目重试**的安全设计原则，降低 AI Agent 运维多台生产 VPS 时的误操作与凭据泄露风险。

---

## 一、三级权限模型

所有 862 个工具均标注了明确的权限等级（从低到高）：`readonly` < `maintenance` < `admin`。

| 权限等级 | 定位 | 典型工具范围 |
| --- | --- | --- |
| `readonly`（默认） | 只读查询与诊断 | 376 个只读 API 工具（如概览、列表、日志查询、状态监控）、`panel_list`、`panel_health_check`、`approval_list_pending`、`audit_query`、`batch_health_check`、`terminal_session_read`、`terminal_session_list`、`terminal_task_status`、`terminal_ssh_hosts`。 |
| `maintenance` | 常规运维启停与控制 | 27 个维护类 API 工具（如网站启停 `website_operate`、SSL 续签、备份/同步等）、`batch_api_call`（基础等级；若嵌套调用 `admin` 接口会动态升级为 `admin`）、`approval_reject`、`terminal_session_resize`、`terminal_session_close`、`terminal_task_cancel`。 |
| `admin` | 变更配置、删除与终端执行 | 439 个管理类 API 工具（创建/修改/删除资源、容器操作 `docker_operate`、防火墙/SSH/认证/磁盘管理等）、`terminal_exec`、`terminal_session_open`、`terminal_session_send`、`terminal_task_start`、`batch_terminal_exec`、`approval_approve`。 |

> 上述 API 分布来自 `src/generated/coverage-summary.json`（376 + 27 + 439 = 842 个生成工具），加上 6 个内置工具、3 个批量工具与 11 个终端工具，合计 862 个工具。

### 全局权限与单面板权限组合

- **全局可见性**：`tools.max_permission` 默认值为 `readonly`，决定哪些工具会出现在 `tools/list` 中，同时配合 `enabled_modules` / `disabled_modules` / `allow_tools` / `deny_tools` 做进一步裁剪（黑名单永远优先于白名单）。
- **单面板执行上限**：每台面板可单独配置 `panels[].max_permission`（未设置时按 `admin` 计算）。实际执行时取二者较低值：`min(tools.max_permission, panel.max_permission)`。
- **最小权限建议**：
  - 初次接入先保持全局 `readonly`，跑通面板连通性、巡检与 Tool Search 后再按需提升。
  - 生产面板建议设置 `protected: true`，并按实际需求把生产面板的 `max_permission` 限制在 `readonly` 或 `maintenance`，仅在测试面板开放 `admin`。
  - 注意：`approval_approve` 工具本身需要 `admin` 权限才会暴露。若全局仅开放到 `maintenance` 但需要对受保护面板执行 `maintenance` 级写操作，可使用快捷审批路径（在原工具重试时传 `approval_id` + `confirm_approved: true`），无需调用 `approval_approve`。

---

## 二、高风险操作两阶段审批机制

### 1. 触发条件

在分发器执行工具前，满足以下**任一条件**且 `security.approval.enabled: true` 时（其中条件 1 无条件强制生效），不会立即执行，而是先生成一条待审批记录并返回审批摘要：

1. **批量写操作（无条件强制）**：`batch_terminal_exec` 或嵌套调用写接口的 `batch_api_call`。即使将 `security.approval.enabled` 或 `require_for_batch_writes` 设为 `false`，分发器依然强制要求审批。
2. **写入受保护面板**：`require_for_protected_panels: true` 且为写操作，且目标中至少包含一台 `protected: true` 的面板。
3. **管理员级写操作**：`require_for_admin_writes: true` 且为 `admin` 权限的写操作。
4. **高危 / 极高危工具**：工具风险等级为 `high` 或 `critical`。
5. **命中高危命令规则**：参数中的 `command` 或 `input` 命中以下任意规则：
   - **内置 6 类规则**（不可关闭）：
     - 递归或强制删除文件（`rm` 带 `-r` / `-f` / `--recursive` / `--force`）
     - 格式化或覆盖磁盘数据（`mkfs`、`wipefs`、`dd`、`fdisk`、`shred`、`blkdiscard`）
     - 关闭或重启主机（`reboot`、`shutdown`、`poweroff`、`halt`、`init 0/6`、`systemctl reboot/poweroff`）
     - 删除或清空数据库对象（`drop` / `truncate` `table` / `database`）
     - 下载并直接运行远程脚本（`curl` / `wget` 管道送入 `sh` / `bash` / `sudo sh`）
     - 递归修改文件权限（`chmod -R` / `chown -R`）
   - **自定义规则**：`security.approval.dangerous_command_patterns` 中配置的正则表达式。

### 2. 防篡改、有效期与一次性核销

- **参数哈希绑定**：生成审批单时，服务端会将 `toolName`、目标 `panelIds` 以及剔除顶层控制字段（`approval_id`、`idempotency_key`、`confirm_approved`）后的**规范化 JSON（按键递归排序）的 SHA-256 哈希**绑定到审批单 `apr_<12位十六进制>`。重试时哪怕改动了一个嵌套参数、更换了目标面板或换了工具，都会直接拒绝。
- **TTL 过期**：审批单默认有效期 `300` 秒（`security.approval.ttl_seconds`），超时自动转为 `expired` 不可再用。
- **一次性核销**：验证通过后审批单状态立即置为 `consumed`，同一 `approval_id` 严禁重复使用。
- **审批存储位置**：审批单保存在服务进程内存中，服务重启后未消费的审批单会清空（需重新申请）。

### 3. 两种审批确认路径

| 路径 | 操作步骤 | 适用场景 |
| --- | --- | --- |
| **标准两步审批** | 1. （可选）调用 `approval_list_pending` 查看待审批单。<br>2. 用户明确同意后，调用 `approval_approve`（传入 `approval_id`）。<br>3. 携带**完全相同的原业务参数**及 `approval_id` 重试原工具。 | 适合全局具备 `admin` 权限、希望把“批准”与“执行”拆分为两条独立审计记录的场景。 |
| **微信快捷确认** | 用户明确同意后，直接携带**完全相同的原业务参数**、`approval_id` 与 `confirm_approved: true` 重试原工具。 | 减少微信对话轮次；也适用于全局权限为 `maintenance`（未暴露 `approval_approve`）时确认受保护面板的维护写入。 |

用户拒绝时，可调用 `approval_reject`（需要 `maintenance` 权限）立即作废审批单，或等待 TTL 自然过期。

### 4. 微信快捷确认的信任边界（重要）

- **服务端能保证的边界**：参数与目标面板不可篡改、审批单在 TTL 内有效且只能一次性核销、批量写操作无法绕过审批、每次申请/批准/拒绝/执行均写入脱敏审计日志。
- **服务端无法独立验证的边界**：MCP 协议本身不感知微信群聊/私聊的发送者身份，也不直接展示独立审批按钮。无论是 `approval_approve` 还是 `confirm_approved: true`，本质上都依赖 **Hermes Agent 严格遵守系统指令（禁止未经用户明确回复擅自批准）** 以及 **微信渠道侧的白名单/鉴权机制**（仅允许受信任运维本人向 Agent 下达指令，防止群聊中其他成员或外部提示词注入诱导模型自行批准）。
- **建议**：若接入多人可见渠道，务必在渠道层限制仅授权管理员账号可触发运维 Agent，并对生产面板收紧 `max_permission` 或通过 `deny_tools` 封禁不可逆删除类工具。

---

## 三、敏感信息脱敏与数据保护

服务端通过 `Redactor`、终端行级清洗与下载安全过滤实现全链路脱敏：

1. **动态注册配置密钥**：配置加载成功后，所有面板的 `api_key` 与 `server.auth_token` 会自动注册为精确匹配词，按长度降序在所有文本与对象中替换为 `[REDACTED]`。
2. **结构化与模式匹配脱敏**：
   - PEM 私钥块（`-----BEGIN ... PRIVATE KEY-----` 至 `-----END ... PRIVATE KEY-----`，终端流中支持跨帧、跨页状态跟踪，避免私钥分片泄露）。
   - HTTP `Bearer <token>` 凭据。
   - 对象键名脱敏：键名归一化（去非字母数字、转小写）后包含 `password`、`passwd`、`privatekey`、`passphrase`、`apikey`、`secret`、`token`、`authorization`、`accesskey`、`cookie`、`entrancecode` 的字段值一律替换为 `[REDACTED]`。
   - 终端文本行内常见的 `password=...`、`api_key:...`、`token=...` 等键值对同样在写入环形缓冲区前先行脱敏。
3. **SSH 主机查询脱敏**：`terminal_ssh_hosts` 仅提取并返回连接概要字段（`id`、`name`、`addr`、`port`、`user`、`authMode`、`groupID`、`groupBelong`），绝不向模型暴露密码、私钥或 Passphrase。
4. **文件上传与下载保护**：
   - 审计日志中自动将 `file_base64`、`file`、`privateKeyFile`、`certificateFile` 替换为 `[已省略文件]`，不落盘文件内容。
   - 下载接口返回二进制文件时，仅尝试按严格 UTF-8（且不含空字节）解码并对文本/JSON 内容执行脱敏；若为二进制文件，则省略原始字节，仅返回 `{ filename, contentType, size, message: "二进制内容已省略" }`。
5. **审计日志与运行日志**：
   - 审计日志文件默认位于 `./logs/audit.jsonl`（权限 `0600`），每条记录包含 `timestamp`、`requestId`、`toolName`、`panelIds`、`permission`、`riskLevel`、`isWrite`、`approvalId`、`outcome`（`success` / `error` / `denied` / `pending` / `unknown`）、`durationMs`、`payload`、`error`，落盘与 `audit_query` 查询时均经过脱敏与长度截断（`max_payload_chars` 默认 `4096`）。
   - 服务运行日志经脱敏后仅写入 `stderr`。

---

## 四、防重复执行与防跨服务器误操作

### 1. 幂等性与防重放（`idempotency_key`）

- **显式幂等键**：所有写操作与受门禁工具均自动支持顶层参数 `idempotency_key`。在同一 TTL 窗口（`security.idempotency.ttl_seconds`，默认 60 秒）内，携带相同 `idempotency_key` 且工具、目标面板与业务参数哈希一致的重复请求会直接命中缓存，返回 `命中幂等缓存，未重复执行。`；若复用同一个 `idempotency_key` 但修改了业务参数，则直接报错拒绝。
- **并发防重入**：即使未传 `idempotency_key`，完全相同的写操作在执行中（in-flight）再次提交也会被拒绝（`相同写操作正在执行中，请勿重复提交`）。
- **审批顺序保护**：并发占位在审批核销之前完成，未通过审批门禁抛出的错误不会写入幂等结果缓存。

### 2. 写操作禁止自动重试与不确定结果标记

- **只读重试**：仅对只读 `GET` 请求在遇到瞬断（如 `ECONNRESET`、`ETIMEDOUT`）或 HTTP `502`/`503`/`504` 时最多自动重试 2 次（指数退避 100 ms、200 ms）。
- **写入零自动重试**：任何写操作（`isWrite: true`）绝不自动重试。当写操作遭遇超时、断连、5xx、取消或响应异常时，结果标记 `resultUnknown: true`、审计结果记为 `unknown`，并明确提示：`结果未知，请先核实状态，勿直接重试。`

### 3. 防跨服务器误操作与网络隔离

- **多面板强制显式目标**：
  - 配置 2 台及以上面板时，单面板写操作未传 `panel_id` 会直接拒绝，并列出可选面板 ID 与名称。
  - 批量写操作未传 `panel_ids` 且未传 `tags` 会直接拒绝。
  - `panel_ids` 中只要包含任意一个不存在的面板 ID，整批操作立即拒绝；`panel_id` 不可与 `panel_ids`/`tags` 混用；`host_ids` 仅允许配合单个面板使用。
- **单面板熔断器**：每台面板独立维护熔断器（默认连续 3 次网络/超时/5xx 失败即进入 `open` 熔断状态 30 秒，冷却后 `half_open` 允许单次探测恢复），单台 VPS 故障不影响其他 VPS 运维。
- **HTTP 传输安全**：
  - 监听回环地址时校验 `Host` 与 `Origin` 必须同为回环地址（拒绝非回环请求并返回 `403`）。
  - 监听非回环地址时强制要求同时开启 `allow_remote_http: true` 并配置 `auth_token`，Bearer 校验采用 SHA-256 摘要后的常量时间比较（`timingSafeEqual`）。

---

## 五、1Panel v2 常见问题排错

可先调用内置工具 `panel_health_check`（或 `batch_health_check`）快速定位问题，服务端内置了 1Panel v2 常见错误码诊断：

| 错误码 / 现象 | 常见原因 | 排查与解决方法 |
| --- | --- | --- |
| `ErrApiConfigIPInvalid`（IP 不在白名单） | 1Panel v2 要求 API 白名单明确包含调用方 IP；**白名单为空时默认拒绝所有请求**，或宿主机走 IPv6/NAT 导致出口 IP 与预期不符。 | 登录目标 1Panel「面板设置 → API 接口」，将 MCP Server 实际出口 IP（若容器经宿主机 NAT 出网则填宿主机公网/内网出口 IP）加入白名单。 |
| `ErrApiConfigKeyTimeInvalid`（API 时间戳错误） | MCP Server 与目标 1Panel 服务器系统时间偏差过大，超出面板配置的 `ApiKeyValidityTime` 有效期窗口。 | 在 MCP Server 宿主机与各 VPS 上检查系统时间并启用 NTP 同步（如 `chrony` / `systemd-timesyncd`），确认 `date -u` 误差在几秒以内，并检查面板 API 有效期设置。 |
| `ErrApiConfigStatus`（API 接口禁止访问） | 目标面板未开启 API 接口功能。 | 登录目标 1Panel「面板设置 → API 接口」，开启 API 接口开关并保存。 |
| `ErrApiConfigKeyInvalid` / `ErrApiConfigKeyExpired` | `api_key`、`key_id` 或 `signature_version` 与面板不一致，或密钥已到期。 | 核对环境变量中的 `api_key`；若使用的是 1Panel v2 独立 API Key，确认填写了对应的字符串 `key_id`；确认签名版本（默认 `hmac-sha256`，旧密钥如需兼容再改为 `md5`）；若密钥过期则在面板重新生成。 |
| `ErrApiConfigDisable` | 调用了面板明确禁止 API Key 访问的接口（如 Session-Only 接口）。 | 该类操作仅允许在 1Panel Web 控制台登录后执行。 |
| 面板 TLS / CA 证书报错（`INVALID_CA` 或证书校验失败） | 使用自签证书但未配置 `tls.ca_cert_path`，或证书 CN/SAN 与 `panels[].url` 域名不匹配，或容器内无文件读取权限。 | 将根 CA PEM 只读挂载进容器，在 `panels[].tls.ca_cert_path` 填写容器内路径，确保 `node` 用户可读；保持 `reject_unauthorized: true`。 |
| 本机终端（`mode: "local"`）无法连接 | 1Panel 的本机终端实际由 Agent 通过本机 SSH 连接宿主机的 `sshd` 服务。 | 检查目标 VPS 本机 `sshd` 是否正常运行、监听端口是否与 1Panel「主机 → 终端」本机连接配置一致，以及认证方式是否可用。 |
| WS 被拒 `403`（`ORIGIN`）或 WS 60 秒后断开（`4410` / `4404` / `4409`） | 1Panel v2 会拒绝带跨域 `Origin` / `Sec-Fetch-Site` 头的 WS 握手；另外 1Panel v2 持久化终端每约 60 秒会发送 `4410` 关闭码要求客户端用新签名续租。 | 本服务端发出的 WS 握手已自动剔除 `Origin`/`Sec-Fetch-Site` 头；若前置反向代理（Nginx/Caddy）自行注入了 `Origin` 或拦截了 WebSocket 升级头（`Upgrade`/`Connection`），请修正反代配置。正常收到 `4410` 时服务端会在 `min(30000, revalidate_grace_ms)` 宽限期内自动携带 `session` 与 `terminalRevalidate=1` 使用新时间戳无损续租并缓冲排队输入。若收到 `4404` 表示远端会话已过期或不存在，收到 `4409` 表示会话已被其他客户端抢占，均需重新打开会话。 |
| SSH 兜底未触发或报未启用 | SSH 直连兜底默认关闭，且仅对 `mode: "ssh"` 在首次 WS 代理不可达（或显式 `transport: "ssh"`）时生效；不绕过 TLS/鉴权错误，也不支持免密（`passwordless`）或未保存凭据的主机。 | 确认同时开启了全局 `terminal.ssh_fallback_enabled: true` 与目标面板 `panels[].ssh_fallback.enabled: true`，且该主机在 1Panel 中已勾选保存凭据（密码或私钥）。 |
