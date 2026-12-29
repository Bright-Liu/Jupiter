# Tasks

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

> 执行约定（立项评审通过后生效）：按全局 worktree 纪律建 `.worktrees/complete-capacity-runtime` 与任务分支；与 add-seat-dispatch 串行，先 rebase 到含其代码的最新 master。本地验证命令：`services/seat-router` 下 `npx vitest run` 与 `node_modules/.bin/tsc --noEmit`；仓库根 `npx openspec validate complete-capacity-runtime --strict`（勿用 `--all`）；`shared/contracts` 下 `npm test` 与 `npm run gen:artifacts`。真实 PG/Redis 集成与迁移沿用 DEFERRED 九江真机约定，本地不启容器。

## 1. 正确性与并发：配置更新行锁（#30）

- [x] 1.1 `CapacityConfigRepository` 新增 `getForUpdate()`：`SELECT <CONFIG_COLUMNS> FROM capacity_config WHERE config_key='global' FOR UPDATE`，列集合与行映射复用现有 `CONFIG_COLUMNS`/`toConfig`，不新增第二份列清单。
  - 预期：方法只接受 `QueryRunner`（事务客户端），无行时返回 null；SQL 文本含 `for update` 且参数化无字符串拼接。
  - 验证：`node_modules/.bin/tsc --noEmit` 通过；新增单元测试用 fake runner 捕获 SQL，断言 `/for update/i` 命中且 WHERE 条件为 `config_key = 'global'`。
- [x] 1.2 `CapacityControlService.updateConfig` 事务体首读从 `tx.config.get()` 改为 `tx.config.getForUpdate()`，保持「取锁读 before → merged 上限校验 → put → 审计 → capacity_config_updated 事件 → COMMIT」顺序；纯形状/值域/mode 词法校验保留在 `BEGIN` 前，auto 模式仍返回 400 `invalid_capacity_params`。
  - 预期：并发 PATCH 同一 global 行被行锁串行，后到者在锁释放后读到新 before，不会两个事务都基于旧版本通过越限校验；校验失败仍 ROLLBACK，零 put/audit/event。
  - 验证：fake `Pool`/`PoolClient` 脚本化事务测试断言查询次序为 `BEGIN` → 含 `FOR UPDATE` 的 select →（校验通过时）insert/upsert；既有 capacity 单元测试全绿。
- [x] 1.3 新增并发单元测试 `test/unit/capacity-config-lock.test.ts`：用可门控的 fake 锁/延迟 QueryRunner 让两个 `updateConfig` 交错，断言临界区（读-校验-写）不重叠，且第二个事务按第一个提交后的现状判定（越 merged 上限时抛 `invalid_capacity_params`、无写入）。
  - 实施注记（2026-12-28）：单测含 5 轮稳定性循环；并发 inject 用例随 1.4 留真机执行。
  - 预期：不依赖真实 PG 即可稳定复现锁行为断言；测试不使用真实定时器睡眠。
  - 验证：`npx vitest run test/unit/capacity-config-lock.test.ts` 连续运行多次通过（无偶发时序失败）。
- [ ] 1.4 在 `test/integration/capacity-admin-api.test.ts` 补真 PG 并发用例（DEFERRED 九江执行）：两个 admin PATCH 并行修改同一配置（如一个上调 activeTarget、一个收紧 maxActiveIdentities），断言 version 不丢失更新、越界请求得到 400 且审计/事件只记录成功提交；补一条「空表首次并发 PATCH」用例验证 ON CONFLICT 串行与重试后成功。
  - 预期：真机 `DATABASE_URL/REDIS_URL npm run test:integration -- capacity-admin-api` 全绿；本地不执行。
  - 验证：九江真机命令输出含新增用例 passed；若暴露 design D2 未覆盖的交错，回填 design 与本任务注记。

## 2. 排空去重、取消与选择器接线（#31、#32）

- [x] 2.1 新增前向迁移 `services/seat-router/migrations/20261228000001_capacity_drain_cancel.js`：把 `capacity_drains.status` CHECK 扩为 `draining/completed/timeout/cancelled`（先以真机 `\d seat_control.capacity_drains` 核对约束实际名，惯例名 `capacity_drains_status_check`）；建索引前把同 `(scope,target_id)` 重复 active 行中除最小 `drain_id` 外的行确定性更新为 `cancelled` 并补 `finished_at`；创建 partial unique index `capacity_drains_active_target_uidx ON capacity_drains (scope, target_id) WHERE status='draining'`。仅 up 无 down。
  - 实施注记（2026-12-28）：迁移文件 + 结构断言本地完成（CHECK 扩值/存量去重/partial index）；migrate 首跑与复跑输出在九江真机核对（5.2）。
  - 预期：`npm run migrate` 首跑输出 `Processed migration: 20261228000001-capacity-drain-cancel`，复跑 `No migrations to run!`；`\d` 可见新 CHECK 与索引；`test/integration/migrations.test.ts`、`capacity-repositories.test.ts` 真机通过。
  - 验证：九江真机迁移与集成输出；迁移文件本地通过 `node --check` 语法检查。
- [x] 2.2 仓库层扩展 `CapacityDrainRepository`：`DrainStatus` 与记录联合类型加 `'cancelled'`；新增 `findActiveByTarget(scope, targetId)`（`status='draining' ORDER BY drain_id LIMIT 1`）；新增 `cancel(drainId, finishedAt)`（条件 `WHERE drain_id=$1 AND status='draining'` 更新 cancelled 并写 finished_at，RETURNING 全列，输家返回 null）。
  - 预期：全部 SQL 参数化；`cancel` 不覆盖 completed/timeout 行（条件 UPDATE 匹配 0 行）。
  - 验证：tsc 通过；仓库单测/集成覆盖条件更新与行映射（cancelled 行 `finishedAt` 为 Date）。
- [x] 2.3 排空提交活跃去重：`CapacityDrainService.requestIdentityDrain` 与 `requestPodDrain` 在身份/参数校验后、`create` 前调 `findActiveByTarget`，命中抛 409 `drain_conflict`（reason 含 scope/target 与 active drain id，错误体必带 `active_drain_id`）；`create` 捕获 pg `23505` 且约束为 `capacity_drains_active_target_uidx` 时在事务回调内转同一 `drain_conflict`，外层 ROLLBACK。
  - 实施注记（2026-12-28）：单元覆盖预检命中、23505 转换（activeDrainId 兜底 null）与他索引冲突重抛；真机并发双提交在 5.2。
  - 预期：同一 target 已有 draining 任务时重复 POST `/admin/v1/capacity/drain` 返回 409，不产生第二任务行、审计行或 drain_requested 事件；并发双提交在索引兜底时恰有一行成功。
  - 验证：扩展 `test/unit/capacity-drain.test.ts` 覆盖预检命中与 23505 转换（fake tx 可注入 unique violation）；真机集成用例统一在任务 5.2 执行。
- [x] 2.4 实现取消域方法 `CapacityDrainService.cancelDrain(actor, drainId, input, ctx)`：404 `drain_not_found`；cancelled 幂等返回原记录且零写入；completed/timeout 抛 409 `drain_conflict`（reason 含当前终态）；draining 在事务内 `cancel()` + 审计（action `capacity.drain`，afterData 含 drainId/scope/targetId/status/reason）+ `drain_cancelled` 事件（beforeState draining、afterState cancelled）；条件 UPDATE 落败时重读取行按终态分支处理。
  - 预期：取消只改 drain 行与审计/事件，不调 `identities.update`、不写 Redis frozen（等待中的身份本就未下线）。
  - 验证：单元测试覆盖 draining 取消、重复取消幂等、终态取消 409、不存在 404、并发落败重读五条路径，并断言零身份/Redis 写。
- [x] 2.5 注册取消端点 `POST /admin/v1/capacity/drain/:drainId/cancel`：admin only；`:drainId` 非正整数返回 400 `invalid_capacity_params`；可选 body 用新增 `capacityDrainCancelBodySchema = z.strictObject({ reason: z.string().min(1).max(512).optional() })`，body 缺省合法、形状错 422 `invalid_request_body`；成功返回 200 `{ drain: drainDto(record) }`；`CAPACITY_EVENT_KINDS` 追加 `drain_cancelled`，drain DTO/status 联合透出 `cancelled`。
  - 实施注记（2026-12-28）：409 错误体经路由层 withDrainConflictBody 渲染 active_drain_id（统一 errorHandler 无扩展体机制，shared/admission 不在本 change 范围）。
  - 预期：ops token 调用得 403 `admin_forbidden`；GET `/capacity/drain` 列表与 GET `/capacity/events?kind=drain_cancelled` 可见取消结果。
  - 验证：fastify inject 或集成测试覆盖鉴权、参数、200/404/409/422 与事件过滤；OpenAPI 任务 5.3 同步文档。
- [x] 2.6 新增 draining 身份集合 provider（建议 `capacity/draining-targets.ts` 导出 `createDrainingIdentityProvider`）：活跃 identity drain 的 targetId 直接入集；活跃 pod drain 的 targetId 集合经 `identities.list()` + `store.getState` 映射为 `state.pod` 命中的身份并集；输出 `() => Promise<ReadonlySet<string>>`，供 `DrainExclusionSelector` 构造注入。
  - 预期：fake drains/identities/store 单测覆盖身份直取、Pod 并集、无活跃任务返回空集、state=null 跳过四类行为；provider 不修改任何状态。
  - 验证：`npx vitest run` 新单测通过；tsc 通过。
- [x] 2.7 派发链接入（在 add-seat-dispatch 合并 rebase 后执行）：`DispatchService` 的字段与构造参数 selector 类型放宽为新导出的 `DispatchSelector = Pick<CandidateSelector,'select'>`；`server.ts#assembleDispatchStack` 构造裸 `CandidateSelector` 后，按 `config.capacityDrainGateEnabled`（任务 2.8）决定是否包 `DrainExclusionSelector`（inner=裸 selector，drainingIdentityIds=provider，metrics sink=CapacityMetrics 的排除计数方法，任务 3.5），再注入 `DispatchService`。
  - 实施注记（2026-12-28）：本分支基于已含 add-seat-dispatch 的 master 0df6bbc，无需再 rebase；metrics sink 用结构化最小类型注入。
  - 预期：draining 身份与 draining Pod 上身份不出现在派发 candidates，而在 excluded 中带 `reason='draining'`；开关 false 时装配与今天完全一致且不构造 provider。
  - 验证：新增/扩展 dispatch 层单测：包装链下候选被滤；`test/unit/capacity-drain.test.ts` 既有 DrainExclusionSelector 三组用例保持绿；`npx vitest run test/unit/chat-dispatch.test.ts test/unit/scheduling-dispatch-service.test.ts`（若文件名以仓库实际为准）全绿。
- [x] 2.8 配置开关 `CAPACITY_DRAIN_GATE_ENABLED`：`src/config.ts` EnvSchema 用 `z.enum(['true','false']).optional()` 解析并映射为 boolean，缺省 true；非法值走 ConfigError 且消息只含变量名；`AppConfig` 增 `capacityDrainGateEnabled: boolean` 并补 `config.test.ts` 用例（缺省 true、'false' 关闭、'1'/'yes'/空串拒绝）。
  - 预期：配置非法时进程启动失败并报缺失/非法变量名，不回显变量值；部署模板/README 的环境变量说明在 apply 期按 deploy 归属同步（若 deploy/ 改动划归部署 change，在其任务中登记依赖，本任务只保证 config 与 README 中 seat-router 段）。
  - 验证：`npx vitest run test/unit/config.test.ts` 与 tsc 通过。
- [x] 2.9 在途/粘滞会话不迁移测试：在 dispatch 相关单测中构造粘滞绑定指向 draining 身份，断言该回合不调用 seat-agent、不产生重绑定事件、原绑定保留、返回无可用身份；另构造「回合进行中提交 drain → 回合正常结束释放租约 → GET drain 惰性收尾 completed」的服务级用例（可复用 capacity-drain fake 夹具）。
  - 预期：draining 只挡新选择，不中断在途回合，不触发会话迁移；drain 完成语义不变。
  - 验证：新增用例通过且既有粘滞/取消传播测试不回归。

## 3. 容量指标装配与周期上报（#33）

- [x] 3.1 契约先行：`shared/contracts/src/metrics.ts` 的 `METRIC_CATALOG` 追加 `jupiter_drain_excluded_total`（type `counter`、labels `[]`、description 说明为 DrainExclusionSelector 移除候选累计、source 标 `complete-capacity-runtime #32`）；在 `shared/contracts` 执行 `npm run gen:artifacts` 重新生成 `data/metrics.json` 与相关 JSON Schema 工件。
  - 预期：`git status`（apply 分支）显示正本与生成工件同步变更；metricNameSchema 接受新名、拒绝私造名的既有测试仍绿。
  - 验证：`cd shared/contracts && npm test` 全绿（含工件漂移检查）；`npm run typecheck` 通过。
- [x] 3.2 `CapacityMetrics` 增加第五个指标：构造 counter `jupiter_drain_excluded_total`（无标签，注册到注入 Registry，构造期契约校验扩到五个名字），新增 `recordExcluded(count: number): void`（count>0 时 `inc(count)`，0/负数不写）；`DrainExclusionSelectorDeps` 增加可选最小 sink `{ recordExcluded(count: number): void }`，过滤后实际移除数 >0 时调用。
  - 预期：未注入 sink 的既有构造与 `capacity-metrics.test.ts` 四 gauge 用例零改动通过；新 counter 有独立单测断言累计值与「零移除不 inc」。
  - 验证：`npx vitest run test/unit/capacity-metrics.test.ts test/unit/capacity-drain.test.ts` 通过。
- [x] 3.3 周期采集 reporter（新增 `capacity/capacity-metrics-reporter.ts` 或等价内聚模块）：依赖 `{ snapshot(): Promise<CapacitySnapshot>; metrics: CapacityMetrics; intervalMs: number; logger? }`，提供 `tick()`（snapshot 后 `observeCapacity`）、`start()`（立即一次异步 tick + `setInterval`，timer `.unref()`）、`stop()`（clearInterval）；tick reject 时 `logger.warn` 吞错，不影响 HTTP 进程。
  - 预期：fake 定时器单测验证 start 后按间隔调用、stop 后不再调用、snapshot 抛错不逃逸且调用 warn；不使用真实 60s 等待。
  - 验证：新增 reporter 单测通过。
- [x] 3.4 `server.ts` 装配：在 capacity 路由注册前用 `metrics.registry` 构造唯一 `CapacityMetrics` 实例，传入 `registerCapacityAdminRoutes`  deps（含 `CAPACITY_METRICS_INTERVAL_MS` 解析值与 logger）；注册函数内部共享同一 `CapacitySnapshotService` 并启动 reporter，返回 `{ stopCapacityMetrics }`；`createShutdownRunner`/`ShutdownComponents` 接入该 stop（app.close 后、closeDb 前执行）。`AppConfig` 增 `capacityMetricsIntervalMs`（`CAPACITY_METRICS_INTERVAL_MS` coerce 正整数，缺省 60000）并补 config 单测。
  - 预期：全进程 capacity gauge/counter 只注册一次（无 prom-client 重复注册异常）；SIGTERM 关停序列清理 timer；未传 metrics 的测试装配不启动 interval（既有 fastify inject 集成不受影响）。
  - 验证：tsc 与 `npx vitest run` 全绿；`test/unit/graceful-shutdown.test.ts` 扩展或新增用例验证 stop 被纳入关停。
- [x] 3.5 `/metrics` 可测性：扩展指标测试，构造 `ServiceMetrics` + `CapacityMetrics`，observe 固定快照夹具后断言 `metrics.render()` 文本含四个 gauge 名、正确标签（`jupiter_slot_capacity{pod="..."}`）与值，以及 `recordExcluded` 后的 `jupiter_drain_excluded_total`；经 `buildApp` + `registerMetricsRoute` 的 fastify inject 用例断言 GET `/metrics` 200 且 content-type 为 prom 文本。
  - 预期：无需真实 PG/Redis 即可在单测验证指标输出；集成 `test/integration/metrics.test.ts` 可在真机补一条「启动周期 tick 后 /metrics 含容量序列」用例（DEFERRED 九江）。
  - 验证：本地 `npx vitest run test/unit/metrics.test.ts test/unit/capacity-metrics.test.ts` 通过。
- [x] 3.6 更新 `src/observability/metrics.ts` 约 41 行过时注释：说明 add-seat-dispatch 后派发链已接入，而 `jupiter_model_requests_total` 的 `channel` 标签仍固定 `unrouted`（`UNROUTED_CHANNEL`），真实通道维度待后续 change；不改运行逻辑。
  - 预期：注释与 `observeResponse` 当前实现一致；grep 不再出现「dispatch（通道调度）尚未接入」表述。
  - 验证：`npx tsc --noEmit` 与 `npx vitest run test/unit/metrics.test.ts` 通过。

## 4. 硬上限裁决与落地（#34，4.0 为先行规格裁决）

- [x] 4.0 【先行裁决，apply 第一步】按 design D6 冻结四条上限裁决，并在用户批准后修订 add-capacity-control 未归档工件：替换 `openspec/changes/add-capacity-control/specs/capacity-control/spec.md` Requirement「硬上限与登入速率」正文为 design D6.1 建议文本（≤500 字符，含 SHALL/MUST），把 Scenario「登入速率达到上限」改写为「登入管道未接线时返回诚实桩与 dataQuality 标记」；更新 `openspec/changes/add-capacity-control/tasks.md` 1.3 注记（active/slot 已执行、turnover 估算判定、login 桩待管道）与 2.4 的 DEFERRED 指向（由已归档 add-admin-console 改为 complete-console-operations）。
  - 实施注记（2026-12-28）：openspec validate add-capacity-control --strict 通过（Change is valid）。
  - 预期：规格不再声称 login budget 已被强制；本 change 的 `capacity-runtime` spec 第 6 条成为运行时验收；两处 openspec strict 校验均通过。
  - 验证：`npx openspec validate add-capacity-control --strict` 与 `npx openspec validate complete-capacity-runtime --strict` 均输出 valid；人工核对 Requirement 正文字符数 ≤500。
  - 纪律：实施期间独占 `openspec/changes/add-capacity-control/` 目录，串行纪律照 proposal 合并顺序条目。
- [x] 4.1 `max_total_slots` 配置收紧守卫：`CapacityControlService` 注入槽位总和读取面（复用 `StaticSlotCapacitySource` 或最小 `() => Promise<number>`，由 `SLOT_CAPACITY_PODS` map 求和）；事务内 `getForUpdate` 后，当 patch 触及 `maxTotalSlots`（或与 active 检查同批）用 merged 终态配置跑 `checkSlotCapacity(currentDeclaredTotal, limits)`，越界抛 400 `invalid_capacity_params`（reason 含 `max_total_slots` 与观测/上限值）；下调或未触及该字段不拦。
  - 预期：把 maxTotalSlots 收紧到低于当前 `SLOT_CAPACITY_PODS` 声明总和时被拒；提高或等值放行；不影响 active_target 既有检查。
  - 验证：新增单元测试覆盖等号放行、低于观测拒绝、未触及不检查；`npx vitest run` 相关套件通过。
- [x] 4.2 Pod 扩容事件投影校验：`podScaleEventBodySchema` 增加可选 `slots: z.number().int().positive().optional()`（strictObject 保持封闭）；`submitPodScaleEvent` 事务内读 config（无行则跳过强制，保持默认 0 配置下既有留痕行为），当 `slots` 提供且 config 存在时以「当前静态槽位总和 + slots」为 projectedTotal 跑 `checkSlotCapacity`，越界 400 且零事件/审计写入；未提供 slots 时维持现有 advisory-only 留痕与 201 回执。
  - 预期：超 `max_total_slots` 的扩容投影被拒并给出上限名；不带 slots 的旧调用方完全兼容；事件回执事务（currval 读回）行为不变。
  - 验证：单元测试覆盖投影越界/边界/无 config/无 slots 四分支；真机集成补 400 与 201 用例（DEFERRED 九江）。
- [x] 4.3 turnover 真实计数与评估：`CapacityDrainRepository.countCompletedIdentitySince(since: Date)` 执行 `SELECT count(*) ... WHERE scope='identity' AND status='completed' AND finished_at >= $1`（count 字符串转 number）；`CapacityControlService.evaluateTurnover()` 取 config（null 时 activeTarget/threshold 为 null、`enforced=false`）与近一小时计数，调 `checkTurnover(turns, activeTarget ?? 0, limits)`；GET `/capacity` 响应追加 `turnover` 块（字段见 design D6，含 `basis:'completed_identity_drains_1h'`）。
  - 实施注记（2026-12-28）：GET /capacity turnover 块与排空 202 limit_warnings 集成断言已写，真机执行归 5.2。
  - 预期：计数只含已完成身份排空（cancelled/timeout/pod 不计）；config 缺失时端点仍 200 且字段为 null/0/false；DTO snake_case 与 design 一致。
  - 验证：fake drains 仓库单测覆盖窗口过滤、scope/status 过滤、阈值 exceeded 边界（等号不超）、config null；fastify inject 断言响应键集合只增不改。
- [x] 4.4 排空响应 turnover 警告：身份排空 POST 成功返回前计算投影值 `turnsLastHour + 1` 的 `checkTurnover`，越阈值时在 202 响应追加 `limit_warnings: [{ code:'max_identity_turnover', reason }]`；不阻断 drain 创建与收尾；Pod 排空与不越限时 `limit_warnings` 为空数组（字段稳定）。
  - 预期：安全排空永远不会因 turnover 警告被拒；警告原因含阈值与 active_target 口径。
  - 验证：扩展 `capacity-drain.test.ts`/路由测试断言越阈值有 warning 但 drain 行正常创建，未越限为空数组。
- [x] 4.5 login/queue 诚实桩保持：不替换 `stubLoginMetrics`/`stubQueueMetrics`，不接任何猜测数据源；GET `/capacity` 与 `/recommendations` 继续原样透出 `data_quality`（`dispatch_rejects_no_queue_subsystem`、`login_pipeline_not_wired_stub`、`baseline_not_established_e7_pending`）；如新增 turnover/slot 说明字段，只能追加独立键，不得修改三注记逐字值。
  - 预期：桩读数恒为 queueDepth=0/waitP95=null/logins=0/failureRate=null 且 dataQuality 标记存在；代码评审中无「真实登入已统计」类误导注释。
  - 验证：`capacity-snapshot.test.ts` 既有 dataQuality 逐字用例保持绿；新增响应字段契约在 5.3 OpenAPI 固化。

## 5. 测试、契约扩展与控制台接口核对

- [x] 5.1 本地全量回归：`services/seat-router` 下 `npx vitest run`（预期文件/用例数只增不减，全绿）与 `node_modules/.bin/tsc --noEmit`（退出码 0 无输出）；`shared/contracts` 下 `npm test` 与 `npm run typecheck` 全绿。
  - 实施注记（2026-12-28）：seat-router vitest 45 文件 546 测试全绿 + tsc 无输出；shared/contracts vitest 14 文件 260 测试全绿 + tsc 无输出 + gen:artifacts 无未预期 diff。集成结果未伪造，DEFERRED 项见 5.2。
  - 预期：无新增 type 错误、无 prom-client 重复注册、无契约工件漂移。
  - 验证：保存命令输出摘要（通过数/退出码）供 apply 收尾的验证报告引用；不伪造未执行的集成结果。
- [ ] 5.2 真机集成（DEFERRED 九江，用户批准且现场可用后）：`DATABASE_URL/REDIS_URL npm run test:integration` 至少覆盖 capacity-admin-api（配置并发 PATCH、重复 drain 409、cancel 全流程、ops 403、turnover 字段、pod-scale slots 400、/metrics 容量序列）、capacity-repositories（迁移建表/CHECK/partial index/新仓库方法往返）、migrations（幂等记账）；按 add-capacity-control verification-report 第 7 节顺序先迁移后测试。
  - 预期：全绿或失败项有新登记的已知限制；不把 DEFERRED 项在 tasks 上勾选为通过。
  - 验证：真机输出与 `\dt seat_control.capacity_*`、`\d capacity_drains` 结构核对记录。
- [x] 5.3 新增容量 OpenAPI 契约 `shared/contracts/openapi/capacity-api.yaml` 与一致性测试：覆盖八端点（原七端点 + `POST /admin/v1/capacity/drain/{drainId}/cancel`），逐操作声明路径参数、请求体（camelCase）、200/201/202/400/401/403/404/409/422/500 响应与 `x-error-codes`、`x-allowed-roles`；错误码集合含 `drain_conflict`、`drain_not_found`、`identity_not_found`、`invalid_capacity_params`、`invalid_capacity_query`、`admin_unauthorized`、`admin_forbidden`、`invalid_request_body`、`internal_error`；头部说明管理面带外码不进 ERROR_CODE_CATALOG（同 admin-api.yaml 先例）。新增测试文本解析 `capacity-routes.ts` 注册与 YAML 双向比对（参照 `admin-api-routes.test.ts`，不要求覆盖 scheduling-routes）。
  - 实施注记（2026-12-28）：mutation 校验通过（删 pod-scale-events 路径 → 2 用例变红 → 恢复全绿）；admin-api-routes.test.ts 两文档断言已改三文档；gen:artifacts 后无未预期 diff。
  - 预期：路由↔文档无遗漏/无幽灵路径，x-error-codes 与源码 `code:` 字面量双向一致；`npm test` 全绿。
  - 验证：故意删一条 YAML 路径确认测试变红后恢复（或经代码评审确认测试有效）；`npm run gen:artifacts` 后无未预期 diff。
- [x] 5.4 与 complete-console-operations 的接口契约核对（只核对，不改 `web/`）：以 OpenAPI 与 `web/console/src/api/types.ts`（`CapacityData` 约 187 行）、`web/console/src/pages/capacity/data.ts` mock 字段为输入，逐块核对总览关键数字、容量与弹性页、储备消耗预测、drain 列表/取消动作、`data_quality` 估算标识、`cancelled` 状态、`turnover` 与 `limit_warnings` 加法字段、409 `drain_conflict` 错误形状；产出字段差异与控制台待办清单（记录在本 change tasks 勾选注记或 apply 期验证报告，不写入 web 代码）。
  - 实施注记（2026-12-28，只读核对，web/ 零 diff）：以 capacity-api.yaml 对照 web/console/src/api/types.ts CapacityData（187 行）与 pages/capacity/data.ts mock：
    - 后端八端点路径对现有 mock 无破坏性变更；所有差异均为加法（turnover、limit_warnings、cancelled 状态、slots 字段、cancel 端点）。
    - controls 字段映射待改：hardCap←max_active_identities、hourlyLoginLimit←max_new_logins_per_hour、loggedInThisHour←snapshot.logins_last_hour（桩 0 + data_quality 标记）、loginFailed←login_failure_rate（桩 null）。
    - draining 列表来源应为 GET /capacity/drain（scope=identity 行 + pod 行 pending[] 的 identity_id/inflight/sticky_count）；新增取消动作走 POST /drain/{drainId}/cancel，重复提交需处理 409 drain_conflict（error.active_drain_id）。
    - statusTone 需补 cancelled 映射；data_quality 三注记与 turnover 块需新展示位（估算/待校准标识）。
    - complete-console-operations 可直接按 capacity-api.yaml 排期，无需等待本 change 归档。
  - 预期：complete-console-operations 的任务可直接依据 capacity-api.yaml 排期；后端七端点路径与既有 DTO 无破坏性变更，所有差异均为加法。
  - 验证：核对清单经用户或控制台 change 负责人确认；本 change 工作树中 `web/` 零 diff（可用 `git status -- web` 核对，该命令仅在批准后的 apply 分支使用）。
- [x] 5.5 OpenSpec 收口：仓库根运行 `npx openspec validate complete-capacity-runtime --strict`，按报错自修至 `Change 'complete-capacity-runtime' is valid`；若执行了 4.0，再跑 `npx openspec validate add-capacity-control --strict`；不使用 `--all`，不执行 archive（归档在实现与真机验收后另走流程）。
  - 实施注记（2026-12-28）：complete-capacity-runtime 与 add-capacity-control 两条 --strict 均输出 valid。
  - 预期：本目录四工件齐全（proposal/design/tasks/specs/capacity-runtime/spec.md），每个 Requirement 正文 ≤500 字符且至少一个 `#### Scenario:`（恰好四级标题）含 WHEN/THEN。
  - 验证：两条 validate 命令退出码 0 且输出 valid。
- [x] 5.6 合并纪律与收尾：add-seat-dispatch 合入 master 后在 worktree rebase 最新 master，重点解 `server.ts`（assembleDispatchStack 与 capacity 注册段）、`dispatch-service.ts`（selector 端口）、`observability/metrics.ts`（注释）冲突；解完重跑 5.1 与 5.5；合并回 master、推送、按全局 AGENTS.md 规定先切回主检出并 `pwd` 确认后再 `git worktree remove`、删除任务分支。（2026-12-29 巡检门执行：rebase master 双文件并集解（config.ts/server.ts），strict valid + verify-all 全绿后 FF 合入；push 环节按硬约束留给用户，worktree 清理待用户 push 后统一执行）
  - 预期：串行合并无并行同段改动；worktree 清理后 `git worktree list` 无本任务条目。
  - 验证：合并后 master 上 `npx vitest run`、tsc、openspec validate 全绿；清理步骤逐条符合全局纪律，不在可能失败的复合命令里删除当前 worktree。
