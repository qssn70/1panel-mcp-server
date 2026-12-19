# 贡献指南

感谢关注并参与 **1Panel MCP Server** 的建设。无论是缺陷修复、文档完善、1Panel 上游 OpenAPI 规范同步，还是新特性提案，我们都非常欢迎。

---

## 一、开发环境要求

- **Node.js**：`>= 22.0.0`
- **包管理器**：`pnpm 11.7.0`（项目在 `package.json` 中通过 `packageManager` 声明版本，建议启用 `corepack enable`）
- **Git**：支持 LF 换行符与常规分支工作流

初始化依赖：

```sh
pnpm install --frozen-lockfile
```

> 请勿使用 `npm` 或 `yarn` 安装依赖，也不要提交非预期的 `pnpm-lock.yaml` 变更。

---

## 二、项目代码结构导览

```text
.
├── src/
│   ├── index.ts          # CLI 入口（参数解析、配置校验、启动 stdio/HTTP 传输）
│   ├── healthcheck.ts    # Docker HEALTHCHECK 探针脚本
│   ├── config/           # 配置默认值与 YAML / 环境变量加载器
│   ├── types/            # Zod 配置校验与全仓 TypeScript 类型定义
│   ├── panel/            # 多面板管理、API 签名、并发限流、熔断器与 v2 适配器
│   ├── security/         # 三级权限、两阶段审批、幂等防重放、跨服保护、脱敏与审计
│   ├── terminal/         # 11 个终端工具、WS 4410 无损续租、环形缓冲、任务管理与 SSH 兜底
│   ├── batch/            # 3 个跨面板批量调度工具与并发引擎
│   ├── server/           # MCP Server 组装、工具分发器、6 个内置工具、输出裁剪与传输层
│   ├── codegen/          # 上游 Swagger 解析、覆盖率计算、中文摘要与 searchHint 生成器
│   ├── generated/        # 自动生成的工具目录与覆盖率摘要（请勿手工编辑）
│   └── utils/            # 仅写 stderr 的结构化脱敏日志工具
├── specs/
│   ├── upstream/         # 上游 1Panel docs.go 基线、manifest.json 与清洗后的 swagger-v2.json
│   ├── overlay.yaml      # 人工维护的排除接口、WS 分类与 multipart/binary 请求覆盖规则
│   └── i18n-zh.yaml      # 人工维护的中文模块名、动作词表、接口描述与参数说明词典
├── scripts/              # spec:fetch / spec:diff / spec:generate / spec:coverage 与多架构镜像构建脚本
├── tests/                # 单元测试（tests/unit）与集成/端到端测试（tests/integration）
├── docs/                 # 配置、安全、Hermes 接入、API 同步与自动生成的覆盖率明细
└── examples/             # Hermes Agent 与多面板配置样例
```

---

## 三、分支策略与提交规范

1. 从最新 `main` 分支切出特性或修复分支：
   - 新特性：`feat/<简短主题>`
   - 缺陷修复：`fix/<简短主题>`
   - 文档或工程治理：`docs/<简短主题>`、`chore/<简短主题>`
2. 提交信息请遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/) 规范：
   ```text
   <type>(<scope>): <简明描述>
   ```
   常用 `type`：`feat`、`fix`、`docs`、`refactor`、`test`、`chore`、`ci`、`perf`。
   示例：
   - `feat(terminal): 支持容器终端自定义工作目录参数`
   - `fix(security): 修复批量写操作审批参数哈希规范化边界`
   - `chore(specs): 同步 1Panel v2.6.x 上游 OpenAPI 快照`

---

## 四、更新 1Panel 上游 OpenAPI 快照与规范层

`src/generated/` 与 `docs/api-coverage.md` 均为**代码生成产物**，严禁直接手改。如需跟进 1Panel 新版本或补充中文翻译与特殊请求映射，请遵循以下流程（详细说明见 [API 同步与覆盖率维护](docs/api-sync-and-coverage.md)）：

1. **拉取上游快照**：
   ```sh
   # 从 GitHub 1Panel-dev/1Panel 拉取最新 docs.go 并解析到 specs/upstream/swagger-v2.json
   pnpm run spec:fetch --source github
   # 或从运行中的测试面板拉取
   pnpm run spec:fetch --url https://panel.example.invalid:8090
   ```
2. **比对接口差异**：
   ```sh
   pnpm run spec:diff
   ```
3. **更新规范修正层与中文本地化**：
   - 如新增了仅登录会话（Session-Only）接口、非终端 WS 接口或 multipart/binary 特殊请求，编辑 `specs/overlay.yaml`。
   - 如新增了模块、接口或参数，编辑 `specs/i18n-zh.yaml` 补充简体中文描述与词表（确保每个工具名 `<= 40` 字符、不带 `1panel_` 前缀，且中文摘要位于首个英文句点 `.` 之前）。
4. **重新生成目录与覆盖率文档**：
   ```sh
   # 基于本地基线 specs/upstream/docs.go 重新生成（修改 overlay.yaml / i18n-zh.yaml 后使用）
   pnpm run spec:generate
   # 若升级了上游快照，请显式传入新规范并同步更新基线与 manifest.json
   pnpm run spec:generate --input specs/upstream/swagger-v2.json
   ```
5. **验证确定性**：重新运行 `pnpm run spec:generate` 后，`src/generated/` 与 `docs/api-coverage.md` 应无额外 diff（CI 会强制校验）。

---

## 五、本地验证清单

提交 PR 前请在本地完整执行以下命令并确保全部通过：

```sh
pnpm typecheck
pnpm lint
pnpm build
pnpm test
```

> 代码风格与安全底线：
> - 禁止使用 `console.*`（ESLint 已配置 `no-console: error`），服务端日志必须通过 `src/utils/logger.ts` 写入 `stderr`，避免污染 `stdio` MCP 协议流。
> - 任何新增代码与测试用例严禁包含真实密钥、个人域名、本机宿主目录绝对路径或未脱敏敏感信息。
> - 写操作禁止自动重试；涉及权限、审批、脱敏、跨服隔离的改动必须附带对应单元测试或集成测试。

---

## 六、提交 Pull Request 规范

1. 按 `.github/PULL_REQUEST_TEMPLATE.md` 如实填写改动背景、方案说明与验证方式。
2. 保持单个 PR 聚焦单一目标，避免将大规模代码生成更新与业务逻辑重构混在同一个 PR 中。
3. 若改动涉及配置项、CLI 参数、安全行为或工具数量，请同步更新 `README.md`、`config.example.yaml`、`docs/` 与 `CHANGELOG.md` 的 `[Unreleased]` 章节。
4. 确认 GitHub Actions 中的 `CI` 工作流全部通过后再请求审阅。
