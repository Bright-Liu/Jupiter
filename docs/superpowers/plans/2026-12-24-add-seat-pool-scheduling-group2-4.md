# add-seat-pool-scheduling 组2–4 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现 tasks.md 2.1–2.4（粘滞与派发）、3.1–3.3（错误分类与熔断）、4.1–4.2（管理 API 与只读查询），并用 fake 完成 6.1 的 core 验证；组5 全部 BLOCKED-ON-E3/E8 不做。

**Architecture:** 在组1 的 IdentityRepository/PolicyRepository/IdentityStateStore/StateReconciler 之上新增：会话键解析与粘滞管理、候选过滤与原子占用、seat-agent 端口 + fake agent、派发服务、上游错误分类器与故障处理器、通道/整池熔断（PG）、调度事件流（PG）、身份管理 API 与调度查询 API。短期窗口记录（认证宽限、人机验证、模型封锁）落 PG 新表而非 Redis，原因见 Global Constraints 的契约冻结说明。

**Tech Stack:** TypeScript / Fastify 5 / ioredis 5（WATCH/MULTI，不新增 Lua）/ node-pg-migrate / vitest / zod 4 / prom-client。

**Spec:** openspec/changes/add-seat-pool-scheduling/{proposal.md,design.md,specs/seat-scheduling/spec.md,tasks.md}（本计划从中取证，执行时两者同读）。

## Global Constraints

- 工作全程只在 worktree `.worktrees/add-seat-pool-scheduling` 内改代码，小步提交；绝不 `git merge`、绝不 `git push`。
- 禁改：根 lockfile（依赖必须纯增量时除外）、`shared/contracts`（只读，本 change 非 contracts change）、`web/`、其他 openspec change 目录、`@jupiter/admission`。
- **contracts 冻结的连锁裁定**：不能向 contracts 增补新缓存键格式，因此认证宽限/人机验证 24h 记录/模型封锁/通道熔断/调度事件一律落 PG 新表（键不进 Redis）；Redis 只承载组1 已注册的 state/inflight/rate429/sticky 四类键。此为对 design.md D1「人机验证短期记录→Redis」的偏差，随验证报告登记。
- 铁律：客户端可控输入不得进计数键、租约键、ZSET member、Hash field。租约 field 恒为服务端 `randomUUID()`；sessionDigest 由服务端对输入做 SHA-256 产出（32 hex），原文不进键。
- draft 错误码（`identity_unavailable`/`channel_frozen_by_tos`/`daily_quota_exhausted`）不得出现在生产 HTTP 响应；2.4 只做错误类型与行为层，转正后才能接线（报告登记阻塞）。
- identity-state-store.ts 是本 change 组1 文件，允许修改；修改必须延续其头注释纪律：不新增 Lua、watch→exec 段进实例互斥锁、键构造只用 contracts 正本。
- **本地资源裁定（2026-12-24 用户指令，覆盖本文件其余涉及容器的表述）**：本地一律不启动 docker 容器、不跑任何需要 PG/Redis 的集成测试与 migrate。本地唯一验证面：`npm test`（unit）+ `npm run typecheck` + `npx openspec validate --strict`。全部集成测试**照常编写但标记 DEFERRED**，真实 Redis/PG 集成、双副本验证、迁移执行统一后移到九江真机环境部署验证；T13 验证报告逐项登记 DEFERRED 状态。
- 测试纪律：「web 测试与类型检查一律在主检出跑」仅指 web/；seat-router 的单测/typecheck 在 **worktree** 的 `services/seat-router` 下跑（组1 验证报告即此实践），依赖已独立安装，禁止软链主检出 node_modules。
- 迁移沿用 `seat_control` search_path，新迁移文件号 `20261224000001_scheduling_core_runtime.js`。
- 审计与事件无敏感信息：不写凭据引用正文、token、提示词；actor/correlation_id/前后状态必须落。

## Review Focus

1. **客户端可控串进键**：sessionDigest 必须是服务端哈希产物；任何 caller 传入的原始 sessionId/提示词绝不直接作键组件。钉子：sticky 集成测试断言键名只含 32 hex digest。
2. **并发名额超发**：两副本争最后一个名额必须一胜一败；count-then-acquire 的 TOCTOU 窗口必须用条件 acquire（WATCH/MULTI）封死。钉子：双 store 实例并行争抢测试。
3. **重复释放/取消泄漏**：回合取消、超时、上游错误后租约必须释放且幂等；二次 release 返回 false 不抛错。钉子：dispatch 生命周期测试逐路径断言 `countInflight` 归零。
4. **误判面**：未知 429/403 类别只记事件不迁移状态；Google 5xx 不换号不判配额。钉子：分类器单测逐未知样本断言 `class='unknown'` + 状态机无迁移。
5. **敏感信息进审计**：事件/审计 before/after 只含非敏感字段白名单。钉子：3.3 测试对事件 JSON 断言无 `credential`/`token` 字样。

---

### Task 1: 调度事件仓库与迁移（2.1/3.3 的公共底座）

**Files:**
- Create: `services/seat-router/migrations/20261224000001_scheduling_core_runtime.js`
- Create: `services/seat-router/src/scheduling/scheduling-event-repository.ts`
- Modify: `services/seat-router/test/integration/support.ts`（truncateSchedulingTables 扩表）
- Test: `services/seat-router/test/integration/scheduling-event-repository.test.ts`

**Interfaces:**
- Produces:
  - 新表：`scheduling_events`（event_id bigserial PK、ts timestamptz default now、identity_id text null、caller_id text null、kind text not null、reason text null、correlation_id text null、actor text null、source_ip text null、before_state text null、after_state text null、details jsonb not null default '{}'）。
  - 同迁移内建：`scheduling_breakers`（scope text PK、active boolean、reason_class text null、frozen_at timestamptz null、restored_at timestamptz null、restored_by text null）、`scheduling_identity_faults`（identity_id text、fault_class text、first_at timestamptz、confirm_count int、last_at timestamptz、until timestamptz null、PRIMARY KEY(identity_id, fault_class)）、`scheduling_model_blocks`（identity_id text、model text、until timestamptz null、PRIMARY KEY(identity_id, model)）。
  - `class SchedulingEventRepository { append(input: SchedulingEventInput): Promise<void>; list(query: { identityId?; kind?; limit: number; offset: number }): Promise<{ events: SchedulingEventRecord[]; total: number }> }`；`SchedulingEventInput = { identityId?; callerId?; kind: string; reason?; correlationId?; actor?; sourceIp?; beforeState?; afterState?; details?: Record<string, unknown> }`。

- [ ] **Step 1: 写失败测试**：append 后 list 可查回（含 kind/identity 过滤与 total）；details 持久化往返；limit/offset 分页正确。
- [ ] **Step 2**: 跑测试确认 FAIL（模块不存在）。
- [ ] **Step 3**: 写迁移（四张表，全部在 seat_control search_path）+ 仓库实现（SQL 参数化，白名单列名，仿 identity-repository.ts）。
- [ ] **Step 4**: 跑测试 PASS；跑 `npm run migrate`（env 指向 5434）确认迁移可执行。
- [ ] **Step 5**: Commit `feat: 调度事件与熔断基础表迁移及事件仓库`。

### Task 2: 会话键解析与粘滞管理（2.1）

**Files:**
- Create: `services/seat-router/src/scheduling/session-resolver.ts`
- Create: `services/seat-router/src/scheduling/sticky-manager.ts`
- Test: `services/seat-router/test/integration/scheduling-sticky.test.ts`
- Test: `services/seat-router/test/unit/session-resolver.test.ts`

**Interfaces:**
- Consumes: contracts `computeSessionDigest(parts: readonly string[]): string`；store `getStickyBinding/setStickyBinding/clearStickyBinding(callerId, sessionDigest, …)`。
- Produces:
  - `resolveSessionKey(input: { callerId: string; sessionId?: string | null; promptFingerprint?: readonly string[] }): { callerId: string; sessionDigest: string }`——sessionId 存在取 `[sessionId]` 摘要，否则取 `promptFingerprint`（系统提示词+首条用户消息）摘要；两者皆缺抛 `SchedulingInputError`（→400）。digest 恒为服务端 `computeSessionDigest` 产物。
  - `class StickyManager { constructor(deps: { store: IdentityStateStore; events: SchedulingEventRepository }); resolveBinding(key): Promise<StickyBinding | null>; bind(key, identityId, upstreamSessionId?, opts: { reason: string; correlationId?; callerId }): Promise<StickyBinding>; clear(key): Promise<void> }`——bind 在已有绑定被替换（重绑定）时 append 事件 kind=`sticky_rebind`，reason 记录原因，details.count 为该键重绑定次数（从被替换的 binding.generation 推导）。

- [ ] **Step 1: 单测（session-resolver）**：sessionId 路径与 promptFingerprint 路径产出确定 digest（同输入同输出）；digest 命中 `SESSION_DIGEST_PATTERN`；两路径皆缺抛错；原始 sessionId/提示词不出现在任何返回值。
- [ ] **Step 2**: 跑单测 FAIL。
- [ ] **Step 3**: 实现 session-resolver.ts。
- [ ] **Step 4**: 跑单测 PASS，commit `feat: 会话键解析（服务端摘要，原文不进键）`。
- [ ] **Step 5: 集成测试（sticky-manager）**：bind→resolve 往返；**跨副本命中**（第二个 IdentityStateStore 实例读同一绑定）；不同 callerId 同 digest 互相隔离；rebind 记录 `sticky_rebind` 事件含 reason 与前后 identityId；clear 后 resolve 为 null；同一绑定 TTL 过期后 resolve 为 null（注入短 stickyTtlMs）。
- [ ] **Step 6**: 集成测试 FAIL→实现 sticky-manager.ts→PASS（主检出跑）。
- [ ] **Step 7**: Commit `feat: 粘滞管理与重绑定事件（跨副本共享）`。

### Task 3: 条件式原子占用（2.2 存储侧）

**Files:**
- Modify: `services/seat-router/src/scheduling/identity-state-store.ts`
- Test: `services/seat-router/test/integration/scheduling-state-store.test.ts`（追加 describe）

**Interfaces:**
- Produces: `acquireInflightSlot(identityId: string, maxConcurrency: number, ttlMs: number, nowMs?: number): Promise<{ ok: true; leaseId: string } | { ok: false }>`——WATCH inflight 键 → HGETALL 数存活租约（value > nowMs）→ ≥maxConcurrency 时 unwatch 返回 `{ok:false}` → 否则 MULTI HSET+PEXPIRE EXEC。watch→exec 段进 `withWatchLock`；冲突（EXEC null）重试 ≤3 次；不新增 Lua。

- [ ] **Step 1: 写失败测试**：空身份占用成功；达到 max 后再 acquire 返回 `{ok:false}`；**两个 store 实例（不同 Redis 连接）并行并发争抢名额 1，恰一胜一败**（Promise.all 20 轮，胜负计数恒为 1/1）；过期租约不占名额（注入 nowMs 越过 value）。
- [ ] **Step 2**: 跑测试 FAIL（方法不存在）。
- [ ] **Step 3**: 实现条件式 acquire（沿用 CAS_MAX_RETRIES 与 hashNumberOrNull）。
- [ ] **Step 4**: 跑 scheduling-state-store 全文件 PASS。
- [ ] **Step 5**: Commit `feat: 身份并发条件式原子占用（WATCH/MULTI 封死 TOCTOU）`。

### Task 4: 候选过滤（2.2 选择侧）

**Files:**
- Create: `services/seat-router/src/scheduling/candidate-selector.ts`
- Test: `services/seat-router/test/integration/scheduling-candidate-selector.test.ts`

**Interfaces:**
- Consumes: `IdentityRepository.list()`、`IdentityStateStore.getState/countInflight/getRate429`、`SchedulingBreakerStore.isBreaked(scope)`（Task 8 产出，本任务先以注入接口 `isBreaked(scope: 'pool' | 'channel2'): Promise<boolean>` 消费，Task 8 提供实现）。
- Produces: `class CandidateSelector { constructor(deps: { identities; store; breakers; healthyPods: () => Promise<ReadonlySet<string>> }); select(input: { model: string; excludeIdentityId?: string; nowMs?: number }): Promise<{ candidates: PoolIdentityRecord[]; excluded: Array<{ identityId: string; reason: string }> }> }`。
- 过滤规则（逐条对应 spec「候选过滤与原子占用」）：`enabled=false`/`tosFrozen`/Redis state ∈ {frozen, cooldown} → excluded；`cooldownUntil > now` 或 `quotaExhausted` → excluded；rate429 `cooldownUntilMs > now` 或 state=`rate_limited` → excluded；`!allowedModels.includes(model)` → excluded（模型不匹配）；`countInflight >= maxConcurrency` → excluded；state.pod 非 null 且不在 healthyPods() → excluded；`scheduling_model_blocks` 该模型未到期 → excluded；整池/通道 breaker active → 全部排除。排序本期按 identityId 字典序（策略打分是组5）。

- [ ] **Step 1: 写失败测试**：逐类排除各一例（PG 字段类、Redis 状态类、模型类、并发满类、Pod 不健康类、模型封锁类、breaker 类）；健康身份保留在 candidates；excluded.reason 与规则一一对应。
- [ ] **Step 2**: FAIL。 
- [ ] **Step 3**: 实现（PG fault/breaker 读取注入最小接口，便于单测与 Task 8 接线）。
- [ ] **Step 4**: PASS（主检出）。Commit `feat: 候选过滤（冷却/冻结/并发/模型/Pod/熔断）`。

### Task 5: seat-agent 端口与 fake agent（2.3 前半）

**Files:**
- Create: `services/seat-router/src/scheduling/seat-agent.ts`
- Test: `services/seat-router/test/unit/fake-seat-agent.test.ts`

**Interfaces:**
- Produces:
  - `interface SeatAgentClient { dispatch(req: SeatDispatchRequest): Promise<SeatDispatchResult>; cancel(attemptRef: string): Promise<void> }`
  - `SeatDispatchRequest = { identityId: string; model: string; correlationId: string; attemptId: string; upstreamSessionId?: string | null; signal?: AbortSignal }`
  - `SeatDispatchResult = { ok: true; attemptRef: string; upstreamSessionId: string } | { ok: false; outcome: 'client_cancelled' | 'timeout' | 'upstream_error'; errorClass?: string; httpStatus?: number; retryable: boolean }`
  - `class FakeSeatAgent implements SeatAgentClient`——构造注入脚本 `Array<SeatDispatchResult | ((req) => SeatDispatchResult)>` 逐次弹出；记录每次 dispatch/cancel 调用供断言；支持挂起（deferred promise）以测超时/取消。

- [ ] **Step 1: 写失败单测**：脚本顺序返回；挂起模式可从外部 resolve 成功 / reject 为三种 outcome；cancel 后挂起 dispatch 以 `client_cancelled` 结束。
- [ ] **Step 2**: FAIL→实现→PASS。Commit `feat: seat-agent 客户端端口与 fake 实现`。

### Task 6: 派发服务「准入后→选身份→占用→派发→释放」（2.3 后半 + 2.4）

**Files:**
- Create: `services/seat-router/src/scheduling/dispatch-service.ts`
- Create: `services/seat-router/src/scheduling/scheduling-errors.ts`
- Test: `services/seat-router/test/integration/scheduling-dispatch-service.test.ts`

**Interfaces:**
- Consumes: StickyManager、CandidateSelector、store `acquireInflightSlot/releaseInflightLease/compareAndSetState/getState/setState`、SeatAgentClient、SchedulingEventRepository。
- Produces:
  - `class SchedulingUnavailableError extends Error { readonly retryAfterSeconds: number }`（scheduling-errors.ts；**不是** AppError，不映射 draft 码）。
  - `class DispatchService { dispatchRound(req: { callerId: string; model: string; correlationId: string; session: { callerId: string; sessionDigest: string }; attemptId: string; signal?: AbortSignal; timeoutMs: number }): Promise<DispatchOutcome> }`
  - `DispatchOutcome = { status: 'completed' | 'cancelled' | 'timeout' | 'upstream_error' | 'unavailable'; identityId?; upstreamSessionId?; retryAfterSeconds?; rebindReason? }`
  - 流程：粘滞命中且绑定身份仍可选 → 直接用（不重新打分）；绑定身份被排除（frozen/用完/不可恢复）→ `sticky_rebind` 事件（reason=排除原因）后重选；无候选 → append `dispatch_unavailable` 事件 + 抛 `SchedulingUnavailableError`（retryAfterSeconds = 全池最早冷却截止剩余秒，兜底 30s，**在调用 agent 之前**）。占用成功后 CAS state busy（pod= 本实例 POD_ID 注入），agent 返回后释放租约 + CAS 回 warm_idle（结果为 upstream_error 时状态迁移交给 Task 9 故障处理器，本任务只释放租约并记 `dispatch_finished` 事件）。取消/超时路径：cancel agent、释放租约、状态回 warm_idle。释放全部幂等（重复 release 返回 false 不抛）。

- [ ] **Step 1: 写失败测试**（注入 FakeSeatAgent + 真实 PG/Redis）：
  - 正常完成：租约释放、状态 warm_idle、`dispatch_finished` 事件。
  - 粘滞优先：候选中有更低字典序身份但粘滞绑定指向另一身份 → 仍派绑定身份。
  - 身份用完重建：绑定身份 quotaExhausted → rebind 事件 + 派新身份。
  - 取消：signal abort → outcome=cancelled、租约归零。
  - 超时：agent 挂起超 timeoutMs → outcome=timeout、租约归零、agent.cancel 被调。
  - 上游错误：outcome=upstream_error、租约归零、不换号（agent 只被调一次）。
  - 无可用身份：抛 SchedulingUnavailableError 且 FakeSeatAgent.dispatch **零调用**、事件已落。
  - 重复释放：dispatch 结束后手动再 release 同 leaseId 返回 false。
- [ ] **Step 2**: FAIL。
- [ ] **Step 3**: 实现 dispatch-service.ts 与 scheduling-errors.ts。
- [ ] **Step 4**: PASS（主检出）；全量 integration 回归无翻红。Commit `feat: 派发流水线与回合生命周期（含 2.4 无可用身份快速失败）`。

### Task 7: 429 分类与计数（3.1）

**Files:**
- Create: `services/seat-router/src/scheduling/upstream-error-classifier.ts`
- Create: `services/seat-router/src/scheduling/fault-handler.ts`
- Test: `services/seat-router/test/unit/upstream-error-classifier.test.ts`
- Test: `services/seat-router/test/integration/scheduling-fault-handler-429.test.ts`

**Interfaces:**
- Produces:
  - `classifyUpstreamError(input: { httpStatus: number; errorClass?: string; message?: string; rules: ClassificationRules }): { kind: 'quota_429' | 'rate_limit_429' | 'tos_403' | 'auth_403' | 'model_deny_403' | 'human_verification_403' | 'server_5xx' | 'unknown' }`
  - `ClassificationRules = { quota429Patterns: string[]; rateLimit429Patterns: string[]; tos403Patterns: string[]; auth403Patterns: string[]; modelDeny403Patterns: string[]; humanVerification403Patterns: string[] }`——匹配 errorClass/message 子串（大小写不敏感）；默认值来自 scheduling_policy JSON 的 `classification` 键，缺省用代码内默认表（默认表放 fault-handler.ts 导出 `DEFAULT_CLASSIFICATION_RULES`，E3 核实后只改配置）。
  - `class FaultHandler { handle429(identityId, classification, ctx: { resetTime?: Date | null; correlationId?; nowMs? }): Promise<'exhausted' | 'rate_limited' | 'recorded'>; }`——quota：一次判完（PG `quotaExhausted=true` + `cooldownUntil = resetTime ?? now+defaultQuotaCooldownMs` + Redis state→cooldown + 事件 `quota_exhausted` + 指标 identity_rejections{reason='429'}）；rate_limit：`store.recordRate429(identityId, 600_000)`，count ≥2 → state→rate_limited + `setRate429Cooldown(resetTime ?? now + backoffLadder[count])` + 事件，count=1 只记录返回 `'recorded'`；unknown：只 append 事件 `upstream_unknown_429`，返回 `'recorded'`，**状态与 PG 不动**。5xx 不进 handle429。

- [ ] **Step 1: 分类器单测**：quota/rate-limit 样本（`RESOURCE_EXHAUSTED`、`QuotaFailure`、`RATE_LIMIT_EXCEEDED` 等）各判对类；未知类别 → unknown；5xx → server_5xx；规则大小写不敏感；空 rules 用默认表。
- [ ] **Step 2**: FAIL→实现 classifier→PASS，commit `feat: 可配置 429/403 上游错误分类器`。
- [ ] **Step 3: 集成测试（429 路径）**：quota 一次 → PG exhausted+cooldown + Redis cooldown + 事件；限速窗口内第 1 次只计数（状态不变）、第 2 次 → rate_limited + 冷却截止落 rate429 键；超窗后计数重置（注入 nowMs）；unknown 只落事件、PG/Redis 状态断言不变。
- [ ] **Step 4**: FAIL→实现 fault-handler 429 分支→PASS（主检出）。Commit `feat: 429 分类处置（配额一次判完、限速两次冷却、未知只记录）`。

### Task 8: 403 四分类、双重确认与熔断（3.2）

**Files:**
- Create: `services/seat-router/src/scheduling/breaker-store.ts`
- Modify: `services/seat-router/src/scheduling/fault-handler.ts`（403 分支）
- Test: `services/seat-router/test/integration/scheduling-fault-handler-403.test.ts`

**Interfaces:**
- Consumes/Produces:
  - `class SchedulingBreakerStore { constructor(runner); isActive(scope: 'pool' | 'channel:channel2'): Promise<boolean>; freeze(scope, input: { reasonClass; correlationId?; actor? }): Promise<void>; restore(scope, input: { actor; sourceIp?; correlationId? }): Promise<boolean> }`——PG scheduling_breakers；freeze/restore 均写 scheduling_events（kind=`channel_frozen`/`channel_restored`，含 actor、correlation_id、before/after）。
  - `FaultHandler.handle403(identityId, classification, ctx: { correlationId?; actor?; nowMs? }): Promise<'frozen_channel' | 'auth_pending' | 'auth_isolated' | 'model_blocked' | 'hv_isolated' | 'pool_breaked' | 'ignored'>`：
    - tos：PG `tosFrozen=true` + Redis frozen + `scheduling_breakers.freeze('channel:channel2')` → `'frozen_channel'`。
    - auth：无记录或窗口（30s 宽限，`scheduling_identity_faults` first_at）外 → 插记录 confirm_count=1 → `'auth_pending'`；30s 内第二次 → confirm_count=2 → PG enabled=false + Redis frozen → `'auth_isolated'`（解除走 4.1 人工 API）。
    - model_deny：upsert scheduling_model_blocks（until=now+24h）→ `'model_blocked'`，身份/通道不动。
    - human_verification：identity 隔离 10 分钟（fault until）+ Redis rate429 冷却 10 分钟；查 24h 窗口内**不同 identity** 的 hv 记录 ≥1 → `scheduling_breakers.freeze('pool')` → `'pool_breaked'`。

- [ ] **Step 1: 写失败测试**：tos → 身份 frozen + 通道 breaker active + 事件含前后状态；auth 第一次 pending（身份可用）、宽限内第二次 isolated（enabled=false）；宽限窗外第二次仍是 pending；model_deny 只加模型封锁（身份 state 与 PG enabled 不变）；hv 单身份隔离 10 分钟；24h 内第二身份 hv → pool breaker active；Google 5xx 传给 handle403 → `'ignored'`（不换号、不冻结、无状态迁移）；restore 后 breaker inactive + 事件含 actor。
- [ ] **Step 2**: FAIL→实现→PASS（主检出）。Commit `feat: 403 四分类处置与整池/通道熔断`。

### Task 9: 熔断审计与调度指标（3.3）

**Files:**
- Create: `services/seat-router/src/scheduling/scheduling-metrics.ts`
- Modify: `services/seat-router/src/scheduling/dispatch-service.ts`（上游 5xx 走 fault 事件 + 指标，不换号）
- Test: `services/seat-router/test/integration/scheduling-metrics.test.ts`

**Interfaces:**
- Consumes: contracts 已注册指标 `jupiter_identity_state_count`（gauge，label state）与 `jupiter_identity_rejections_total`（counter，labels identity_id/reason）；SchedulingEventRepository；SchedulingBreakerStore。
- Produces: `class SchedulingMetrics { constructor(deps: { registry: Registry; identities; store; events }); observeIdentityStates(nowMs?): Promise<void>; incIdentityRejection(identityId, reason: '403' | '429'): void }`——observeIdentityStates 逐身份读 Redis state 聚合 set 各 state gauge 值（未设为 0）；incIdentityRejection 校验标签取值后递增。事件白名单断言：`channel_frozen`/`channel_restored`/`pool_breaked` 事件必含 actor、correlation_id、before_state、after_state。

- [ ] **Step 1: 写失败测试**：构造 reserve/cooldown/frozen 等 mixed 状态 → observeIdentityStates 后 gauge 值正确（frozen=2 等）；identity_rejections 计数按 identity+reason 累加；freeze/restore 事件 JSON 序列化后不含 `credential`/`token`/`secret` 子串且 actor/correlation_id 在场。
- [ ] **Step 2**: FAIL→实现→PASS（主检出）。Commit `feat: 调度状态 gauge、身份拒绝计数与熔断审计断言`。

### Task 10: 身份管理 API 与策略 API（4.1）

**Files:**
- Create: `services/seat-router/src/admin/scheduling-routes.ts`
- Create: `services/seat-router/src/admin/scheduling-schemas.ts`
- Create: `services/seat-router/src/scheduling/identity-service.ts`
- Modify: `services/seat-router/src/server.ts`（装配注册，≤10 行）
- Test: `services/seat-router/test/integration/admin-scheduling-api.test.ts`

**Interfaces:**
- Consumes: `adminAuth(deps, 'admin' | 'ops')`、AuditRepository、IdentityRepository、PolicyRepository、IdentityStateStore、SchedulingBreakerStore、SchedulingEventRepository。
- Produces（前缀 /admin/v1）：
  - `GET /identities`（reader）→ `{ identities: [...] }`（snake_case DTO，含 runtime 合并字段 state/pod/inflight）。
  - `POST /identities`（admin）→ 201；identity_id 重复 → 409 `identity_conflict`；非法参数（负并发、空模型数组、未知 channel）→ 400 `invalid_identity_params`。
  - `PATCH /identities/:identityId`（admin）→ 修改/启停（enabled）/冻结解冻（tosFrozen）；不存在 → 404；启停与冻结解冻同步 Redis 状态（停用→frozen，解冻→reserve 经 reconciler 规则或直接 reserve）+ 事件 `identity_updated`（before/after 白名单字段）。
  - `GET /scheduling/policy`（reader）、`PATCH /scheduling/policy`（admin）→ 审计 `policy_updated` 前后 policyData（白名单：classification、dispatch 等非敏感键）；version 乐观锁沿用。
  - `POST /scheduling/breakers/:scope/restore`（admin）→ 人工恢复审批位，audited。
  - 全部写操作经 AuditRepository.append + scheduling_events 双落。

- [ ] **Step 1: 写失败测试**：admin token 写全通、ops token 写全部 403；创建→查询往返不含 credential_ref 正文（返回的是引用串本身，断言无 `credential_value` 字段）；重复创建 409；负并发/空模型 400；PATCH 冻结后 Redis state=frozen 且事件在场；policy PATCH 后 GET 返回新值且审计 before≠after；breakers restore 后 inactive。
- [ ] **Step 2**: FAIL。
- [ ] **Step 3**: 实现 schemas（zod）→ identity-service（语义校验+审计+状态同步）→ scheduling-routes（形状校验 422，语义 400/404/409，与既有 admin/routes.ts 分层一致）→ server.ts 注册。
- [ ] **Step 4**: PASS + 全量 integration 回归（主检出）。Commit `feat: 身份与调度策略管理 API（审计完整、角色分离）`。

### Task 11: 调度状态与事件查询 API（4.2）

**Files:**
- Modify: `services/seat-router/src/admin/scheduling-routes.ts`
- Test: `services/seat-router/test/integration/admin-scheduling-query.test.ts`

**Interfaces:**
- Produces:
  - `GET /admin/v1/scheduling/state?identity_id=&state=&channel=`（reader）→ `{ identities: [{ identity_id, channel, state, pod, inflight, max_concurrency, allowed_models, cooldown_until, quota_exhausted, last_error_class }], total }`——PG 登记 × Redis 运行态合并；按 state 过滤用 Redis 值；`total` 为过滤后总数（服务端分页，翻页由 limit/offset 承担，总数供 console 分页器）。
  - `GET /admin/v1/scheduling/events?identity_id=&kind=&limit=&offset=`（reader）→ `{ events, total }`，limit 缺省 50 上限 200（与 audit 一致）；空结果返回 `{ events: [], total: 0 }`（console 空态契约）。
  - 派单理由：`dispatch_finished`/`dispatch_unavailable`/`sticky_rebind` 事件 details 含 reason，供坐席池子视图与告警熔断页。
- 说明：console 页面接线归 add-admin-console（config.yaml 分工）；本任务交付 API 且在测试中断言响应字段满足六子视图/告警熔断页所需数据面。

- [ ] **Step 1: 写失败测试**：seed 两身份不同状态 → state 按 state/channel 过滤正确、total 正确、无凭据字段；events 过滤与分页（limit 生效、total 恒全量）；空态形状；ops 可读。
- [ ] **Step 2**: FAIL→实现→PASS（主检出）。Commit `feat: 调度状态与事件查询 API（服务端分页与空态）`。

### Task 12: 双副本一致性与 6.1 fake 验证

**Files:**
- Test: `services/seat-router/test/integration/scheduling-dual-replica.test.ts`

**Interfaces:**
- Consumes: 全部前序产出（两个 DispatchService 实例、两个 IdentityStateStore 实例共享同 Redis/PG，模拟两副本进程内隔离）。

- [ ] **Step 1: 写失败测试**：
  - 粘滞：副本 A bind → 副本 B resolve 命中同一身份。
  - 并发：max=1 时两副本同时 dispatchRound → 恰一 completed 一 unavailable，且败方 agent 零调用。
  - 熔断：副本 A 触发 tos 冻结 → 副本 B select 立即为空 + breaker active。
  - key 吊销一致性：副本 A 禁用身份（enabled=false）→ 副本 B 候选过滤即时排除。
- [ ] **Step 2**: FAIL→若暴露实现缺陷则修复（允许小改前序模块）→PASS。
- [ ] **Step 3**: Commit `test: 双副本一致性（粘滞/占用/熔断/吊销，fake agent）`。
- [ ] **Step 4**: 报告记录：真实双进程、seat-ledger 聚合、agy-runtime 实例未接入，6.1 依 tasks 原文以 fake 完成 core 验证。

### Task 13: 全量验证与收尾（6.3 的 core 部分 + 报告 + 勾选）

- [ ] **Step 1**: 主检出跑 `npm test`、`npm run test:integration`、`npm run typecheck`；worktree 跑 `npx openspec validate add-seat-pool-scheduling --strict`。全部退出码 0。
- [ ] **Step 2**: 更新 `openspec/changes/add-seat-pool-scheduling/verification-report.md`：追加「组 2–4 验证」章节——实测命令与退出码、逐任务交付物、组5 BLOCKED 逐项登记（照抄 tasks 原文）、draft 错误码未转正阻塞、contracts 冻结导致的 D1 偏差、6.1 fake 阻塞记录、deferred minors。
- [ ] **Step 3**: tasks.md 勾选 2.1–2.4、3.1–3.3、4.1–4.2（仅 `[ ]`→`[x]`，加一行注记指向报告章节）。5.x/6.x 不动。
- [ ] **Step 4**: Commit `docs: 组2-4验证报告与 tasks 2.1-4.2 勾选`；`git status` 干净即收尾（不 merge、不 push）。

## Self-Review 记录

- 覆盖核对：2.1→T2；2.2→T3+T4；2.3→T5+T6；2.4→T6（unavailable 行为）；3.1→T7；3.2→T8；3.3→T9；4.1→T10；4.2→T11；6.1 fake→T12；报告/勾选→T13。组5 未排（BLOCKED）。
- 类型一致性：SchedulingEventRepository/StickyManager/CandidateSelector/FaultHandler/SchedulingBreakerStore 的签名在各任务 Interfaces 处已互相引用，无重命名漂移。
- 比例：计划以签名+断言为主，无成段实现转写。
