## 1. 包骨架

- [x] 1.1 创建仓库根 package.json 与 npm workspaces（`shared/*`、`web/*`，不纳入 `services/*`），创建 `shared/contracts/` 工程（Node 22、TypeScript、Zod、Vitest、tsc 构建产物），预期 contracts 独立 `npm run typecheck` 与空测试通过，`services/` 下无任何文件改动。
- [ ] 1.2 建立契约来源映射（design.md D3 表落到各 schema 文件头部注释），预期每个契约文件标注来源章节或代码位置，可按来源复核。

## 2. 契约条目

- [ ] 2.1 实现错误码目录 schema（错误码、HTTP 状态、重试语义、通道归属、draft 标记），预期与 seat-router 已实现错误类型的一致性校验测试通过，draft 码不在可用集合内。
- [ ] 2.2 实现台账事件 schema（五字段组、六个 token 字段与 quotatype），预期禁存字段（员工邮箱、New API 令牌、提示词正文、员工金额）拒绝测试通过，通道一事件形态（无 token 数值、按次计数）可构造。
- [ ] 2.3 实现关联 ID 契约类型与常量（`X-Request-Id`、`X-Oneapi-Request-Id`、`attempt_id`、New API 请求标识），预期与 caller-access spec 语义一致并标注 E6 结论引用。
- [ ] 2.4 实现指标命名约定（统一前缀、snake_case、`caller_id` 标签、401/403/429/503 拒绝分类常量），预期按约定构造示例指标通过、未登记指标名校验失败。
- [ ] 2.5 实现会话缓存键编解码（caller_id、会话标识、身份标识编码规则）与七态枚举，预期编解码往返测试通过、非法字段构造失败、未知状态值校验失败。
- [ ] 2.6 编写管理 API OpenAPI 文档（依赖 add-platform-foundation 管理 API 就绪，未就绪时标 blocked 并记入验证报告），预期 OpenAPI 路径清单与 seat-router 注册的管理路由一致性校验通过。

## 3. 验证与交接

- [ ] 3.1 运行 contracts 范围 `npm run typecheck`、`npm test` 与 `openspec validate add-platform-contracts --strict`，预期全部通过。
- [ ] 3.2 在验证报告登记各并行 change 的契约消费清单（消费哪些条目、何时接线），预期 add-admin-console 与各后端 change 规划时可直接引用。
