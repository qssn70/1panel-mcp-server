## 改动说明

<!-- 请简明说明本次 PR 解决的问题、实现思路及核心改动点 -->

## 关联 Issue

<!-- 如适用，填写 Closes #123 或 Related #123 -->

## 改动类型

- [ ] 缺陷修复（`fix`）
- [ ] 新功能（`feat`）
- [ ] 文档与示例更新（`docs`）
- [ ] 上游 1Panel 规范同步 / 翻译修正（`specs`）
- [ ] 重构 / 工程治理 / CI（`refactor` / `chore` / `ci`）

## 验证方式

<!-- 说明你执行的命令、新增或修改的测试用例，以及测试结果 -->

- [ ] `pnpm typecheck` 通过
- [ ] `pnpm lint` 通过
- [ ] `pnpm build` 通过
- [ ] `pnpm test` 通过
- [ ] 如修改 `specs/` 或 `src/codegen/`：已运行 `pnpm run spec:generate` 且 `src/generated/` 与 `docs/api-coverage.md` 无未提交差异

## 自检清单

- [ ] 遵循代码规范，未使用 `console.*`（服务端日志统一经 `stderr` 输出）
- [ ] 已同步更新相关文档（`README.md`、`docs/`、`config.example.yaml`、`CHANGELOG.md`）
- [ ] 已确认 diff 中无真实 API 密钥、Token、私钥、个人域名或本机绝对路径
- [ ] 如涉及权限、审批、脱敏、跨服防护或终端会话行为，已补充对应测试与安全影响说明
