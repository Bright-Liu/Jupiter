# Proposal: add-contracts-neutral-artifacts

## Why

契约的 TypeScript 运行时正本目前是 Zod，语言中立工件只有管理 API 一份 OpenAPI。台账查询 API 没有 OpenAPI——`add-console-ledger-live`（2026-12-24 已合并归档）实施时台账 client 只能对源码抄路径、参数与字段；台账事件、错误码、身份状态、缓存键与指标定义没有 JSON Schema 和跨语言测试向量，错误码与指标的实际目录值也没有中立数据。后端终态方向已定为 Go（团队主语言），scheduling core 组2-4 已于 2026-12-24 合并 master：Go 重构与已合并的 scheduling 代码都以这批契约为输入。缺中立工件，语言切换与并行开发都得从 TypeScript 代码里逆向契约。

## What Changes

- 新增台账 API 的 OpenAPI 文档 `shared/contracts/openapi/ledger-api.yaml`，覆盖 seat-ledger 的 8 条路径共 9 个操作（attempts 列表与详情、aggregate 两查询、snapshots 查询与创建、reconciliation 查询、对账触发 run 与 newapi-import 导入）。每个操作写全参数、POST 请求体、成功响应结构、错误响应、Bearer admin/ops 角色语义与统一错误信封；health/metrics 不入文档，与管理 API 口径一致。
- 新增台账 API 一致性测试：复刻 `admin-api-routes.test.ts` 的文本解析机制（只读 `services/seat-ledger/src/` 源码、不 import、不加 service 依赖），双向比对路由、`x-allowed-roles` 与台账局部错误码。
- 从 Zod 正本用 zod 4 原生 `z.toJSONSchema` 生成 JSON Schema 工件，提交到 `shared/contracts/schemas/`：台账事件（channel1/channel2）、错误码条目、身份状态枚举、会话缓存键分量、指标定义；漂移检查保证工件与源 schema 同步。
- 额外生成 `shared/contracts/data/error-codes.json` 与 `data/metrics.json`，包含实际错误码目录（含 draft 标记、HTTP 状态、重试语义）与指标目录，而不只是条目结构。目录数据同样做漂移检查。
- 新增黄金测试向量（JSON 夹具），分两类：`schema` 类（合法事件、未知字段与禁存字段拒收、缺必填、非法时间、缓存键分量、七态枚举）由 Zod 与 ajv 双消费同判；`policy` 类（draft 错误码不可用、可用码与未登记码判定、缓存键构造/解析）由 TypeScript 逻辑与生成的目录数据判定，未来 Go 读取同一夹具和数据。
- ajv 与 `ajv-formats` 为 `shared/contracts` 的 devDependency（动根锁文件，纯增量，合并门处理）。
- 把 `admin-api-routes.test.ts` 中名不副实的“唯一文档”断言加强为 OpenAPI 文件精确集合 `{admin-api.yaml, ledger-api.yaml}`。

实施启动门：原门为等 `add-assistant-adapter` 阶段二分支 `add-assistant-adapter-3x` 合并 master（目录不相交，但两边都动根锁文件，串行合并免冲突）。该分支已于 2026-12-24 并入 master，add-assistant-adapter 已归档，门已满足，可直接开工。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `platform-contracts`: 追加三条 Requirement——**台账 API 契约**（完整 OpenAPI、路由/角色/局部错误码一致性）、**语言中立契约工件**（Zod 为 TypeScript 侧唯一手工正本，JSON Schema 与实际目录数据为生成提交工件，漂移检查守护）、**黄金测试向量**（schema 类双消费同判，policy 类共享目录数据与预期）。现有 Requirement 的行为不变。

## Impact

- 代码落点全部在 `shared/contracts/`（`openapi/`、`schemas/`、`data/`、`fixtures/`、`scripts/`、`test/`）；MUST NOT 修改 `services/` 与 `web/` 下任何文件——一致性测试以纯文本读取 `services/seat-ledger/src/` 的路由、守卫与错误码注册，与 admin-api 一致性测试读 seat-router 的既有机制相同。
- 根 `package-lock.json`：ajv 与 ajv-formats 的 devDependency 纯增量。
- 直接消费方：`add-console-ledger-live` 已合并归档的台账 client（ledger-api.yaml 作为事后对照与回归守护物）、已合并 master 的 scheduling core 组2-4 与 capacity manual（身份状态/缓存键/指标 schema 与目录数据为其输入）、未来 Go 重构（JSON Schema、目录数据与向量直接复用）。
- 对已合并代码零影响：本 change 不改契约语义与会话键格式，代码落点全部为 `shared/contracts/` 新增子目录，已合并的 scheduling 与 capacity 代码无需任何改动。
- 排除项（本 change 不做，留档防顺手带回）：
  - channel1 OpenAI 接口剖面（`add-assistant-adapter` 任务 3.3 HTTP 入口已于 2026-12-24 落地，前置条件已满足，仍不纳入本 change）。
  - 368 行 JS 迁移转 SQL（与 scheduling core 1.1 同写 `services/seat-router/migrations/`，撞目录）。
  - seat-router 准入行为向量抽取（归未来 Go 重构阶段一；原与 adapter-3x 实施冲突，该分支已于 2026-12-24 合并）。
  - agy-shell/seat-agent 进程契约（等通道二实弹钉协议事实）。
  - `usageSource: intermediate` 防双计与 `usage.raw` 日志剥离（属于 agy-shell 事件映射层，不是 contracts 台账事件 schema 的规则；前者由 agy-runtime 测试负责）。
  - `*_local` 错误码后缀（目前只是 seat-agent 计划约定，contracts 与已实现代码均无此规则；归对应运行时 change 决定）。
  - seat-ledger 6 个局部错误码是否收编进全局 `ERROR_CODE_CATALOG`（本 change 只在 ledger OpenAPI 与一致性测试中如实记录，不改全局目录语义）。
  - 调度五类状态（认证宽限、人机验证、模型封锁、整池/通道熔断、调度事件）的键格式契约：按 add-seat-pool-scheduling 的 D1 偏差（已登记于其验证报告），这五类状态落 PG 表而非 Redis 键（迁移 20261223000001、20261224000001），contracts 不为其定义键格式；会话缓存键 schema 不构成调度状态存储全集。契约级归位如需，归未来 change。
