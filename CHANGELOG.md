# 变更日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [语义化版本（SemVer）](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- 新增 `manual` 手动批准模式。四档权限按 `readonly < manual < maintenance < admin` 排序，批量写入按最严格的目标处理。手动模式下所有写入和显式申请审批的调用必须获批，即使 `security.approval.enabled: false`。
- 补齐开源仓库标准治理文件：`LICENSE`（MIT）、`CONTRIBUTING.md`、`SECURITY.md`、`CHANGELOG.md`、`.editorconfig`、`.env.example`。
- 新增 `.github/` 工程治理配置：CI 工作流、Docker 多架构构建与 GHCR 发布工作流、Issue 表单模板、PR 模板与 Dependabot 自动依赖更新。
- 新增 `examples/` 实用配置样例：Hermes Agent `stdio` / `Streamable HTTP` 接入配置与 4 台独立社区版面板实战配置。
- 补充 `package.json` 开源元数据字段并升级 `README.md` 仓库首页。

### Removed

- **破坏性配置变更**。移除 `panels[].protected` 和 `security.approval.require_for_protected_panels`。严格校验会拒绝包含任一旧字段的 YAML，即使值为 `false`。
- **迁移方法**。删除上述两个字段。原来使用 `protected: true` 要求逐次批准写入的面板改设 `max_permission: manual`。只读面板保留 `readonly`，常规业务按风险审批用 `maintenance`，全部免审批用 `admin`。全局 `tools.max_permission` 仍限制每台面板，保持全局只读时不会开放写入。升级前运行 `node dist/index.js --config config.yaml --check-config` 校验。

## [0.1.0] - 2026-12-19

### Added

- **全量 1Panel v2 MCP 工具集（共 861 个工具）**：
  - 基于 1Panel v2.6.1 上游 OpenAPI 快照自动生成 **841 个**业务 API 工具，覆盖 60 个模块，可用 HTTP 接口生成率 100%（841/841），可用 API 覆盖率 100%（844/844，含 3 个终端 WS 接管接口）。
  - 提供 **11 个**专用终端与 SSH 工具，覆盖本机终端、1Panel 已保存远程 SSH 主机、普通容器及应用终端（数据库、Redis、Ollama），支持一次性命令执行、持久化交互会话与长耗时后台任务。
  - 提供 **3 个**跨面板批量调度工具（`batch_health_check`、`batch_api_call`、`batch_terminal_exec`），支持按 `panel_id`、`panel_ids`、`tags` 或单面板 `host_ids` 并发执行。
  - 提供 **6 个**内置管理与安全工具（`panel_list`、`panel_health_check`、`approval_list_pending`、`approval_approve`、`approval_reject`、`audit_query`）。
- **多台独立 1Panel 社区版统一纳管**：单实例纳管多套独立社区版面板，支持独立密钥、签名算法（`hmac-sha256` / `md5`）、并发限流、单面板熔断器、标签（`tags`）、单面板权限上限与自定义 CA 证书。
- **WS `4410` 无损续租与可选 SSH 直连兜底**：默认通过 1Panel 原生 WebSocket 持久化会话执行终端操作，自动处理 60 秒 `4410` 鉴权重验证并缓冲宽限期输入；在全局与面板双重显式开启时支持复用 1Panel 主机凭据进行 `ssh2` 直连兜底。
- **Hermes Agent 原生 Tool Search 与微信运维优化**：全部 861 个工具名 `<= 40` 字符、无 `1panel_` 前缀，提供简体中文摘要与 `_meta["anthropic/searchHint"]` 英文同义词；默认 `1800` 字符微信友好输出裁剪。
- **多层安全治理**：三级权限控制（`readonly` / `maintenance` / `admin`）、高危两阶段审批（参数 SHA-256 哈希防篡改、TTL 过期、一次性核销）、幂等键防重放、写操作禁止自动重试、跨服误操作防护、全链路敏感信息脱敏与 JSONL 审计日志。
- **双传输与容器部署**：支持 `stdio` 与 `Streamable HTTP`（含 Bearer 鉴权、非回环保护与 `/healthz` 健康探针），提供多阶段 Alpine `Dockerfile`、`docker-compose.yml` 与 `scripts/build-multiarch.sh`（`linux/amd64` + `linux/arm64`）。
- **自动化验证与完整文档**：包含 12 个测试文件、107 个自动化测试用例（本地高保真 Mock 与回环网络），以及配置、安全、Hermes 接入、API 同步与覆盖率明细 5 份文档。

### Known Limitations

- 1Panel v1 适配器尚未实现（`api_version: v1` 运行时返回 `UNSUPPORTED_VERSION`）。
- 3 个仅登录会话接口（`POST /core/auth/api/generate`、`POST /core/auth/api/update`、`POST /core/auth/api/keys/reveal`）按上游限制显式排除。
- 3 个非终端 WebSocket 代理接口（`GET /process/ws`、`GET /vms/console/ws`、`GET /core/script/run`）暂不支持。
- 当前验证基于本地 Mock 与回环自动化测试，真实 1Panel v2 服务器、真实 Hermes Agent + 微信渠道与真实 Docker Buildx 双架构守护进程端到端验证尚未完成。

[Unreleased]: https://github.com/qssn70/1panel-mcp-server/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/qssn70/1panel-mcp-server/releases/tag/v0.1.0
