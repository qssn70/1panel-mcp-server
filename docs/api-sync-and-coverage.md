# API 同步与覆盖率维护

1Panel MCP Server 的 841 个 1Panel v2 API 工具并非手写维护，而是通过**上游 Swagger 规范抽取 → Overlay 规则修正 → 中文描述与 `searchHint` 本地化 → 工具目录与覆盖率报告生成**流水线自动化产出。当 1Panel 发布新版本时，可以通过仓库内置的 4 个 `spec:*` 脚本快速检测接口变更并重新生成工具目录。

---

## 一、同步与生成完整工作流

```mermaid
flowchart LR
    A["上游来源：GitHub docs.go 或运行中面板 /1panel/swagger/doc.json"] -->|"spec:fetch"| B["specs/upstream/swagger-v2.json"]
    B0["本地基线：specs/upstream/docs.go"] -->|"spec:diff"| C["接口增删与参数变更报告"]
    B -->|"spec:diff"| C
    O["specs/overlay.yaml（排除 / WS / 覆盖）"] -->|"spec:generate"| G["src/generated/tools-catalog.json & .ts"]
    I["specs/i18n-zh.yaml（中文翻译 & 词表）"] -->|"spec:generate"| G
    B0 -->|"默认输入"| G
    B -.->|"--input 指定"| G
    G --> S["src/generated/coverage-summary.json"]
    G --> M["docs/api-coverage.md"]
```

### 核心文件职责

| 路径 | 职责说明 |
| --- | --- |
| `specs/upstream/manifest.json` | 记录默认上游仓库、分支、发布标签、提交哈希与源文件路径（当前为 `1Panel-dev/1Panel` 的 `dev-v2` 分支、`v2.6.1` 快照、`core/cmd/server/docs/docs.go`）。 |
| `specs/upstream/docs.go` | 本地保存的 1Panel Go Swaggo 原始基线文件。`spec:generate`、`spec:coverage`、`spec:diff --old` 默认读取此文件；**`spec:fetch` 不会覆盖它**，方便随时与最新拉取结果做对比。 |
| `specs/upstream/swagger-v2.json` | 从 `docs.go` 或运行中 1Panel 面板提取清洗后的标准 Swagger 2.0 JSON。 |
| `specs/overlay.yaml` | 人工维护的规范修正层：声明仅登录会话接口、WS 端点归类、multipart 上传与 binary 下载参数覆盖。 |
| `specs/i18n-zh.yaml` | 人工维护的中文本地化词典：模块映射、动词词表、接口中文描述与参数中文说明。 |
| `src/generated/tools-catalog.json` / `.ts` | 生成的 MCP 工具目录（841 个 API 工具，供运行时加载）。**请勿手改**。 |
| `src/generated/coverage-summary.json` | 机器可读的覆盖率与权限/风险统计摘要。**请勿手改**。 |
| `docs/api-coverage.md` | 自动生成的人类可读覆盖率报告。**请勿手改**。 |

---

## 二、`spec:*` 命令用法详解

全部 4 个命令均通过 `pnpm run` 执行（底层使用 `tsx` 运行 `scripts/spec-*.ts`）：

### 1. `spec:fetch` — 拉取最新上游 Swagger 规范

从 GitHub 仓库（按 `specs/upstream/manifest.json` 拼接原始 `docs.go` 地址）或从一台运行中的 1Panel v2 实例抓取 `/1panel/swagger/doc.json`，自动解析 Swaggo `docTemplate` 或 JSON，校验 `swagger: "2.0"` 及 `basePath: "/api/v2"` 后写入 `specs/upstream/swagger-v2.json`（保留 `specs/upstream/docs.go` 基线不动）。

```sh
# 方式一：从 GitHub 上游拉取最新 docs.go 并解析为 swagger-v2.json
pnpm run spec:fetch --source github

# 方式二：从运行中的 1Panel 实例拉取（若路径未以 /docs.go 或 /doc.json 结尾，会自动追加 /1panel/swagger/doc.json）
pnpm run spec:fetch --url https://panel.example.invalid:8090

# 也可以直接指定完整的 doc.json 或 docs.go URL
pnpm run spec:fetch --url https://panel.example.invalid:8090/1panel/swagger/doc.json
```

> `--source github` 与 `--url <地址>` 二选一，不可同时传入。

### 2. `spec:diff` — 检测上游 API 变更

基于原始上游 Swagger 参数（不受 `overlay.yaml` 覆盖遮蔽）对比旧/新规范，识别新增操作、删除操作、参数类型/必填性变更、工具名变化以及受影响的工具清单。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--old <路径>` | `specs/upstream/docs.go` | 旧版规范文件路径（支持 `.go` 或 `.json`）。 |
| `--new <路径>` | `specs/upstream/swagger-v2.json` | 新版规范文件路径（支持 `.go` 或 `.json`）。 |
| `--format <格式>` | `both` | 输出格式：`markdown`、`json` 或 `both`。 |
| `--out <路径>` | 标准输出 | 将差异报告写入指定文件。 |

```sh
# 默认对比 docs.go 基线与最新抓取的 swagger-v2.json，输出 Markdown + JSON
pnpm run spec:diff

# 仅输出 Markdown 差异并保存到文件
pnpm run spec:diff --old specs/upstream/docs.go --new specs/upstream/swagger-v2.json --format markdown --out diff-report.md

# 仅输出 JSON 供 CI 或脚本解析
pnpm run spec:diff --format json
```

### 3. `spec:generate` — 生成工具目录与覆盖率文件

读取 Swagger 规范、应用 `specs/overlay.yaml` 与 `specs/i18n-zh.yaml`，一次性刷新以下 5 个产出文件：
- `specs/upstream/swagger-v2.json`
- `src/generated/tools-catalog.json`
- `src/generated/tools-catalog.ts`
- `src/generated/coverage-summary.json`
- `docs/api-coverage.md`

```sh
# 默认从本地基线 specs/upstream/docs.go 重新生成（修改 overlay.yaml 或 i18n-zh.yaml 后常用）
pnpm run spec:generate

# 基于刚刚 spec:fetch 拉取的新版 specs/upstream/swagger-v2.json 生成
pnpm run spec:generate --input specs/upstream/swagger-v2.json
```

### 4. `spec:coverage` — 单独渲染覆盖率 Markdown 报告

仅重新计算并输出覆盖率 Markdown，不重写工具目录文件。

```sh
# 基于默认 docs.go 计算并输出到标准输出
pnpm run spec:coverage

# 基于指定输入文件写入到 docs/api-coverage.md
pnpm run spec:coverage --input specs/upstream/swagger-v2.json --out docs/api-coverage.md
```

### 升级 1Panel 规范时的标准操作步骤

1. 执行 `pnpm run spec:fetch --source github`（或 `--url <测试面板地址>`）拉取新规范。
2. 执行 `pnpm run spec:diff` 审阅新增/删除/变更接口：
   - 若出现新的 Session-Only 接口、WS 端点或 multipart/binary 特殊接口，先更新 `specs/overlay.yaml`。
   - 若出现新模块 Tag、新接口或新参数字段，补充 `specs/i18n-zh.yaml`。
3. 执行 `pnpm run spec:generate --input specs/upstream/swagger-v2.json` 重新生成目录与覆盖率报告。
4. 执行 `pnpm typecheck && pnpm lint && pnpm test` 验证生成结果符合全部 Schema、命名长度（`<= 40`）、`searchHint` 与覆盖率断言。

---

## 三、`specs/overlay.yaml` 与 `specs/i18n-zh.yaml` 维护规范

### 1. `specs/overlay.yaml`

所有条目的键均采用 **`<大写 HTTP 方法> <相对 /api/v2 的规范化路径>`** 格式（如 `POST /files/upload`、`GET /apps/icon/{key}`），包含三个顶级配置块：

- **`exclude_session_only`**：标记上游明确拒绝 API Key、仅支持登录会话调用的接口，值为简体中文原因说明。例如：
  ```yaml
  exclude_session_only:
    POST /core/auth/api/keys/reveal: 查看独立密钥明文必须使用登录会话，拒绝 API Key
  ```
- **`specialized_ws_endpoints`**：标记 WebSocket 接口归属，可选取值：
  - `delegated_to_specialized_tool`：由 11 个专用终端工具接管（计入可用 API 覆盖率）；
  - `unsupported_ws`：暂不支持的 WS 代理（不生成通用工具）。
  > 任何以 `/ws` 结尾但未在 `specialized_ws_endpoints` 中声明的路径，也会自动归类为 `unsupported_ws`。
- **`endpoint_overrides`**：修正上游 Swagger 中缺失或不准确的请求/响应定义，支持：
  - `bodyMode`: `'multipart'` / `'json'` / `'none'`
  - `responseMode`: `'binary'` / `'text'` / `'json'`
  - `parameters`: 重写参数列表（如把文件上传规范化为 `file_base64` + `filename`，或补全缺失的查询参数）。

> 如果某个接口存在超出声明式覆盖的特殊请求格式（如自定义请求头 `EntranceCode`、多文件表单、根数组请求体、路径与请求体同名参数），还需在 `src/server/http-executor.ts` 与 `src/codegen/normalizer.ts` 中同步处理。

### 2. `specs/i18n-zh.yaml`

包含四个顶级映射块，用于生成清晰准确的简体中文工具描述与字段说明：

- **`modules`**：将上游 Swagger `tags` 映射为工具模块短标识（`slug`）和中文模块名（`name`），例如：
  ```yaml
  modules:
    Container: { slug: docker, name: 容器 }
    Website SSL: { slug: ssl, name: SSL 证书 }
  ```
  `slug` 直接参与生成工具名前缀及 `tools.enabled_modules` / `disabled_modules` 过滤，**新增模块请保持简短英文下划线风格，已有模块避免随意改名以免破坏用户配置**。
- **`words`**：英文单词到中文的通用词表，用于按分词自动拼装参数说明与兜底动作词。
- **`descriptions`**：按 `<METHOD> <path>` 精确覆盖单个工具的简体中文描述。编写时应简洁明了（生成器会将 `.` / `。` 替换为 `·` 并截断至 60 字符以内，再拼接 `. [<slug>]`）。
- **`fields`**：按精确字段名覆盖参数 `description`（优先级高于按 `words` 自动分词翻译）。

---

## 四、如何阅读覆盖率报告与摘要文件

### 1. 阅读 `docs/api-coverage.md`

[docs/api-coverage.md](api-coverage.md) 面向维护者与运维用户，由 `spec:generate` / `spec:coverage` 自动生成，包含五部分内容：

1. **总体统计与三项覆盖率指标**：
   - **可用 API 覆盖率**：`(generated + delegated_to_specialized_tool) / (total - excluded_session_only - unsupported_ws)`。当前快照为 **100%（844/844）**。
   - **可用 HTTP 接口生成率**：`generated / (total - excluded_session_only - unsupported_ws - delegated_to_specialized_tool)`。当前快照为 **100%（841/841）**。
   - **非 Session 接口覆盖率**：`(generated + delegated_to_specialized_tool) / (total - excluded_session_only)`（保留全部 WS 在分母中）。当前快照为 **99.65%（844/847）**。
2. **未生成通用工具的操作**：逐条列出 3 个终端接管 WS、3 个暂不支持 WS 和 3 个仅登录会话接口。
3. **工具权限与风险分布**：汇总 841 个生成工具在 `readonly` / `manual` / `maintenance` / `admin` 权限与 `low` / `medium` / `high` / `critical` 风险等级下的数量。
4. **模块明细表**：60 个 1Panel 业务模块逐一列出「标识」（即配置 `enabled_modules` / `disabled_modules` 时填写的 `slug`）、接口总数与状态分布。
5. **调用时需要单独处理的请求**：列出 7 个依赖生成目录与 `http-executor.ts` 协同特殊映射的端点。

> **口径提示**：覆盖率报告统计的是基于上游 Swagger 快照生成的工具定义归属，其中“专用终端工具接管”仅表示接口归属，**不代表已在真实 1Panel 实例上完成逐接口实测**。

### 2. 阅读 `src/generated/coverage-summary.json`

该文件与 `docs/api-coverage.md` 同源，适合 CI 校验、监控脚本或外部仪表板读取，主要字段如下：

| 字段 | 含义 | 当前值（v2.6.1 快照） |
| --- | --- | --- |
| `total` | 上游规范操作总数 | `850` |
| `generated` | 已生成通用 MCP 工具数 | `841` |
| `delegated_to_specialized_tool` | 由专用终端工具接管的接口数 | `3` |
| `excluded_session_only` | 排除的仅登录会话接口数 | `3` |
| `unsupported_ws` | 暂不支持的 WebSocket 接口数 | `3` |
| `available` / `covered` / `coveragePercent` | 可用 API 分母、已覆盖数与覆盖百分比 | `844` / `844` / `100` |
| `http` / `httpPercent` | 可用 HTTP 接口分母与生成率 | `841` / `100` |
| `nonSession` / `nonSessionPercent` | 排除 Session-Only 后的分母与覆盖率 | `847` / `99.65` |
| `moduleCount` | 上游业务模块数 | `60` |
| `permissions` | 生成工具的权限分布对象（`readonly`、`manual`、`maintenance`、`admin`） | `376` / `0` / `286` / `179` |
| `risks` | 生成工具的风险分布对象（`low`、`medium`、`high`、`critical`） | `376` / `286` / `155` / `24` |
| `modules` | 按模块 `slug` 字母序排列的明细对象（含 `label` 与各状态计数） | 60 项 |
| `exceptions` | 所有非 `generated` 状态的接口条目数组（含 `key`、`module`、`label`、`status`、`reason`） | 9 项 |

### 3. 如何理解静态分级

`src/codegen/classifier.ts` 保留只读查询为 `readonly/low`。常规创建、更新、启停、上传、安装、备份、同步和绑定默认归为 `maintenance/medium`。删除、特权配置和自定义脚本接口归为 `admin/high`，格式化、恢复、回滚、重置密码、系统重启等归为 `admin/critical`。

上述数字只统计生成的 841 个 API。加上内置、批量与终端工具后，未过滤的只读模式可见 386 个工具，手动批准、维护和管理员模式均可见 861 个。`manual` 在生成 API 的静态分类中为 0，运行时仍对该模式的所有写入要求审批。维护模式按[实际动作、命令和目标](security.md)审批，例如 `docker_operate` 静态为高危，明确重启容器时按中风险处理。管理员模式免审批。
