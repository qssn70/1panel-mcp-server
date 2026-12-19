# 1Panel MCP Server

面向 **1Panel v2 社区版** 的 Model Context Protocol（MCP）服务端，支持在一个统一实例中同时纳管多台独立部署的 1Panel 服务器，并针对 **Hermes Agent + 微信** 等移动端对话式运维场景在工具检索、输出长度控制、安全审批与终端会话保持方面做了深度优化。

---

## 核心特性

- **全量 1Panel v2 工具覆盖（共 861 个 MCP 工具）**
  - **841 个自动生成的 1Panel v2 API 工具**：基于 1Panel v2.6.1 上游规范覆盖 60 个业务模块，可用 HTTP 接口生成率 100%（841/841），可用 API 覆盖率 100%（844/844，含 3 个终端 WS 接管接口）。
  - **11 个专用终端与 SSH 工具**：覆盖本机终端、面板保存的远程 SSH 主机、普通容器与应用终端（数据库、Redis、Ollama），支持一次性执行、交互会话与长耗时后台任务。
  - **3 个跨面板批量调度工具**：支持按 `panel_id`、`panel_ids`、`tags` 或单面板 `host_ids` 并发巡检、批量调接口与批量执行终端命令。
  - **6 个内置管理与安全工具**：面板清单、连通性与鉴权健康检查、待审批列表、审批批准/拒绝、脱敏审计日志查询。
- **多套独立 1Panel 社区版统一纳管**
  - 无需 1Panel 企业版多节点功能，在单一配置中声明多台独立的 1Panel 社区版 VPS，每台独立配置认证密钥、签名版本、并发上限、熔断器、受保护标记（`protected`）、标签（`tags`）、单面板权限上限与自定义 CA 证书。
  - 多面板环境下强制写操作显式传入 `panel_id`（批量写操作必须显式传入 `panel_ids` 或 `tags`），防止跨服务器误操作。
- **免改上游源码复用 SSH 与 WS `4410` 无损续租**
  - 终端默认走 1Panel 原生 WebSocket 持久化会话（`terminalPersistent=true`），自动处理 1Panel v2 每 60 秒触发的 `4410` 鉴权重验证（携带 `session` 与 `terminalRevalidate=1` 使用新时间戳签名无损重连，宽限期内输入自动排队缓冲）。
  - 仅在首次建立远程 SSH 终端且面板 WS 代理不可达（或显式指定 `transport: "ssh"`）时，按双重显式开关复用 1Panel 已保存主机凭据通过 `ssh2` 直连兜底，不绕过 TLS 或鉴权失败。
- **Hermes 原生 Tool Search 深度优化**
  - 全部 861 个工具名长度均控制在 40 字符以内、不带冗余 `1panel_` 前缀，面向用户展示精简简体中文摘要，同时在 `_meta["anthropic/searchHint"]` 注入英文词元与运维同义词，兼顾中文可读性与 Hermes ASCII 分词检索命中率。
- **微信友好输出与多层安全防护**
  - 默认单次工具输出上限 `1800` 字符，超限时自动紧凑序列化或保持合法 JSON 结构裁剪并提示分页/缩小查询范围。
  - 内置三级权限控制（`readonly` / `maintenance` / `admin`）、两阶段高危审批（参数 SHA-256 哈希防篡改、TTL 过期、一次性核销）、幂等防重放（`idempotency_key`）、写操作禁止自动重试、全链路敏感信息脱敏与 JSONL 审计日志。
- **双传输与多架构容器部署**
  - 原生支持 `stdio`（本地子进程模式）与 `Streamable HTTP`（远程中心服务模式，内置 Bearer Token 鉴权、非回环保护与 `/healthz` 健康检查）。
  - 提供多阶段 Alpine `Dockerfile`、`docker-compose.yml` 与基于 Docker Buildx 的 `linux/amd64` + `linux/arm64` 多架构构建脚本。

---

## 系统架构

```mermaid
flowchart LR
    U["运维人员（微信 / CLI）"] --> H["Hermes Agent（MCP 客户端 + Tool Search）"]
    H -->|"stdio 或 Streamable HTTP + Bearer"| D

    subgraph S["1Panel MCP Server"]
        D["ToolDispatcher（Schema 校验 / 权限 / 审批 / 幂等 / 审计 / 脱敏裁剪）"]
        G["841 生成 API 工具 + 6 内置工具 + 3 批量工具"]
        T["11 终端工具（WS 4410 续租 / 环形缓冲 / SSH 兜底）"]
        M["MultiPanelManager（签名 / 并发限流 / 熔断器 / TLS）"]
        D --> G --> M
        D --> T --> M
    end

    M -->|"HTTPS / WSS（API Key 签名）"| P1["1Panel v2 社区版（生产 VPS）"]
    M -->|"HTTPS / WSS（API Key 签名）"| P2["1Panel v2 社区版（测试 VPS）"]
    T -.->|"可选 SSH 兜底（需双重显式开启）"| SSH["目标 SSH 主机"]
```

---

## 快速开始

### 环境要求

- **本地运行**：Node.js `>= 22.0.0`、pnpm `11.7.0`
- **容器运行**：Docker Engine + Docker Compose v2（多架构导出/推送另需 Docker Buildx）
- **目标面板**：1Panel v2（需在各面板「面板设置 → API 接口」中开启 API、创建密钥，并将 MCP Server 出口 IP 加入白名单）

### 1. 准备配置与密钥

复制示例配置文件并替换为你的 1Panel v2 地址（不要填写面板登录安全入口路径）：

```sh
cp config.example.yaml config.yaml
```

通过环境变量提供密钥，不要将明文写入 `config.yaml` 或提交到仓库：

```sh
export PANEL_API_KEY="你的生产面板API密钥"
export STAGING_API_KEY="你的测试面板API密钥"
# 仅使用 HTTP 模式时需要独立的高强度随机令牌
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
```

> 仅使用本地 `stdio` 模式时，可从 `config.yaml` 中删除 `server.auth_token` 并将 `server.allow_remote_http` 设为 `false`。

### 2. 本地构建、校验与启动

```sh
pnpm install --frozen-lockfile
pnpm build

# 仅校验配置语法、字段与环境变量引用，不会连接面板，脱敏摘要输出到 stderr
node dist/index.js --config config.yaml --check-config

# 以默认 stdio 模式启动（适用于 Hermes 本地子进程托管）
node dist/index.js --config config.yaml

# 以 Streamable HTTP 模式启动（监听本机回环 127.0.0.1:3000/mcp）
node dist/index.js --config config.yaml --transport http --host 127.0.0.1 --port 3000
```

### 3. CLI 参数一览

可执行入口为 `node dist/index.js`（或安装后的 `1panel-mcp-server`）：

| 参数 | 说明 |
| --- | --- |
| `--config <路径>` | 指定 YAML 配置文件路径。未指定时按顺序读取环境变量 `ONEPANEL_MCP_CONFIG`，最后回退到工作目录下的 `config.yaml`。 |
| `--transport stdio\|http` | 覆盖配置文件中的 `server.transport`。 |
| `--host <地址>` | 覆盖配置文件中的 `server.host`（合并后再执行非回环安全校验）。 |
| `--port <端口>` | 覆盖配置文件中的 `server.port`（取值范围 `1`–`65535`）。 |
| `--check-config` | 仅加载并校验配置，向标准错误输出脱敏摘要后退出，不启动服务也不连接面板。 |
| `--help`, `-h` | 显示命令行帮助信息。 |
| `--version`, `-v` | 显示当前版本号（`0.1.0`）。 |

### 4. Docker Compose 启动

1. 在仓库根目录准备好 `config.yaml`（确保 `server.allow_remote_http: true` 且配置了 `server.auth_token: "${MCP_AUTH_TOKEN}"`，并保证容器内 `node` 用户对文件可读）。
2. 在同目录创建 `.env` 文件并收紧权限（`chmod 600 .env`）：

```dotenv
MCP_AUTH_TOKEN=替换为高强度随机令牌
PANEL_API_KEY=替换为生产面板API密钥
STAGING_API_KEY=替换为测试面板API密钥
```

3. 构建并启动服务：

```sh
docker compose up -d --build
docker compose ps
```

默认配置将服务仅暴露在宿主机的 `127.0.0.1:3000`（MCP 端点 `http://127.0.0.1:3000/mcp`，健康检查端点 `http://127.0.0.1:3000/healthz`），审计日志通过命名卷 `audit-logs` 持久化至容器内 `/app/logs/audit.jsonl`。如需远程接入，请在宿主机前置受保护的 HTTPS 反向代理。

### 5. 多架构镜像构建（`linux/amd64` + `linux/arm64`）

仓库提供 `scripts/build-multiarch.sh` 封装 Docker Buildx 构建流程：

```sh
# 首次构建多架构前，确保已启用支持多平台与 OCI 导出的 Buildx 构建器
docker buildx create --driver docker-container --use --bootstrap

# 默认：同时构建 linux/amd64 与 linux/arm64，导出为仓库根目录下的 1panel-mcp-server.oci.tar（不推送）
scripts/build-multiarch.sh

# 仅构建当前宿主机架构并直接载入本地 Docker 镜像库
scripts/build-multiarch.sh --tag 1panel-mcp-server:local --load

# 构建双架构清单并推送至镜像仓库（需提前 docker login 且显式指定 --tag）
scripts/build-multiarch.sh --tag registry.example.com/team/1panel-mcp:0.1.0 --push
```

---

## 文档导航

| 文档 | 内容说明 |
| --- | --- |
| [配置参考](docs/configuration.md) | YAML 全字段定义、类型与默认值、`${ENV_VAR}` 注入规则、多台独立社区版面板与工具权限/模块精细控制、CLI 覆盖说明。 |
| [Hermes Agent 与微信运维指南](docs/hermes-weixin-guide.md) | `stdio` 与 `Streamable HTTP` 接入配置、并发参数要求、Hermes 原生 Tool Search 适配原理与微信日常运维对话示例。 |
| [安全机制与排错指南](docs/security.md) | 三级权限模型、高危两阶段审批与微信快捷确认边界、敏感信息脱敏、幂等防重放、跨服保护及 1Panel v2 常见报错排查。 |
| [API 同步与覆盖率维护](docs/api-sync-and-coverage.md) | 从 1Panel 上游 `docs.go` 或运行时 Swagger 拉取、变更对比、代码生成与覆盖率报告解读，以及 `overlay.yaml` / `i18n-zh.yaml` 维护规范。 |
| [1Panel v2 API 覆盖率明细](docs/api-coverage.md) | 自动生成的 60 个模块、850 个上游操作覆盖情况、特殊请求映射清单与权限/风险分布统计。 |

---

## 未实现与尚未经真实环境验证的功能

为便于部署前准确评估风险，现行版本的边界与验证状态如实说明如下：

### 未实现 / 显式排除项

1. **1Panel v1 适配器尚未实现**：配置校验允许 `api_version: v1` 作为预留占位，但运行时 `V1Adapter` 会拒绝所有请求并返回 `UNSUPPORTED_VERSION`（当前版本仅完整支持 **1Panel v2**）。
2. **3 个 1Panel 仅登录会话（Session-Only）接口已排除**：以下接口在上游拒绝 API Key 调用，未生成通用 MCP 工具：
   - `POST /core/auth/api/generate`（生成或重置旧版密钥）
   - `POST /core/auth/api/update`（更新旧版密钥配置）
   - `POST /core/auth/api/keys/reveal`（查看独立密钥明文）
3. **3 个非终端 WebSocket 代理接口暂不支持**：未生成通用工具，也未提供专用工具接管：
   - `GET /process/ws`（进程实时流）
   - `GET /vms/console/ws`（虚拟机控制台流）
   - `GET /core/script/run`（脚本实时终端流）

### 尚未经实机环境验证项

当前仓库的全部自动化测试（12 个测试文件、107/107 用例通过，可通过 `pnpm test` 复现）均在**本地高保真 Mock 与回环网络环境**下完成，覆盖 MCP 协议、1Panel v2 API 签名与熔断、WS `4410` 续租、SSH 兜底、审批、幂等与 CLI 行为。以下真实环境尚未完成端到端实测，首次生产上线前建议先在测试面板充分验证：

- 真实部署的 **1Panel v2 服务器**（包括各业务接口实际响应结构、特殊文件上传/下载映射、本机/SSH/容器/应用终端 WS `4410` 续租与 SSH 兜底）；
- 真实 **Hermes Agent + 微信渠道** 线上对话、原生 Tool Search 检索效果与并发工具调用表现；
- 真实 **Docker Buildx 双架构（`linux/amd64` + `linux/arm64`）守护进程** 中的多平台镜像构建、导出与容器内运行。
