# @jupiter/contracts

Jupiter 跨服务共享契约的单一来源。错误码、台账事件、关联 ID、指标命名、会话缓存键与坐席身份状态、管理 API 契约都在这里定义，各服务与管理控制台从这里引用，禁止在服务内私自另定义（并行拆分约定，见 `openspec/config.yaml`）。

## 内容清单与来源

| 契约条目 | 文件 | 来源 |
| :--- | :--- | :--- |
| 错误码目录 | `src/error-codes.ts` | seat-router 已实现错误类型（foundation SDD Task 1）；通道错误码标 draft |
| 台账事件 schema | `src/ledger-event.ts` | 生产设计篇 §12.2 五字段组表 |
| 关联 ID 约定 | `src/correlation.ts` | caller-access spec 请求关联需求与 `services/seat-router/src/correlation.ts`；E6 结论 |
| 指标命名约定 | `src/metrics.ts` | 生产设计篇 §12.2 指标表 + platform-operations 可观测需求 |
| 缓存键与七态枚举 | `src/session-keys.ts`、`src/identity-state.ts` | 生产设计篇 §6.2 池身份状态机 |
| 管理 API OpenAPI | `openapi/admin-api.yaml` | seat-router 管理路由（foundation SDD Task 4 产物） |

每个契约文件头部有同一张来源映射注释，可按来源复核。

## 消费方式

- 消费方在自己的 change 内把 `@jupiter/contracts` 以 workspace 依赖加入本包 `package.json`（如 `"@jupiter/contracts": "^0.1.0"`），无需发布 registry。
- 包以 `dist/` + `d.ts` 构建产物对外，先用仓库根 `npm run build` 构建；Vitest/tsx 场景也可以用别名直连 `src/` 源码。
- Zod schema 同时是运行时校验器与类型来源（`z.infer`），消费方不要绕开 schema 手写同名字段类型。

## 变更纪律

- 契约条目的新增与破坏性变更走 OpenSpec change 评审（proposal 更新对应 capability spec），不用 semver 表达。
- 调度参数、熔断参数、告警阈值、数据库名与 Redis 键前缀等部署配置不进本包；只有键的**格式**契约进本包（design.md D5）。
