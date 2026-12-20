# 安全机制与排错指南

1Panel MCP Server 默认遵循**最小权限、显式目标、高危人工审批、全链路脱敏、写操作不盲目重试**的安全设计原则，降低 AI Agent 运维多台生产 VPS 时的误操作与凭据泄露风险。

---

## 一、四档权限模型

全局 `tools.max_permission` 决定工具可见性。未配置模块或工具过滤时，各模式的行为如下。

| 模式 | 可见工具 | 执行规则 |
| --- | ---: | --- |
| `readonly`（默认只读） | 386 | 仅允许 `permission: readonly` 且 `isWrite: false` 的工具。可查终端状态，不能执行命令。批量 API 只能嵌套只读工具。 |
| `manual`（手动批准） | 861 | 查询直接执行，所有写入与显式传入 `require_approval: true` 的请求先审批。 |
| `maintenance`（维护 / Auto Mode） | 861 | 常规操作和安全命令默认放行，高危请求先审批。可使用删除、终端、批量和审批工具。 |
| `admin`（管理员 / Full Access） | 861 | 所有已启用操作免审批，包括灾难命令、批量写入及模型主动申请审批的请求。 |

`enabled_modules`、`disabled_modules`、`allow_tools` 和 `deny_tools` 在所有模式下均有效，黑名单优先。目标面板的生效模式为 `min(tools.max_permission, panel.max_permission ?? 'admin')`，顺序为 `readonly < manual < maintenance < admin`。无目标面板的内置工具使用全局模式。

批量调用先逐台校验。只要有只读目标就拒绝整批写入。其余批次中，含手动批准目标则整批按手动模式处理，否则含维护目标则整批按维护模式判定。全部目标均为管理员模式时直接执行。所有模式均保留显式目标、脱敏、写入零自动重试、幂等和审计机制。

静态标签用于风险分类和审计，手动和维护模式均可调用带 `admin` 标签的工具。完整目录还包括 6 个内置、3 个批量和 11 个终端工具。

| 统计范围 | readonly | manual | maintenance | admin | low | medium | high | critical |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 841 个生成 API | 376 | 0 | 286 | 179 | 376 | 286 | 155 | 24 |
| 全部 861 个工具 | 386 | 2 | 289 | 184 | 389 | 292 | 156 | 24 |

---

## 二、两阶段审批机制

### 1. 触发条件

**手动批准模式**下，所有 `isWrite: true` 的操作均需审批，包括普通 API 写入、终端命令、创建会话、发送输入、启动后台任务和批量写入。即使 `security.approval.enabled: false` 也会先返回“手动批准模式写操作”，并附上命中的灾难命令、高危接口或模型风险说明。只读查询默认直接执行，传 `require_approval: true` 时也要审批。`approval_approve` 和 `approval_reject` 直接处理指定的审批单，不产生递归审批。

**维护模式**下，`security.approval.enabled` 默认为 `true`，命中以下任一条件时先返回审批摘要，用户批准后再执行。设为 `false` 只关闭维护模式的审批。

- **模型判断高危**。对普通 `rm`、`dd`、`chmod`、`chown`、`kill` 等按参数、目标和可恢复性判断。确有风险时传 `require_approval: true`，可用 `risk_reason` 写明中文原因，摘要会展示脱敏后的说明。例如删除生产数据时说明“将永久删除生产业务数据”。
- **命令命中规则**。检查 `command`、`input`、`shell`、`script`、`cmd`。内置规则见下表。自定义 `dangerous_command_patterns` 默认为 `[]`，显式配置的正则仍会独立触发审批。模型传 `false` 无法取消这些规则。
- **高风险非终端 API**。单次或 `batch_api_call` 嵌套的 `high` / `critical` 接口需审批，包括删除、特权配置和自定义脚本。复合接口只检查其声明的 `operation` 或 `operate`。常规动作 `start`、`stop`、`restart`、`reload`、`pause`、`unpause`、`enable` 可按中风险放行。系统重启和关闭防火墙仍需审批。高危接口缺少明确的安全动作时保持原风险，`delete`、`remove`、`kill`、`destroy`、`uninstall`、`purge` 等破坏动作触发审批。
- **可选的批量写入审批**。`require_for_batch_writes` 默认关闭，显式开启后所有批量写 API 和 `batch_terminal_exec` 均需审批。默认情况下，批量执行 `uptime`、`ls`、`df -h` 直接放行。批量调用的审批字段放在顶层。

| 内置规则 | 典型目标或命令 |
| --- | --- |
| 删除根或关键系统目录 | `rm` 明确删除 `/`、`/*` 或根下的 bin、boot、dev、etc、lib、lib64、proc、root、sbin、sys、usr、var 目录及其通配内容 |
| 破坏磁盘 | `mkfs*`、`wipefs`、`fdisk`、`parted`、`blkdiscard`、`shred` 或 `dd` 明确写入 `/dev/sda`、`/dev/nvme0n1` 等裸设备 |
| 关闭或重启主机 | `reboot`、`shutdown`、`poweroff`、`halt`、`init 0/6`、`systemctl reboot/poweroff/halt` |
| 删除或清空数据库对象 | `DROP DATABASE`、`DROP TABLE`、`TRUNCATE TABLE` |
| 下载并执行远程脚本 | `curl` 或 `wget` 通过管道直接送入 `sh` 或 `bash`，包括经 `sudo` 执行 |

命令规则只检查单次请求的文本，无法完整解析 Shell 展开、别名或分次输入。模型仍需评估上下文。旧 YAML 的 `require_for_admin_writes` 可继续保留，权限标签本身不再触发审批。升级时请检查旧的批量开关和正则，显式配置会继续生效。

### 2. 防篡改、有效期与一次性核销

- **参数哈希绑定**：生成审批单时，服务端会将 `toolName`、目标 `panelIds` 以及剔除顶层控制字段（`approval_id`、`idempotency_key`、`confirm_approved`、`require_approval`、`risk_reason`）后的**规范化 JSON（按键递归排序）的 SHA-256 哈希**绑定到审批单 `apr_<12位十六进制>`。重试时哪怕改动了一个嵌套参数、更换了目标面板或换了工具，都会直接拒绝。
- **TTL 过期**：审批单默认有效期 `300` 秒（`security.approval.ttl_seconds`），超时自动转为 `expired` 不可再用。
- **一次性核销**：验证通过后审批单状态立即置为 `consumed`，同一 `approval_id` 严禁重复使用。
- **审批存储位置**：审批单保存在服务进程内存中，服务重启后未消费的审批单会清空（需重新申请）。

### 3. 两种审批确认路径

| 路径 | 操作步骤 | 适用场景 |
| --- | --- | --- |
| **标准两步审批** | 1. （可选）调用 `approval_list_pending` 查看待审批单。<br>2. 用户明确同意后，调用 `approval_approve`（传入 `approval_id`）。<br>3. 携带**完全相同的原业务参数**及 `approval_id` 重试原工具。 | 适合希望把“批准”与“执行”拆分为两条独立审计记录的场景（需 `manual` 及以上权限）。 |
| **微信快捷确认** | 用户明确同意后，直接携带**完全相同的原业务参数**、`approval_id` 与 `confirm_approved: true` 重试原工具。 | 减少微信对话轮次，适合移动端即时运维确认。 |

用户拒绝时，可调用 `approval_reject`（需要 `manual` 及以上权限）立即作废审批单，或等待 TTL 自然过期。

### 4. 微信快捷确认的信任边界（重要）

- **服务端能保证的边界**：参数与目标面板不可篡改、审批单在 TTL 内有效且只能一次性核销、命中审批条件时整批统一核销、默认将每次申请/批准/拒绝/执行均写入脱敏审计日志。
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
  - 批量写操作必须指定 `panel_ids` 或 `tags`，批量终端也可用 `panel_id` 指定单台面板。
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
| `ErrApiConfigKeyInvalid` / `ErrApiConfigKeyExpired` | `api_key`、`key_id` 或 `signature_version` 与面板不一致，或密钥已到期。 | 核对环境变量中的 `api_key`；若使用的是 1Panel v2 独立 API Key，确认填写了对应的字符串 `key_id`；确认签名版本（默认 `md5` 兼容全系列 1Panel v2，v2.6 及以上可选 `hmac-sha256`）；若密钥过期则在面板重新生成。 |
| `ErrApiConfigDisable` | 调用了面板明确禁止 API Key 访问的接口（如 Session-Only 接口）。 | 该类操作仅允许在 1Panel Web 控制台登录后执行。 |
| 面板 TLS / CA 证书报错（`INVALID_CA` 或证书校验失败） | 使用自签证书但未配置 `tls.ca_cert_path`，或证书 CN/SAN 与 `panels[].url` 域名不匹配，或容器内无文件读取权限。 | 将根 CA PEM 只读挂载进容器，在 `panels[].tls.ca_cert_path` 填写容器内路径，确保 `node` 用户可读；保持 `reject_unauthorized: true`。 |
| 本机终端（`mode: "local"`）无法连接 | 1Panel 的本机终端实际由 Agent 通过本机 SSH 连接宿主机的 `sshd` 服务。 | 检查目标 VPS 本机 `sshd` 是否正常运行、监听端口是否与 1Panel「主机 → 终端」本机连接配置一致，以及认证方式是否可用。 |
| WS 被拒 `403`（`ORIGIN`）或 WS 60 秒后断开（`4410` / `4404` / `4409`） | 1Panel v2 会拒绝带跨域 `Origin` / `Sec-Fetch-Site` 头的 WS 握手；另外 1Panel v2.6+ 持久化终端每约 60 秒会发送 `4410` 关闭码要求客户端用新签名续租。 | 本服务端发出的 WS 握手已自动剔除 `Origin`/`Sec-Fetch-Site` 头；若前置反向代理（Nginx/Caddy）自行注入了 `Origin` 或拦截了 WebSocket 升级头（`Upgrade`/`Connection`），请修正反代配置。正常收到 `4410` 时服务端会在 `min(30000, revalidate_grace_ms)` 宽限期内自动携带 `session` 与 `terminalRevalidate=1` 使用新时间戳无损续租并缓冲排队输入。若收到 `4404` 表示远端会话已过期或不存在，收到 `4409` 表示会话已被其他客户端抢占，均需重新打开会话。 |
| SSH 兜底未触发或报未启用 | SSH 直连兜底默认关闭，且仅对 `mode: "ssh"` 在首次 WS 代理不可达（或显式 `transport: "ssh"`）时生效；不绕过 TLS/鉴权错误，也不支持免密（`passwordless`）或未保存凭据的主机。 | 确认同时开启了全局 `terminal.ssh_fallback_enabled: true` 与目标面板 `panels[].ssh_fallback.enabled: true`，且该主机在 1Panel 中已勾选保存凭据（密码或私钥）。 |
