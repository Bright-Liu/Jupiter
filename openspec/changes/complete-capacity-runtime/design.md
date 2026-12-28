# Design

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Context

add-capacity-control 的 manual 范围已合并，当前代码事实（行号随提交漂移，以符号名为准）：

- 配置写路径：`CapacityControlService.updateConfig` 在 `capacity-routes.ts` 内用 `this.inTransaction` 开事务，事务内 `tx.config.get()` 普通读（约 435 行），随后 `checkActiveTarget`、`tx.config.put`、审计、`capacity_config_updated` 事件。`CapacityConfigRepository.get` 是无锁 `SELECT ... WHERE config_key='global'`，全仓没有 `FOR UPDATE`。
- 排空：`CapacityDrainService.requestIdentityDrain` 事务内用 `tx.identities.findById` 验证身份存在（约 253 行），随后无条件 `tx.drains.create`；没有「同 target 活跃任务」查询。`CapacityDrainRepository.finish` 的条件 UPDATE 只服务 completed/timeout 终态；`capacity_drains.status` 的库层 CHECK 仅允许 `draining/completed/timeout`（迁移 `20261224000002_capacity_runtime.js`）。
- 选择器：`capacity/drain-gate.ts` 的 `DrainExclusionSelector` 结构为 `{ inner, drainingIdentityIds }`，inner 先跑、再把 draining 身份移出 candidates 并追加 `reason='draining'` 的 excluded；该类零生产引用。`server.ts` 的 `assembleDispatchStack`（约 245-313 行）直接构造 `CandidateSelector` 并注入 `DispatchService`；`DispatchService` 的字段与构造参数把 selector 声明为具体类 `CandidateSelector`（`dispatch-service.ts` 约 184、196 行），只调用 `select`。
- 指标：`CapacityMetrics` 构造四个已在 `shared/contracts/src/metrics.ts` 注册的 gauge（`jupiter_slot_capacity`、`jupiter_active_target`、`jupiter_queue_depth`、`jupiter_slot_utilization`），但 `server.ts` 只构造 `ServiceMetrics`（其 `registry` 是公开只读字段，`/metrics` 在 `buildApp` 内注册），从未构造 `CapacityMetrics`，也没有周期采集。
- 硬上限：`capacity-limits.ts` 四个纯函数中只有 `checkActiveTarget` 有生产调用（配置 PATCH 与 `recommendation-service.ts`）。快照的 queue/logins 两源是恒 0/null 的诚实桩，`CAPACITY_DATA_QUALITY` 三个注记逐字承载可信度。
- 契约：`shared/contracts/src/error-codes.ts` 的 `ERROR_CODE_CATALOG` 只收平台/模型面错误码；管理面带外码（`admin_forbidden`、`caller_conflict`、`drain_not_found`、`invalid_capacity_params` 等）不进目录，而在 `shared/contracts/openapi/admin-api.yaml` 头部说明并用 `x-error-codes` 做一致性校验；现有一致性测试只解析 `admin/routes.ts` 与四个 callers/auth 源文件，不解析 `capacity-routes.ts`、`scheduling-routes.ts`。
- 控制台：`web/console/src/pages/capacity/` 只有 mock 数据；`web/console/src/api/live.ts` 把 capacity 列为未就绪。complete-console-operations 目录今日刚脚手架，尚无工件。
- 合并面：add-seat-dispatch tasks 1-3 已勾选（真实 SeatAgentClient、推理路由接线、FaultHandler、部署模板），其代码同样修改 `server.ts` 装配段与 `dispatch-service.ts`，真机验收任务 4-5 未完成。

## Goals / Non-Goals

Goals：

- 闭合配置并发 PATCH 窗口（#30）。
- 排空任务活跃去重、409 冲突语义、管理员取消与 `cancelled` 终态（#31）。
- 排空过滤真正接入派发候选链，且不迁移/中断在途会话（#32）。
- 容量四指标周期上报并从 `/metrics` 可测，更新过时注释（#33）。
- 三条闲置硬上限逐条裁决：能接真实执行点的落地，无数据源的诚实降级并回写未归档 spec/tasks（#34）。
- 与 complete-console-operations 冻结后端契约核对方式，本 change 零 web 改动。

Non-Goals 与 proposal 一致：auto 模式 4.1-4.4、调度状态机/租约/对账、seat-agent `/metrics`、告警规则栈、真实登入/排队子系统、web/deploy 修改、集群操作。

## Decisions

### D1 工件边界：新 capability `capacity-runtime`，不写 MODIFIED delta

capacity-control 尚未归档，`openspec/specs/` 没有其主 spec，因此本 change 只新增 `specs/capacity-runtime/spec.md`（`## Purpose` + `## ADDED Requirements`，OpenSpec 1.14.3 的 delta 解析器只识别 ADDED/MODIFIED/REMOVED/RENAMED 段；裸 `## Requirements` 在 strict 下不产生 delta）。对 add-capacity-control 未归档工件的措辞修订（spec Requirement 2 与 tasks 1.3/2.4）是 tasks 组 4 的 apply 期任务，在用户批准后才执行；本次立项只在 D6 给出裁决与建议措辞。

### D2 #30 配置行锁：事务首读 `FOR UPDATE`，空行首写靠 upsert

`CapacityConfigRepository` 新增：

```ts
async getForUpdate(): Promise<CapacityConfigRecord | null>
// SELECT <CONFIG_COLUMNS> FROM capacity_config
// WHERE config_key = 'global' FOR UPDATE
```

`updateConfig` 事务体内第一句改为 `tx.config.getForUpdate()`，顺序固定为：取行锁 → 读 before → merged 终态上限校验（现有 checkActiveTarget，组 4 后追加 checkSlotCapacity）→ `put`（原子 upsert + version 自增）→ 审计 → 事件 → COMMIT。纯形状/值域/mode 词法校验不依赖行状态，保留在 `BEGIN` 之前；mode='auto' 的 400 拒绝不产生任何写，是否在锁内不影响正确性，保持现状位置即可。

空表首次 PATCH 时 `FOR UPDATE` 锁不到行，两个事务的并发首写由 `put` 的 `INSERT ... ON CONFLICT (config_key) DO UPDATE` 唯一索引冲突串行化：后到者阻塞至先到者 COMMIT 后走 DO UPDATE。其校验用的是事务内已读的 null before 与库层默认值，极端交错下可能对「先写方提交后才合法」的 patch 返回 400；管理面低频，调用方重试即正确，design 明确接受该误拒窗口，不引入应用层分布式锁。

并发测试按仓内现状分两层：

- 单元：新增 `test/unit/capacity-config-lock.test.ts`，用脚本化 fake `QueryRunner`/Pool 记录 SQL 与调用次序，断言事务内第一条配置读 SQL 含 `for update`（大小写不敏感），并可用可门控的 fake 锁让两个 `updateConfig` 的「读-校验-写」临界区不重叠；校验失败时走 ROLLBACK 且无 put/audit/event。
- 集成：在 `test/integration/capacity-admin-api.test.ts` 补两个并行 PATCH 的真 PG 用例（一个收紧 activeTarget 越 merged 上限），断言只有一个成功或后到者按锁内新现状被拒，version 不丢失更新；该文件维持 DEFERRED 九江真机执行。

### D3 #31 排空去重与取消

#### D3.1 去重：服务预检 + partial unique index 双保险

新增迁移 `20261228000001_capacity_drain_cancel.js`（编号续接 `20261224000002`，迁移 runner 按文件名字典序排序）：

1. 替换 `capacity_drains.status` CHECK，允许值扩为 `draining/completed/timeout/cancelled`。列内联 CHECK 的约束名按 node-pg-migrate 惯例为 `capacity_drains_status_check`；apply 时以九江真机 `\d seat_control.capacity_drains` 核对实际名，名称不符则按实际名 DROP。
2. 建索引前确定性清理存量重复 active 行：同一 `(scope, target_id)` 存在多条 `status='draining'` 时保留 `drain_id` 最小者，其余更新为 `cancelled`、`finished_at = now()`（先扩 CHECK 再做此更新）。
3. `CREATE UNIQUE INDEX IF NOT EXISTS capacity_drains_active_target_uidx ON seat_control.capacity_drains (scope, target_id) WHERE status = 'draining'`。

仓库层新增 `findActiveByTarget(scope, targetId)`（`status='draining' ORDER BY drain_id LIMIT 1`）。`requestIdentityDrain`/`requestPodDrain` 在身份存在性与参数校验之后、`create` 之前调用它：命中即抛 `409 drain_conflict`，reason 含 scope/target 与 `active_drain_id`，不新建行、不写审计/事件。

并发双提交由 partial unique index 兜底：`create` 捕获 pg `23505` 且约束名为 `capacity_drains_active_target_uidx` 时，在事务回调内转成同一个 `drain_conflict` AppError；外层 `inTransaction` 的 catch 执行 ROLLBACK（pg 出错事务必须回滚后才能复用连接）。预检负责友好错误体，索引负责不依赖时序的强保证。

已可立即退出的身份排空在同一事务内 create+finish 为 completed，不残留 active 行，因此完成后对同一身份再次提交不受去重影响（仍按既有「enabled=false → 停在 draining 等待」语义处理）。

#### D3.2 cancel API 形态：单 POST 动作，无后端 confirm token

新增端点，风格对齐既有吊销动作 `POST /admin/v1/callers/:callerId/keys/:keyId/revoke`（后端单请求、无 `confirm` 字段；两段式确认只存在于控制台 `KeyTables.tsx` 的行内两击，`REVOKE_CONFIRM_RESET_MS=5000`）：

```
POST /admin/v1/capacity/drain/:drainId/cancel
Authorization: Bearer <admin token>
Content-Type: application/json（可省略 body）

{ "reason": "可选，1..512；缺省审计 reason=null，原排空 reason 保留在任务行" }
```

裁决：**后端不引入 confirm 标志或二次确认令牌**。管理凭证 + admin 角色已是强鉴权，cancel 是对既有 drain 资源的幂等状态转换且全程审计，额外 confirm 字段不增加真实安全性；防误触的两段式确认是控制台交互职责，归 complete-console-operations 在容量页实现（复用 KeyTables 模式），本 change 不写 web。

路由规则：

- `:drainId` 非正整数 → 400 `invalid_capacity_params`。
- drain 不存在 → 404 `drain_not_found`。
- 仅 admin（`adminAuth(deps,'admin')`）；ops 命中既有 403 `admin_forbidden`。
- 成功返回 `200 { drain: drainDto(record) }`（取消即时形成终态，不用 POST 创建语义的 202）。

`CapacityDrainService.cancelDrain(actor, drainId, input, ctx)` 状态语义：

- `status='draining'`：事务内条件 UPDATE（仓库新增 `cancel(drainId, finishedAt)`，`SET status='cancelled', finished_at=$2 WHERE drain_id=$1 AND status='draining' RETURNING *`）→ 同事务写 `admin_audit`（action 仍为 `capacity.drain`，afterData 含 `drainId/scope/targetId/status:'cancelled'/reason`）与 `scheduling_events` 新 kind `drain_cancelled`（beforeState `draining`、afterState `cancelled`、details 含 drainId/scope/targetId）。
- `status='cancelled'`：幂等返回原记录，零写入、零重复审计/事件（重复点击/重试安全）。
- `status='completed' | 'timeout'`：409 `drain_conflict`，reason 说明终态不可取消；completed 的身份排空已把身份 `enabled=false` 并写 Redis frozen，撤销启用属于既有身份管理 API 的显式操作，不在 cancel 内隐式回滚。
- 条件 UPDATE 输掉并发（他方已终结）时重读取行并按上述终态分支处理（与 `finish` 的 lost-race 同模式）。

`CAPACITY_EVENT_KINDS` 追加 `'drain_cancelled'`，GET `/admin/v1/capacity/events` 的 kind 过滤与 DTO 自动覆盖。`CapacityDrainRecord.status` 类型与 `drainDto` 联合类型扩 `'cancelled'`。

#### D3.3 取消即释放候选排除，无额外 kick

排除名单由装配层的 `drainingIdentityIds()` 从 `status='draining'` 行派生（D4）。cancel 提交后该行变为 cancelled，下一次 `select` 读表即不再排除该身份/Pod；不需要主动推送或刷新 Redis。等待中的身份排空从未执行 `identities.update(enabled=false)` 与 `syncFrozen`（那两步只在 completed 路径），所以取消后身份保持原 enabled/Redis 状态，立即恢复可派发。

### D4 #32 选择器链接入：外层包装、并集名单、最小端口、不迁移在途

#### D4.1 链顺序

```
DispatchService
  └─ DrainExclusionSelector（capacity 域 overlay，外层）
       └─ CandidateSelector（既有 10 条规则 + 字典序，内层）
```

内层产出 candidates/excluded 后，外层只做一次过滤与追加，不改变既有规则归因与排序；`reason='draining'` 仍是 capacity 自有词汇，不加入 `CANDIDATE_EXCLUSION_REASONS`。

#### D4.2 名单口径：身份排空目标 ∪ Pod 排空目标上的在岗身份

在 capacity 模块新增装配辅助（建议 `capacity/draining-targets.ts` 或 drain-gate.ts 导出）：

```ts
createDrainingIdentityProvider(deps: {
  drains: Pick<CapacityDrainRepository, 'list'>;
  identities: Pick<IdentityRepository, 'list'>;
  store: Pick<IdentityStateStore, 'getState'>;
}): () => Promise<ReadonlySet<string>>
```

每次调用：

1. `drains.list()` 取全部任务行。
2. `scope='identity' && status='draining'` 的 `targetId` 直接入集合。
3. `scope='pod' && status='draining'` 的 targetId 构成 drainingPods；非空时 `identities.list()` 枚举身份并逐个 `store.getState`，凡 `state.pod` 命中 drainingPods 的 identityId 入集合。
4. 返回集合。

逐身份读次数与既有 `collectPodPending`、`deriveHealthyPods` 同型（试点规模可接受；短 TTL 缓存是后续优化，本 change 不做）。drains 读取失败让异常传播：CandidateSelector 本身已强依赖 PG，不做静默 fail-open（fail-open 会把新会话分给排空目标，违背安全语义）。

#### D4.3 DispatchService 端口类型放宽

`dispatch-service.ts` 导出最小端口并替换两处具体类标注：

```ts
export type DispatchSelector = Pick<CandidateSelector, 'select'>;
// field: private readonly selector: DispatchSelector;
// constructor deps.selector: DispatchSelector;
```

原因：`CandidateSelector` 含私有字段，TS 结构化类型下 `DrainExclusionSelector` 不是其子类型，直接注入会 tsc 报错；`DrainExclusionSelector.select` 签名与端口完全兼容。运行时行为零变化（DispatchService 只调用 `select`）。

#### D4.4 在途会话不中断、不迁移

- 已开始的回合不受选择器影响：选择只发生在 `dispatchRound` 选身份阶段；drain-service 的资格判定继续等待 `countInflight=0` 与粘滞过期才允许 completed。
- 对粘滞会话的后续新回合：绑定身份被外层以 `reason='draining'` 排除后，`DispatchService` 现有逻辑查 `isRebindEligibleReason('draining')`——该 reason 不在 `REBIND_ELIGIBLE_REASONS`（仅 state_frozen/tos_frozen/disabled/quota_exhausted），因此本轮按无可用身份拒绝、**保留原粘滞绑定、不触发重绑定、不调用 seat-agent**。这正是「长期有主会话不为缩容换身份」的规格要求；排空取消或完成后行为按新状态恢复。
- Pod 排空通过 D4.2 并集对该 Pod 上全部身份生效，粘滞分流同上。

#### D4.5 开关与排除指标

- 新环境变量 `CAPACITY_DRAIN_GATE_ENABLED`，zod 解析 `'true'|'false'`，缺省 `true`；非法值启动报 `ConfigError`（只含变量名）。false 时装配裸 `CandidateSelector`，不构造 provider、不增加额外读。
- 指标走契约扩展（D7）：新增 counter `jupiter_drain_excluded_total`（无标签，避免身份基数）。`DrainExclusionSelector` deps 增加可选最小 sink `{ recordExcluded(count: number): void }`，每次 select 实际移除 N>0 个候选时调用一次；未注入时行为与今天完全一致。`CapacityMetrics` 实现该 sink（见 D5），装配层注入。

### D5 #33 指标装配：单例 Registry、周期 reporter、可停

`server.ts` 在 `buildApp` 前已构造 `metrics = new ServiceMetrics()`。调整为：

1. 在 capacity 路由注册前构造 `const capacityMetrics = new CapacityMetrics({ registry: metrics.registry })`，使容量 gauge 与 `/metrics`、请求指标共用同一 Registry（prom-client 同名注册重复会抛错，因此全进程只构造一次）。
2. `registerCapacityAdminRoutes` 的 deps 增加可选观测面：`{ metrics?: CapacityMetrics; intervalMs: number; logger?: { warn(...) } }`。模块内部仍私有构造 `CapacitySnapshotService`（七端点与 reporter 共用同一实例/同一数据源）；新增 reporter（可放 `capacity/capacity-metrics-reporter.ts`）：
   - `tick()`：`const snapshot = await snapshotService.snapshot(); metrics.observeCapacity(snapshot)`。
   - `start()`：立即异步触发一次 tick（catch 后 logger.warn，不阻断 listen），随后 `setInterval(tick, intervalMs)`；timer 调 `.unref()`，避免测试/关停时句柄悬挂。
   - `stop()`：`clearInterval`。
3. `registerCapacityAdminRoutes` 返回 `{ stopCapacityMetrics: () => void }`（未传 metrics 时返回 no-op）；`startServer` 把该 stop 纳入 `createShutdownRunner` 的 `ShutdownComponents`（app.close 后、closeDb 前 clearInterval，避免关停中 tick 撞到已关闭连接池产生噪音）。
4. 新环境变量 `CAPACITY_METRICS_INTERVAL_MS`：zod coerce 正整数，缺省 `60000`（与 `capacity_config.evaluation_interval_ms` 默认值同量级但不复用该列——后者语义是未启用的 auto 评估间隔，遥测周期属运维配置，走环境变量更直观，也避免给未归档的 auto 语义增加耦合）。
5. `observability/metrics.ts` 约 41 行注释更新为当前事实：派发链已由 add-seat-dispatch 接入，但 `jupiter_model_requests_total` 的 `channel` 标签当前仍固定 `UNROUTED_CHANNEL='unrouted'`，通道维度真实取值待后续 change；不改运行逻辑。

可测性：

- 单测：reporter 用假 snapshot 源 + 假 metrics 收集 `observeCapacity` 调用，验证周期触发、stop 后不再调用、tick reject 被吞且调用 warn；config 单测覆盖两个新变量的缺省/非法值。
- `/metrics` 输出：构造 `ServiceMetrics` + `CapacityMetrics`，observe 一份固定夹具快照后 `await metrics.render()`，断言文本含 `jupiter_slot_capacity{pod="pod-a"}`、`jupiter_active_target`、`jupiter_queue_depth`、`jupiter_slot_utilization` 及值；fastify inject 用例经 `buildApp` + `registerMetricsRoute` 验证 GET `/metrics` 200 且 Content-Type 为 prom 文本（可放 `test/unit/metrics.test.ts` 扩展，无需真 PG）。

### D6 #34 四条硬上限裁决（先行规格裁决任务的结论）

裁决原则：纯函数与单测已存在不等于「已执行」；没有真实数据源/动作面的上限不得伪装成强制。逐条结论：

| 上限 | 现状 | 本 change 裁决执行点 | 数据可信度 |
| :-- | :-- | :-- | :-- |
| `max_active_identities` | `checkActiveTarget` 用于 PATCH 与建议服务 | 维持；D2 行锁后并发安全 | 真实配置 |
| `max_total_slots` | `checkSlotCapacity` 零调用 | 接两个真实点：(1) PATCH 触及 `maxTotalSlots` 时，锁内用 `StaticSlotCapacitySource` 的槽位总和跑 `checkSlotCapacity(totalSlots, merged)`，把上限收紧到已声明物理槽位之下时 400（与 active_target「收紧到当前值之下同样被拒」同语义，reason 含 `max_total_slots`）；(2) `POST /capacity/pod-scale-events` 请求体增**可选**正整数字段 `slots`（拟新增 Pod 槽位数），提供时在事务内读 config，以 `当前 SLOT_CAPACITY_PODS 总和 + slots` 为 projectedTotal 跑同一检查，越界 400；不提供时维持「只留痕不扩容」的既有兼容行为 | 环境变量静态 map + 请求投影，非编排平台实时数据；静态性在路由注释与 README 继续明示 |
| `max_identity_turnover_percent` | `checkTurnover` 零调用 | 用真实 PG 行接「可落地的一半」：`CapacityDrainRepository` 新增 `countCompletedIdentitySince(since)`（`scope='identity' AND status='completed' AND finished_at >= $1`），滚动一小时计数。新增 `CapacityControlService.evaluateTurnover()`：读 config（activeTarget、percent）与计数，调 `checkTurnover(turns, activeTarget, limits)`，产出评估块；GET `/capacity` 响应**追加** `turnover` 字段；身份排空 POST 的 202 响应**追加** `limit_warnings`（投影 `turns+1` 越阈值时给一条 `code='max_identity_turnover'` 警告，**不阻断**安全排空）。硬拦截属于登入/激活管道（可见未来不存在），本 change 不伪造该执行点 | 计数真实，但只覆盖「排空完成」这一周转分量；字段显式标 `basis='completed_identity_drains_1h'`、`enforced=false` |
| `max_new_logins_per_hour` | `checkLoginBudget` 零调用；login 源恒 0/null | **不接执行点**。登入管道/排队子系统在可见未来不存在，保留 `stubLoginMetrics`/`stubQueueMetrics` 与 `CAPACITY_DATA_QUALITY` 三注记逐字输出；任何 API/UI 不得把 0/null 解读为真实「零登入」。apply 期按 D6.1 修订 add-capacity-control 的 spec/tasks 措辞，把硬 MUST 诚实降级为带「估算/待校准」标识的 SHOULD/桩行为 | 诚实桩，`data_quality.logins='login_pipeline_not_wired_stub'` |

GET `/admin/v1/capacity` 成功响应在现有 `{ snapshot, config, data_quality }` 上**追加**（不修改/不删除既有键）：

```json
{
  "turnover": {
    "turns_last_hour": 0,
    "active_target": null,
    "threshold": null,
    "exceeded": false,
    "enforced": false,
    "basis": "completed_identity_drains_1h"
  }
}
```

config 行为 null 时 `active_target/threshold` 为 null、计数仍真实返回。POST drain 的成功响应由 `{ drain }` 扩为 `{ drain, limit_warnings: [] }`（无警告时为空数组，保持字段稳定）。

#### D6.1 add-capacity-control 未归档措辞修订（tasks 4.0 执行，需用户批准）

建议把 `openspec/changes/add-capacity-control/specs/capacity-control/spec.md` 的 Requirement「硬上限与登入速率」正文替换为以下文本（约 230 字符，满足 ≤500）：

> 系统 MUST 执行 `max_active_identities` 与 `max_total_slots`：配置 PATCH 与扩容投影越过上限时 MUST 拒绝并返回含上限名的明确原因。`max_identity_turnover` SHALL 由真实排空/变更事件滚动计算并在容量视图给出带口径标识的阈值判定。登入管道未接线期间 `max_new_logins_per_hour` MUST NOT 被声称为已强制执行，`logins_last_hour` 等为带 `login_pipeline_not_wired_stub` 标记的估算桩；管道接入后该上限转为 MUST 强制。

其 Scenario「登入速率达到上限」同步改写为「登入管道未接线时返回诚实桩与数据质量标记」的 WHEN/THEN（桩值 0/null + dataQuality 注记 + 无强制拒绝），避免规格与实现矛盾。`tasks.md` 1.3 注记更新为「active/slot 已执行；turnover 估算判定；login 桩待管道」；2.4 的 DEFERRED 指向从已归档 add-admin-console 改为 complete-console-operations。修订后 `openspec validate add-capacity-control --strict` 与本 change 的 strict 都必须通过。

### D7 契约扩展：管理面带外错误码 + 独立 capacity OpenAPI + 一个指标条目

- `drain_conflict`（409）是管理面专属带外码，**不加入** `shared/contracts/src/error-codes.ts` 的 `ERROR_CODE_CATALOG`：该目录的非 draft 条目与 seat-router 平台错误注册表/准入错误码一致性测试绑定，管理码按 `admin-api.yaml` 头部既定先例留在 OpenAPI 层。
- 新增 `shared/contracts/openapi/capacity-api.yaml`（不把容量路径塞进 admin-api.yaml：现有 `admin-api-routes.test.ts` 的路由源只解析 `admin/routes.ts`，塞入 capacity 路径会触发双向不一致；扩展源文件列表又会牵出尚未文档化的 `scheduling-routes.ts`）。新文件镜像 admin-api.yaml 纪律：鉴权、关联 ID、错误响应说明、`x-error-codes`、`x-allowed-roles`、snake_case 响应 DTO。覆盖八端点：GET `/capacity`、GET `/capacity/recommendations`、PATCH `/capacity/config`、POST `/capacity/drain`、GET `/capacity/drain`、POST `/capacity/drain/{drainId}/cancel`、GET `/capacity/events`、POST `/capacity/pod-scale-events`。
- 新增 `shared/contracts/test/capacity-api-routes.test.ts`（或在现有测试文件内增加独立 describe 与源/规格对）：文本解析 `capacity-routes.ts` 的 `/admin/` 注册与 YAML 双向比对；错误码集合与 `code: '...'` 字面量（含 `drain_conflict`、`drain_not_found`、`identity_not_found`、`invalid_capacity_params`、`invalid_capacity_query`、`admin_unauthorized`、`admin_forbidden`、`invalid_request_body`、`internal_error`）双向比对。
- 指标契约：`shared/contracts/src/metrics.ts` 的 `METRIC_CATALOG` 追加 `jupiter_drain_excluded_total`（type counter、labels `[]`、description 写明「DrainExclusionSelector 每次 select 移除的排空候选数累计」、source `complete-capacity-runtime #32`），随后在 `shared/contracts` 跑 `npm run gen:artifacts` 重新生成 `data/` 与 `schemas/` 工件，并跑 `npm test`（含工件漂移与 metricNameSchema 用例）。

### D8 控制台边界与 complete-console-operations 接口核对

本 change 保证以下契约稳定，供 complete-console-operations 容量页消费：

- 原七端点路径、方法、snake_case 响应字段不破坏；`data_quality` 三键（queue/logins/cache）与注记字符串保持逐字不变。
- 增量均为加法：drain status 增加 `cancelled`；新增 cancel 端点；GET `/capacity` 增加 `turnover`；POST drain 增加 `limit_warnings`；POST pod-scale-events 增加可选 `slots`。
- 组 5 的联调任务只做 OpenAPI 与 `web/console/src/api/types.ts`（当前 `CapacityData` 在 types.ts 约 187 行）的字段核对，输出差异清单并在本 change tasks 勾选注记；**不在本 change 修改 web/**。容量页、总览关键数字、储备消耗预测、估算/待校准标识、取消按钮的两击确认交互均归 complete-console-operations。

### D9 合并顺序与 rebase 依赖

add-seat-dispatch 与本 change 串行修改同一装配段：`server.ts` 的 `assembleDispatchStack`（本 change 包 selector、传 capacityMetrics/开关）、`dispatch-service.ts`（端口类型）、可能的 `observability/metrics.ts`（注释）。顺序：

1. 等 add-seat-dispatch 代码合入 master（其九江真机任务 4-5 可与本 change 文档/单测并行，但合入以代码评审通过为准）。
2. 本 change 按全局 worktree 纪律建 `.worktrees/complete-capacity-runtime` 与同名分支，rebase 到最新 master。
3. 解冲突后重跑 services/seat-router `npx vitest run`、`node_modules/.bin/tsc --noEmit`、shared/contracts `npm test`、两个 `openspec validate --strict`。
4. 合并回 master、清理 worktree 与分支的步骤按用户全局 AGENTS.md 收尾纪律执行，绝不 git push。
5. 与 `harden-dispatch-state-machine` 互相串行：harden 先合并、本 change 在其合入 master 后 rebase 再合；`shared/contracts` 契约注册表（`METRIC_CATALOG` 等）同名条目以先合者为准。

## Risks / Trade-offs

- **partial index 创建失败**：存量重复 active 行会让唯一索引创建失败；迁移内建确定性去重步骤（保留最小 drain_id，其余转 cancelled），真机迁移前可用只读 SQL 预检重复集。
- **空配置行并发首写误拒**：FOR UPDATE 不锁空集，极端交错下后到事务按 null before 校验可能误拒；重试成功，管理面低频，接受。
- **契约测试范围扩大**：新增 capacity OpenAPI 与一致性测试后，容量路由未来漂移会在 shared/contracts 测试中失败；这是平台契约单一来源的预期约束。
- **选择器 N+1 读**：pod 排空名单每次 select 逐身份 getState，与既有 pending/healthy 枚举同型；试点单池规模可接受，规模上升时加短 TTL 缓存（后续 change）。
- **draining 粘滞会话短暂 503**：排空期间该身份的粘滞新回合被拒且不迁移，是「不迁移在途/有主会话」的有意代价；在途回合本身不受影响。
- **turnover 口径不完整**：只有排空完成侧的真实计数，不含登入/激活侧；通过 `basis` 与 `enforced:false` 显式标注，避免运维误读为完整周转率。
- **rebase 冲突**：add-seat-dispatch 正在同一装配段工作；以串行合并 + 合并后全量验证化解，不并行改同一文件段。
- **指标 timer 悬挂**：unref + 纳入关停 stop 双保险；单测用假定时器验证 stop。

## Migration Plan

一个前向迁移 `20261228000001_capacity_drain_cancel.js`，沿用仓内「仅 up 无 down」约定（回滚靠代码回退）：

- 库变更：CHECK 扩值、存量重复 active 去重、partial unique index。
- 代码回滚安全性：旧代码读到 `cancelled` 行时 DTO/枚举在 TS 层之外无强制（pg 原样返回字符串），旧 `finish` 的 `status='draining'` 守卫不会误终结 cancelled；放宽后的 CHECK 与索引对旧代码无害。
- 执行环境：九江真机 `npm run migrate`（预期输出含 `Processed migration: 20261228000001-capacity-drain-cancel`，重复执行 `No migrations to run`）；本地不启容器，迁移测试在 `test/integration/migrations.test.ts` 与 `capacity-repositories.test.ts` 真机首跑。
- 配置：部署模板/README 增补 `CAPACITY_DRAIN_GATE_ENABLED`（缺省 true）与 `CAPACITY_METRICS_INTERVAL_MS`（缺省 60000）；deploy/ 修改不在本立项执行，apply 期按任务清单处理（若部署物归其他 change 则在任务中注明依赖）。

## Test Plan

- 单元（本地必跑，services/seat-router）：配置锁 SQL/交错、排空去重与 cancel 状态机（fake tx 扩展现有 `capacity-drain.test.ts` 或新文件）、DrainExclusionSelector 注入 provider/sink、DispatchService draining 粘滞不重绑定、reporter 周期/stop/容错、`/metrics` 文本断言、两个新 config 变量、turnover 评估与 warning、slot 守卫与投影。
- 契约（shared/contracts）：`npm test` 与 `npm run gen:artifacts` 后无漂移；新 OpenAPI 双向一致性。
- 集成（DEFERRED 九江）：并发 PATCH、重复 drain 409 + 索引兜底、cancel 全流程与事件审计、迁移 CHECK/索引/去重、`/metrics` 容量序列、turnover/slot 端点字段。
- OpenSpec：`npx openspec validate complete-capacity-runtime --strict`；若执行 D6.1 修订，再跑 `npx openspec validate add-capacity-control --strict`。不使用 `--all`。

## Open Questions

- cancel 是否需要强制填写 reason：D3.2 裁决为可选；若用户/审计要求必填，apply 期把 zod 改为 min(1) 并在 OpenAPI 标注。
- `CAPACITY_METRICS_INTERVAL_MS` 缺省 60000 是否与九江抓取间隔（Prometheus scrape）对齐：建议部署评审时按 scrape 间隔确认，代码允许环境变量覆盖。
- `pod-scale-events.slots` 未来是否改为必填并由 SRE 工具/控制台提交：本 change 为兼容先做可选；待 complete-console-operations 弹性页与 SRE 流程定稿后再评估收紧。
- capacity 专属 Redis 连接是否纳入 `/health/ready`（add-capacity-control 验证报告遗留第 4 条）：仍不在本 change 范围。
