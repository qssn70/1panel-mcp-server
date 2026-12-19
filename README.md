# 1Panel MCP Server

Phase 1 提供 1Panel v2 多面板客户端、配置、日志和公共契约。CLI 目前只加载并校验配置，完成后退出。MCP 传输、工具生成、终端、审批和批量调度留待 Phase 2 实现。

## 本地验证

使用 Node.js 22 和 pnpm 11.7.0。先设置环境变量 PANEL_API_KEY，示例地址不会被访问。

~~~sh
pnpm install --frozen-lockfile
pnpm build
node dist/index.js --config config.example.yaml
pnpm typecheck
pnpm lint
pnpm test
~~~

将示例复制为 config.yaml 后再填写本地配置。使用 ${NAME} 引用环境变量，${NAME:-fallback} 在变量未设置或为空时使用默认值。先解析 YAML 再替换字符串中的变量。环境变量中的 YAML 片段不会改变配置结构。相对文件路径以进程工作目录为准。

## 模块对接

- 从 src/types/index.ts 导入公共契约。配置加载使用 loadConfig(path)，返回完成校验及默认值填充的 AppConfig。成功加载后默认脱敏器会注册所有面板密钥和 HTTP 令牌。日志只写 stderr。
- 使用 new MultiPanelManager(config.panels) 构造管理器。resolvePanel(panelId, { isWrite }) 返回适配器。多面板写入必须显式指定 ID，读取未指定时要求有明确的默认面板。筛选器中 ID 与标签取交集，多个标签匹配任意一个即可，空数组不匹配任何面板。退出时调用并等待 manager.close()。
- 请求路径相对 /api/v2，查询参数单独放入 query。调用方需传递工具的 isWrite，特别是有副作用的 GET。只读 GET 遇瞬断、HTTP 502/503/504 最多追加两次请求，退避 100 和 200 毫秒。排队、退避、请求和响应读取共用一个超时预算。写入结果未知时，先查询状态核实。
- 默认每个面板并发 4，连续 3 次网络或服务端失败熔断 30 秒，之后允许一个请求探测。健康检查使用 GET /dashboard/base/os。响应默认限制为 16 MiB，maxBytes 可单独设置。下载返回原始文件的 base64、文件名、类型和字节数。
- **安全边界**　适配器响应和签名头只供内部代码使用。Phase 2 分发器应在模型输出、审计及截断前调用 defaultRedactor.redact(value).value。文件的 base64 不是脱敏结果，发送前须解码并检查内容，无法安全检查时只返回元信息。不要把原始配置、签名头或文件内容直接交给模型。
- HTTP 配置在非回环监听时要求 allow_remote_http 和 auth_token。默认验证面板 TLS 证书，私有 CA 通过 tls.ca_cert_path 指定。权限、审批和审计字段当前仅用于配置校验，尚无执行管道。
- 选用 @modelcontextprotocol/server 2.6.0 和 @modelcontextprotocol/node 2.1.3，分别提供 StdioServerTransport 和 NodeStreamableHTTPServerTransport。工具 searchHint 对应 _meta["anthropic/searchHint"]。
- specs/upstream/manifest.json 的 commit 对应 dev-v2 快照，tag 和 tagCommit 标识抓取时最新发布版。spec:fetch、spec:generate、spec:diff、spec:coverage 仅预留脚本名。

自动化测试在本机回环网络模拟 1Panel，未在真实 1Panel、Hermes 或微信环境实测。
