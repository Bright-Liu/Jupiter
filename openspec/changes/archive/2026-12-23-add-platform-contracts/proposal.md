## Why

多个生产服务（seat-router、assistant-adapter、agy-shell、seat-agent）与管理控制台要并行开发。台账事件结构、指标命名、错误码语义、关联 ID 头、会话缓存键和管理 API 契约如果由各服务自行定义，并行分支合并时会出现同名不同义的契约，联调阶段集中返工。

需要一个小型 change 先把这些跨服务契约冻结为单一来源，再放开并行支线。

## What Changes

- 新增 `shared/contracts/` 共享契约包（Node 22、TypeScript、Zod、Vitest），内容全部来自已定稿的设计与已实现的代码：
  - 错误码目录：以 add-platform-foundation 已实现的统一错误类型为基准提取，后续通道错误码标记 draft。
  - 台账事件 schema：按生产设计篇 §12.2 五字段组（关联、坐席、结果、用量、时间）。
  - 关联 ID 约定：`X-Request-Id`、`X-Oneapi-Request-Id` 与 `attempt_id` 语义。
  - 指标命名约定：`caller_id` 维度与 401、403、429、503 拒绝分类。
  - 会话缓存键格式与坐席身份七态枚举：按生产设计篇 §6.2。
  - 管理 API OpenAPI：按 add-platform-foundation 已实现的管理路由编写。
- 仓库根启用 npm workspaces（先纳入 `shared/*` 与 `web/*`，不改动 `services/*`）。各服务在各自 change 内接入 workspaces 与 contracts 依赖。

不在本 change 内：

- 修改任何现有服务的代码；服务接入 contracts 在各自 change 内完成。
- 台账数据库建表与查询 API（归 add-seat-ledger，迁移以本包 schema 为参照）。
- 调度参数、熔断参数、告警阈值等服务内部配置。
- 契约注册中心或运行时校验服务。

## Capabilities

### New Capabilities

- `platform-contracts`: 跨服务共享契约的类型化单一来源与变更纪律，覆盖错误码、台账事件、关联头、指标命名、缓存键与身份状态、管理 API 契约。

### Modified Capabilities

无。

## Impact

- 新增 `shared/contracts/` 与仓库根 package.json（workspaces：`shared/*`、`web/*`）；不改动 `services/` 下任何文件，不影响 add-platform-foundation 正在执行的 SDD。
- add-seat-ledger、add-seat-pool-scheduling、add-assistant-adapter、add-agy-runtime、add-admin-console 的规划均以本 change 产物为依赖输入。
- 管理 API OpenAPI 依赖 add-platform-foundation 管理 API 就绪（其 SDD Task 4）；未就绪时该任务标 blocked，其余任务不受影响。
- 错误码目录与 seat-router 已实现错误类型建立一致性校验，防止两处漂移。
