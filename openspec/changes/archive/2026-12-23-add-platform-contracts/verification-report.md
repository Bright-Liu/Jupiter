# add-platform-contracts 验证报告

日期：2026-12-22。执行环境：worktree `.worktrees/add-platform-contracts`（分支 `add-platform-contracts`，基于 master 385fbf9）。

## 验证结果

Task 3.1 三项全部通过：

- `npm run typecheck --workspace @jupiter/contracts`：通过。
- `npm test --workspace @jupiter/contracts`：7 个测试文件 41 项测试全部通过。
- `openspec validate add-platform-contracts --strict`：Change 'add-platform-contracts' is valid。
- 附加验证：`npm run build` 产出 `dist/` + `d.ts`（design.md D1 的构建产物要求）。
- `services/` 下零改动（`git status` 仅 tasks.md，符合 proposal Impact 约束）。

## Task 2.6 管理 API OpenAPI（2026-12-23 解封并完成）

- 状态：已验证，任务已勾选。执行环境：worktree `.worktrees/add-platform-contracts-2.6`（分支 `add-platform-contracts-2.6`，基于 master 053f73b）。
- 解封条件：add-platform-foundation 管理 API 已落地（f061da2 管理员认证与管理 API、审计查询；053f73b caller APIKey 鉴权），独立评审通过。
- 产物：`shared/contracts/openapi/admin-api.yaml`（OpenAPI 3.1，位置即 README 内容清单的既有约定）与一致性校验测试 `shared/contracts/test/admin-api-routes.test.ts`。
- 校验命令与结果：
  - `npm test --workspace @jupiter/contracts`：8 个测试文件 53 项全部通过，其中 admin-api-routes 12 项覆盖路径与方法双向比对、错误码双向比对、目录状态一致性、`$ref` 可解析性。
  - `npm run typecheck --workspace @jupiter/contracts`：通过。
  - `npm run build --workspace @jupiter/contracts`：通过。
  - `openspec validate add-platform-contracts --strict`：Change 'add-platform-contracts' is valid。
  - 变异校验：临时把文档中 `/admin/v1/audit` 改名后，测试按「路由→文档」与「文档→路由」两个方向各自失败，证明双向比对有效；已还原后复跑通过。
- 覆盖范围：`services/seat-router/src/admin/routes.ts` 注册的全部 9 条管理路由（callers 列表/创建/详情/更新/删除、keys 列表/创建/吊销、audit 查询）。
- 以路由实际行为为准记录的事实（未发现文档与路由冲突；以下行为容易误判为实现笔误，文档照实记录）：
  - 请求体字段为 camelCase（`callerId`、`rpmLimit`、`expiresAt`），响应 DTO 为 snake_case；
  - DELETE `/admin/v1/callers/{callerId}` 无正常响应，恒返回 409 `caller_delete_not_allowed`（一期不提供物理删除，停用走 PATCH status="disabled"）；
  - 管理面错误码（admin_unauthorized、admin_forbidden、invalid_request_body、invalid_audit_query、invalid_caller_input、invalid_key_input、caller_not_found、caller_conflict、caller_delete_not_allowed、key_not_found）是 errors.ts 注册表之外的带外码，不在错误码目录可用集合内；管理路由可触达的目录平台码仅 `internal_error`（500），文档状态与目录一致；
  - 审计查询参数 strict 校验：未知参数直接 400 `invalid_audit_query`，limit 缺省 50、上限 200；
  - key 明文 secret 仅在创建响应出现一次，列表与吊销响应均为不含 keyHash 的元数据。
- 遗留项：无。`services/seat-router/` 运行逻辑零改动。

## 一致性校验说明

- 错误码目录：与 `services/seat-router/src/errors.ts` 的 AppErrorCode 联合类型、STATUS_BY_CODE、RETRYABLE_CODES 逐项一致（文本解析比对，测试 test/error-codes.test.ts）。实现侧变更会直接使测试失败，提示同步目录。
- 关联 ID：头名常量与字符约束与 `services/seat-router/src/correlation.ts` 一致（test/correlation.test.ts）。E6 结论（New API `logs.upstream_request_id` 回读 correlation_id）已标注在 src/correlation.ts 头部；E6 外部验收（foundation Task 11）待执行，最终以验收为准。

## 契约消费清单（供并行 change 规划引用）

| 消费方 | 消费条目 | 接线时机 |
| :--- | :--- | :--- |
| add-platform-foundation | 错误码目录（与 errors.ts 一致性已建立）；指标注册表 foundation 部分（任务 5.2 接线） | Task 5（模型接口与指标）开工时；2.6 OpenAPI 已于 2026-12-23 回填 |
| add-seat-ledger | 台账事件 schema（建库迁移以 schema 为参照）；关联 ID 契约；指标注册表 | ledger change 开工即引用 schema，不另定义表字段 |
| add-seat-pool-scheduling | 会话缓存键编解码；七态枚举；draft 码 identity_unavailable、channel_frozen_by_tos；指标 identity_state_count 与 slot 系列 | core 组（状态机、粘滞、熔断骨架）开工引用；policy 组 blocked-on-E3/E8 |
| add-assistant-adapter | 台账事件通道一形态（query_count）；关联 ID（new_api_request_id 回读）；draft 码 daily_quota_exhausted | adapter change 开工引用；draft 码使用前先走契约变更评审转正 |
| add-agy-runtime | 台账事件通道二 usage（六 token 字段 + quotatype）；错误码目录平台层 | agy-runtime change 开工引用 |
| add-admin-console | 错误码目录（错误码展示）；七态中文展示名 IDENTITY_STATE_LABELS；管理 API OpenAPI（已就绪） | mock 阶段引用错误码与七态常量；管理页 live 接线引用 `openapi/admin-api.yaml` |

规则提醒（openspec/config.yaml 并行拆分约定）：新 change 不得私自定义台账事件、错误码、关联头、指标名或会话缓存键；draft 错误码不在可用集合，使用前必须先转正。
