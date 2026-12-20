# 1Panel MCP Server

[![CI](https://github.com/qssn70/1panel-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/qssn70/1panel-mcp-server/actions/workflows/ci.yml)
[![Docker](https://github.com/qssn70/1panel-mcp-server/actions/workflows/docker.yml/badge.svg)](https://github.com/qssn70/1panel-mcp-server/actions/workflows/docker.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](package.json)
[![1Panel v2.6.1](https://img.shields.io/badge/1Panel-v2.6.1-005eeb.svg)](specs/upstream/manifest.json)
[![MCP Tools: 861](https://img.shields.io/badge/MCP%20Tools-861-7c3aed.svg)](docs/api-coverage.md)

独立的、全功能的 **1Panel v2** Model Context Protocol（MCP）服务端：在一个统一实例中纳管多台独立部署的 1Panel 社区版服务器，提供 **861 个 MCP 工具**、WS `4410` 无损续租终端、可选 SSH 复用与跨面板批量调度，并针对 **Hermes Agent + 微信** 移动端对话式运维场景完成深度适配。

---

## 为什么选择本项目

官方 [1Panel-dev/mcp-1panel](https://github.com/1Panel-dev/mcp-1panel) 适合面向单台面板执行常见基础操作；当你需要用 AI Agent 统一管理**多台独立部署的 1Panel 社区版 VPS**、调用完整 v2 接口、执行交互/后台终端并施加生产级安全门禁时，本项目的差异化能力如下：

| 对比维度 | 1Panel MCP Server（本项目） | 官方 `1Panel-dev/mcp-1panel` |
| --- | --- | --- |
| **多台独立社区版管理** | 原生支持单实例同时纳管多台独立 1Panel 社区版，按面板独立配置密钥、签名版本、并发上限、熔断器、标签（`tags`）、单面板权限上限与自定义 CA | 面向单台 1Panel 实例配置 |
| **API 与工具覆盖率** | **861 个 MCP 工具**：基于 1Panel v2.6.1 规范自动生成 **841/841（100%）** 可用 HTTP API 工具（60 个模块），另含 11 个终端工具、3 个批量工具与 6 个内置管理安全工具 | 精选约 21 个常用基础工具（网站、容器、数据库、证书等核心操作） |
| **终端与 WS `4410` 续租** | 11 个专用终端工具，支持本机、面板保存的 SSH 主机、普通容器与应用终端（数据库/Redis/Ollama），支持交互会话与长耗时后台任务，自动处理每 60 秒 WS `4410` 鉴权无损续租 | 无专用交互终端与后台任务会话管理 |
| **SSH 复用兜底** | 无需改动 1Panel 上游源码，在全局与面板双重显式开启时复用 1Panel 已保存主机凭据通过 `ssh2` 直连兜底，且绝不向模型暴露密码/私钥 | 无 |
| **跨面板批量运维** | 内置 `batch_health_check`、`batch_api_call`、`batch_terminal_exec`，支持按 `panel_id`、`panel_ids`、`tags` 或单面板 `host_ids` 并发调度 | 无 |
| **安全治理、两阶段审批与脱敏** | 四档权限（`readonly`/`manual`/`maintenance`/`admin`）、两阶段审批（参数 SHA-256 哈希防篡改、TTL 过期、一次性核销）、幂等防重放、写操作禁止自动重试、多面板强制显式目标、全链路脱敏与 JSONL 审计日志 | 基础 API 密钥调用转发 |
| **Hermes Tool Search 与移动端优化** | 全部工具名 `<= 40` 字符且无冗余 `1panel_` 前缀，提供简体中文摘要 + `_meta["anthropic/searchHint"]` 英文运维同义词，默认 `1800` 字符微信友好结构化裁剪 | 通用英文工具描述，无针对 Tool Search 与 IM 屏宽的专项优化 |

---

## 核心特性与架构

- **全量 1Panel v2 工具集（861 个工具）**：841 个代码生成的业务 API 工具（可用 HTTP 接口生成率 100%，可用 API 覆盖率 100% 含 3 个终端 WS 接管接口）+ 11 个终端与 SSH 工具 + 3 个跨面板批量工具 + 6 个内置安全与管理工具。
- **多面板隔离与高可用**：单面板独立限流与熔断器（单台 VPS 异常不阻塞其余节点），多面板写操作强制显式传入 `panel_id`（批量写操作指定 `panel_ids` 或 `tags`，批量终端也可指定单个 `panel_id`）。
- **无损终端会话与长耗时任务**：默认使用 1Panel 原生持久化 WebSocket 终端并自动完成 `4410` 重验证续租，宽限期内输入自动排队；长耗时命令可通过后台任务游标增量拉取日志并清洗 ANSI 转义符。
- **双传输与多架构容器**：原生支持 `stdio` 与 `Streamable HTTP`（Bearer Token 常量时间校验、非回环保护、`/healthz` 健康探针），内置 Alpine 多阶段 `Dockerfile`、`docker-compose.yml` 与 `linux/amd64` + `linux/arm64` 多架构构建能力。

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

## 权限与审批

在 YAML 中设置 `tools.max_permission`。执行时取全局与目标面板 `max_permission` 中较低者，面板未设置时按 `admin` 计算。以下数量为模块和工具名单过滤前的值。

| 模式 | 可见工具 | 执行方式 |
| --- | ---: | --- |
| `readonly`（默认只读） | 386 | 仅允许查询，拒绝写入和终端命令。 |
| `manual`（手动批准） | 861 | 查询直接执行。所有写入、终端命令和显式申请审批的调用须先获用户批准，即使 `security.approval.enabled: false`。 |
| `maintenance`（维护 / Auto Mode） | 861 | 常规写入、安全命令直接执行。高危操作先申请用户审批，批准后携原业务参数和审批编号重试。 |
| `admin`（管理员 / Full Access） | 861 | 允许所有已启用操作，免审批，包括批量写入、灾难命令和模型标记的高风险操作。 |

批量写入按 `readonly < manual < maintenance < admin` 取所有目标中最严格的模式。只要含只读目标就拒绝整批写入。生产面板设为 `manual` 后，即使和管理员面板一起执行 `uptime`，也要先取得整批批准。

维护模式默认放行容器重启、批量 `uptime` 等常规操作。模型结合目标判断普通 `rm`、`dd` 的风险，高危时传 `require_approval: true` 和 `risk_reason`。服务端独立检查灾难命令、自定义正则和删除等高危 API。详见[审批规则](docs/security.md)和[升级迁移说明](CHANGELOG.md#unreleased)。

[841 个生成 API 的静态分布](docs/api-coverage.md)为只读 376、手动批准 0、维护 286、管理员 179，风险为低 376、中 286、高 155、极高 24。

## 仓库目录结构

```text
.
├── src/                        # 核心源码（config/types/panel/security/terminal/batch/server/codegen/generated/utils）
├── specs/                      # 1Panel v2.6.1 上游 OpenAPI 快照、overlay.yaml 规则修正层与 i18n-zh.yaml 中文词典
├── scripts/                    # spec:fetch/diff/generate/coverage 同步生成脚本与 build-multiarch.sh 多架构构建脚本
├── docs/                       # 配置参考、Hermes 微信指南、安全与排错、API 同步维护与自动生成的覆盖率明细
├── examples/                   # Hermes Agent（stdio / Streamable HTTP）接入片段与 4 面板实战配置样例
├── tests/                      # 单元测试（tests/unit）与集成/端到端测试（tests/integration），共 12 个文件、136 个用例
├── .github/                    # CI 工作流、Docker 多架构构建与 GHCR 发布、Issue/PR 模板与 Dependabot 配置
├── config.example.yaml         # 双面板标准配置模板
├── .env.example                # 环境变量占位符示例（供本地与 Docker Compose 使用）
├── Dockerfile                  # 多阶段 Node 22 Alpine 镜像构建定义（含 HEALTHCHECK）
├── docker-compose.yml          # 单机回环部署 Compose 编排（含审计日志持久卷）
├── LICENSE                     # MIT 开源许可证
├── CONTRIBUTING.md             # 贡献指南与规范同步流程
├── SECURITY.md                 # 安全策略与私密漏洞报告说明
└── CHANGELOG.md                # 变更日志（Keep a Changelog + SemVer）
```

---

## 快速开始

### 前置准备

在每台待纳管的 **1Panel v2** 服务器中，前往「面板设置 → API 接口」开启 API、获取 API 密钥，并将 MCP Server 所在机器的出口 IP 加入白名单（不建议放空，1Panel 白名单为空会直接拒绝请求）。

下面提供两种独立部署方式，按使用场景任选其一即可：

- **Docker Compose 部署（推荐）**：直接拉取预构建双架构镜像（`linux/amd64`、`linux/arm64`），适合以 `Streamable HTTP` 模式常驻运行。
- **本地 Node.js 源码运行**：适合 `stdio` 子进程模式接入或本地开发调试。

---

### 方式一：Docker Compose 部署（推荐）

**环境要求**：Docker Engine + Docker Compose v2。

每次推送至 `main` 分支或发布 `v*` 标签时，GitHub Actions（[.github/workflows/docker.yml](.github/workflows/docker.yml)）会自动构建并发布双架构镜像至 `ghcr.io/qssn70/1panel-mcp-server:latest`。

**1. 获取部署文件并准备配置**

```sh
git clone https://github.com/qssn70/1panel-mcp-server.git
cd 1panel-mcp-server

cp config.example.yaml config.yaml
cp .env.example .env
chmod 600 .env
```

编辑 `config.yaml` 填写各台 1Panel v2 地址（不要包含面板登录安全入口路径，保持 `server.allow_remote_http: true` 与 `server.auth_token: "${MCP_AUTH_TOKEN}"`，并确保容器内 `node` 用户可读），在 `.env` 中填写真实密钥（可使用 `openssl rand -hex 32` 生成 `MCP_AUTH_TOKEN`）。需要纳管 3 台及以上面板可参考 [examples/config.multi-panel.yaml](examples/config.multi-panel.yaml)。

**2. 启动与更新服务**

```sh
# 拉取预构建双架构镜像并后台启动
docker compose up -d
docker compose ps

# 后续升级到最新镜像
docker compose pull && docker compose up -d
```

- 默认仅绑定宿主机回环地址 `127.0.0.1:3000`（MCP 端点 `http://127.0.0.1:3000/mcp`，健康探针 `http://127.0.0.1:3000/healthz`），公网或跨主机访问请前置受保护的 HTTPS 反向代理。
- 审计日志通过命名卷 `audit-logs` 持久化到容器 `/app/logs/audit.jsonl`。
- 可在 `.env` 中设置 `ONEPANEL_MCP_IMAGE` 锁定指定镜像版本；如需从本地源码自行构建，可按 [docker-compose.yml](docker-compose.yml) 注释启用 `build`，或使用 [scripts/build-multiarch.sh](scripts/build-multiarch.sh) 执行多架构 Buildx 构建。

---

### 方式二：本地 Node.js 源码运行

**环境要求**：Node.js `>= 22.0.0`、pnpm `11.7.0`。

**1. 克隆仓库并安装构建**

```sh
git clone https://github.com/qssn70/1panel-mcp-server.git
cd 1panel-mcp-server

pnpm install --frozen-lockfile
pnpm build
```

**2. 准备配置与环境变量**

```sh
cp config.example.yaml config.yaml
```

编辑 `config.yaml` 填写面板地址（仅使用本地 `stdio` 模式时可删除 `server.auth_token` 并将 `server.allow_remote_http` 设为 `false`），并在当前终端注入环境变量：

```sh
export PANEL_API_KEY="你的生产面板API密钥"
export STAGING_API_KEY="你的测试面板API密钥"
# 仅使用 Streamable HTTP 模式时需要
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
```

**3. 校验配置并启动**

```sh
# 仅校验配置语法、字段与环境变量引用，不会连接面板，脱敏摘要输出到 stderr
node dist/index.js --config config.yaml --check-config

# 以默认 stdio 模式启动（适合 Hermes 本地子进程托管）
node dist/index.js --config config.yaml

# 以 Streamable HTTP 模式启动（监听回环地址 127.0.0.1:3000/mcp）
node dist/index.js --config config.yaml --transport http --host 127.0.0.1 --port 3000
```

#### CLI 参数速查

可执行入口为 `node dist/index.js`（或安装后的 `1panel-mcp-server`）：

| 参数 | 说明 |
| --- | --- |
| `--config <路径>` | 指定 YAML 配置文件路径。未指定时依次读取 `ONEPANEL_MCP_CONFIG`，最后回退到工作目录下的 `config.yaml`。 |
| `--transport stdio\|http` | 覆盖配置文件中的 `server.transport`。 |
| `--host <地址>` | 覆盖配置文件中的 `server.host`（优先于 `ONEPANEL_MCP_HOST`，合并后执行非回环安全校验）。 |
| `--port <端口>` | 覆盖配置文件中的 `server.port`（取值 `1`–`65535`，优先于 `ONEPANEL_MCP_PORT`）。 |
| `--check-config` | 仅加载并校验配置，向 `stderr` 输出脱敏摘要后退出，不启动服务也不连接面板。 |
| `--help`, `-h` | 显示命令行帮助信息。 |
| `--version`, `-v` | 显示当前版本号（`0.1.0`）。 |

---

## Hermes Agent + 微信接入速览

接入 Hermes Agent 时，请在 MCP 客户端配置中显式设置 `supports_parallel_tool_calls: true`，并关闭 `sampling` 与 `elicitation`（本服务端仅声明 `tools` 能力），以支持同一轮对话并发巡检多台面板：

- **本地子进程（`stdio`）模板**：[examples/hermes-stdio.yaml](examples/hermes-stdio.yaml)
- **远程服务（`Streamable HTTP`）模板**：[examples/hermes-streamable-http.yaml](examples/hermes-streamable-http.yaml)
- **4 面板权限分级模板**（生产手动批准 / 业务维护 / 测试全权限 / 审计只读）：[examples/config.multi-panel.yaml](examples/config.multi-panel.yaml)
- **完整接入说明、Tool Search 适配原理与微信运维对话示例**：[docs/hermes-weixin-guide.md](docs/hermes-weixin-guide.md)

---

## 文档导航

| 文档 | 内容说明 |
| --- | --- |
| [配置参考](docs/configuration.md) | YAML 全字段定义、默认值、`${ENV_VAR}` 注入规则、多面板与工具权限/模块裁剪、CLI 覆盖说明。 |
| [Hermes Agent 与微信运维指南](docs/hermes-weixin-guide.md) | `stdio` 与 `Streamable HTTP` 接入配置、并发参数要求、Tool Search 适配原理与微信日常运维示例。 |
| [安全机制与排错指南](docs/security.md) | 四档权限模型、两阶段审批与微信快捷确认信任边界、敏感信息脱敏、幂等防重放、跨服保护与排错。 |
| [API 同步与覆盖率维护](docs/api-sync-and-coverage.md) | `spec:fetch` / `spec:diff` / `spec:generate` / `spec:coverage` 流水线与 `overlay.yaml` / `i18n-zh.yaml` 维护规范。 |
| [1Panel v2 API 覆盖率明细](docs/api-coverage.md) | 自动生成的 60 个模块、850 个上游操作覆盖情况、特殊请求映射清单与权限/风险分布统计。 |
| [贡献指南](CONTRIBUTING.md) | 开发环境、代码结构、Conventional Commits、上游规范同步流程与本地验证清单。 |
| [安全策略](SECURITY.md) | 支持版本、GitHub Security Advisories 私密漏洞报告流程与响应预期。 |
| [变更日志](CHANGELOG.md) | 各版本核心功能与已知边界记录。 |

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

### 实机验证状态与尚未实测项

- **自动化测试**：运行 `pnpm test` 可验证四档模式、MCP 协议、1Panel v2 签名（MD5 / HMAC-SHA256）、经典与 v2.6+ 终端协议及 `4410` 续租、SSH 兜底、两阶段审批、幂等与 CLI。
- **已完成真机实测**：
  - **Docker 预构建多架构镜像与 Compose 容器运行**：已完成 GitHub Actions `linux/amd64` + `linux/arm64` 构建发布，并在真实 Linux 宿主机实测通过 GHCR 拉取、`docker compose up -d` 启动、`HEALTHCHECK` 转 `healthy`、只读挂载 `config.yaml` 与 `/app/logs/audit.jsonl` 命名卷写入（零密钥泄露）。
  - **真实 1Panel v2（`v2.1.13` 与 `v2.6.1` 双代版本）全链路**：
    - `MD5` 与 `HMAC-SHA256` 双签名模式；
    - 核心业务 API（概览/网站/容器与实时统计/文件/计划任务/主机/终端会话查询 `terminal_sessions_search`）；
    - 文件 multipart 上传 → 敏感键值脱敏读取 → 下载 → 两阶段审批删除；
    - 终端全场景：经典 v2 端点 404 自动回退、v2.6.1 原生端点直连与 `remoteSessionId` 握手、**真实 70 秒长任务跨 60 秒 Close `4410` 自动重鉴权续租（`terminalRevalidate=1`，零丢输出）**、本机与容器终端（含非零退出码）、交互式会话全生命周期、后台长任务；
    - SSH 与批量运维：密钥与密码双模式 SSH 主机复用（含凭据脱敏）、`ssh2` 直连真实 OpenSSH 兜底，以及跨面板/多主机批量运维与离线隔离。
- **尚未经实机环境验证项**：
  - 需在 1Panel Web 界面手动创建的独立多 API Key（`1Panel-Key-ID` 请求头已在单元测试中覆盖），以及 841 个自动生成工具中的其余长尾接口尚未逐一在真实面板联调。

---

## 贡献与开源协议

- 欢迎阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 提交 Issue 或 Pull Request；如发现安全漏洞，请遵循 [SECURITY.md](SECURITY.md) 通过私密渠道报告。
- 本项目基于 [MIT License](LICENSE) 开源，版权归属 `Copyright (c) 2026 qssn70`。
