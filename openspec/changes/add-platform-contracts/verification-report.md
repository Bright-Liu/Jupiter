# add-platform-contracts 验证报告

日期：2026-12-22。执行环境：worktree `.worktrees/add-platform-contracts`（分支 `add-platform-contracts`，基于 master 385fbf9）。

## 验证结果

Task 3.1 三项全部通过：

- `npm run typecheck --workspace @jupiter/contracts`：通过。
- `npm test --workspace @jupiter/contracts`：7 个测试文件 41 项测试全部通过。
- `openspec validate add-platform-contracts --strict`：Change 'add-platform-contracts' is valid。
- 附加验证：`npm run build` 产出 `dist/` + `d.ts`（design.md D1 的构建产物要求）。
- `services/` 下零改动（`git status` 仅 tasks.md，符合 proposal Impact 约束）。

## 阻塞项（Task 2.6 管理 API OpenAPI）

- 状态：blocked，任务保持未勾选。
- 原因：OpenAPI 以已实现路由为准编写（design.md D4）。add-platform-foundation 的 SDD Task 4（管理路由）因模型侧 5 小时用量限额中断、零提交，seat-router 尚无任何管理路由注册。
- 处置：不写推测性路由冒充实现。foundation Task 4 完成后，在本 change 或其归档后的契约变更评审中补写 `openapi/admin-api.yaml`，并补路由清单一致性校验测试。

## 一致性校验说明

- 错误码目录：与 `services/seat-router/src/errors.ts` 的 AppErrorCode 联合类型、STATUS_BY_CODE、RETRYABLE_CODES 逐项一致（文本解析比对，测试 test/error-codes.test.ts）。实现侧变更会直接使测试失败，提示同步目录。
- 关联 ID：头名常量与字符约束与 `services/seat-router/src/correlation.ts` 一致（test/correlation.test.ts）。E6 结论（New API `logs.upstream_request_id` 回读 correlation_id）已标注在 src/correlation.ts 头部；E6 外部验收（foundation Task 11）待执行，最终以验收为准。

## 契约消费清单（供并行 change 规划引用）

| 消费方 | 消费条目 | 接线时机 |
| :--- | :--- | :--- |
| add-platform-foundation | 错误码目录（与 errors.ts 一致性已建立）；指标注册表 foundation 部分（任务 5.2 接线） | Task 5（模型接口与指标）开工时；管理路由完成后回填 2.6 OpenAPI |
| add-seat-ledger | 台账事件 schema（建库迁移以 schema 为参照）；关联 ID 契约；指标注册表 | ledger change 开工即引用 schema，不另定义表字段 |
| add-seat-pool-scheduling | 会话缓存键编解码；七态枚举；draft 码 identity_unavailable、channel_frozen_by_tos；指标 identity_state_count 与 slot 系列 | core 组（状态机、粘滞、熔断骨架）开工引用；policy 组 blocked-on-E3/E8 |
| add-assistant-adapter | 台账事件通道一形态（query_count）；关联 ID（new_api_request_id 回读）；draft 码 daily_quota_exhausted | adapter change 开工引用；draft 码使用前先走契约变更评审转正 |
| add-agy-runtime | 台账事件通道二 usage（六 token 字段 + quotatype）；错误码目录平台层 | agy-runtime change 开工引用 |
| add-admin-console | 错误码目录（错误码展示）；七态中文展示名 IDENTITY_STATE_LABELS；管理 API OpenAPI（blocked） | mock 阶段引用错误码与七态常量；管理页 live 接线等 2.6 补齐 |

规则提醒（openspec/config.yaml 并行拆分约定）：新 change 不得私自定义台账事件、错误码、关联头、指标名或会话缓存键；draft 错误码不在可用集合，使用前必须先转正。
