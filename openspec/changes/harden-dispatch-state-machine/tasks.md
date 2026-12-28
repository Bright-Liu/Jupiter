# Tasks

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

> 合并与验证纪律：本 change 与 add-seat-dispatch、add-seat-pool-scheduling 串行合并，建议 add-seat-dispatch 合并后 rebase 实施；迁移编号 apply 时先 `ls services/seat-router/migrations` 复核，撞号续编。本机不起 docker：本地只跑 `npm test`（test/unit）与 fastify inject；真实 Redis/PG 集成与真机演练后移九江（显式提供 `DATABASE_URL`/`REDIS_URL` 后跑 `npm run test:integration`）。

## 1. 契约扩展（shared/contracts 先行）

- [x] 1.1 在 `shared/contracts/src/metrics.ts` 的 `METRIC_CATALOG` 登记 6 个新指标：`jupiter_dispatch_reconcile_rounds_total`（counter，无标签）、`jupiter_dispatch_reconcile_actions_total`（counter，标签 `action`）、`jupiter_dispatch_lease_renewals_total`（counter，标签 `result`）、`jupiter_dispatch_lease_cleanup_total`（counter，标签 `trigger`）、`jupiter_dispatch_event_prune_total`（counter，无标签）、`jupiter_sticky_renewals_total`（counter，标签 `result`），每条 description 与 source 标注本 change；预期 `metricDefinitionSchema` 与注册表自检（唯一性、命名形态）通过。
- [x] 1.2 在 `shared/contracts/src/session-keys.ts` 新增副本心跳键族 `buildPodHeartbeatKey(podId)`/`parsePodHeartbeatKey(key)`（键段 `pod:{podId}:heartbeat`，pod 组件复用 `KEY_COMPONENT_PATTERN`，非法组件抛 ZodError，解析失败返回 undefined），并从 `src/index.ts` 导出；同步扩展 `scripts/generate-artifacts.ts` 的 session-key JSON Schema 输出与 `fixtures/vectors/`（至少合法心跳键、含 `:` 的非法 pod 两个向量）及黄金向量 manifest 条目；预期 `npm run gen:artifacts` 后 `data/metrics.json` 含 6 个新指标、`schemas/session-key-components.schema.json` 含新键定义，`test/artifact-drift.test.ts`、`test/golden-vectors.test.ts`、`test/schema-cross-validation.test.ts`、`test/session-keys` 相关测试全绿。
- [x] 1.3 契约包独立验收：在 `shared/contracts/` 依次运行 `npm run typecheck`、`npm test`、`npm run build`；预期三条命令全部退出码 0，`dist/` 产出新导出；检查 diff 只含 `shared/contracts/` 内文件（src、schemas、data、fixtures），不碰 `services/` 与 `web/`。

## 2. 配置项与可靠性指标实现

- [ ] 2.1 在 `services/seat-router/src/config.ts` 按 design D8 增加 13 个环境变量的 zod 解析与默认值（reconcile/pod-heartbeat/lease/renew/sticky/event-retention/prune 各组），并实现跨字段校验：`DISPATCH_LEASE_RENEW_ENABLED=false` 时 `DISPATCH_ROUND_TIMEOUT_MS < DISPATCH_LEASE_TTL_MS` 否则 ConfigError；心跳 TTL 不小于间隔；续期间隔满足 `0 < x < leaseTtl`；保留天数 1-3650、批次 1-10000、周期下限；错误消息只含变量名不含变量值；预期在 `test/unit/config.test.ts` 新增默认值快照、各非法值、续期关闭冲突、续期开启允许长超时四类用例，`npm test` 全绿。
- [ ] 2.2 新增调度可靠性指标模块（新建 `src/scheduling/reliability-metrics.ts` 或扩展现有 `scheduling-metrics.ts`，apply 时按合并后现状选择），构造时对 6 个指标名逐个过 `metricNameSchema` 并对照 `findMetricDefinition`，校验标签名与注册表一致；`action`/`result`/`trigger` 用 TS 联合类型加运行时白名单双闸（仿 `SchedulingMetrics` 的 reason 处理），越界值抛错不静默；预期新增 `test/unit/reliability-metrics.test.ts`（或并入 scheduling-metrics 单测）覆盖注册成功、标签漂移抛错、越界标签抛错，本地 `npm test` 绿。

## 3. rate_limited 冷却到期恢复

- [ ] 3.1 修改 `src/scheduling/candidate-selector.ts` 规则 6：`rate_limited` 排除条件从「状态位 OR 冷却活跃」改为仅 `rate429.cooldownUntilMs !== null && cooldownUntilMs > nowMs`；同步更新文件头规则 6 注释、`CANDIDATE_EXCLUSION_REASONS.rateLimited` 注释与类头时间语义说明（reason 字符串值 `rate_limited` 不变）；预期新增/更新单元级用例（fake `CandidateStateSource` 固定 nowMs）覆盖：截止在未来仍排除、截止等于 now 放行、截止早于 now 放行、state=rate_limited 但无 cooldown 字段放行，本地 `npm test` 绿；既有 `test/integration/scheduling-candidate-selector.test.ts` 的 OR 旧口径用例同步改写并标注九江集成运行。
- [ ] 3.2 在 `src/scheduling/state-reconciler.ts` 增加 `rate_limit_recovered` 对账动作：对 `state==='rate_limited'` 身份先重读 rate429 快照，冷却重新活跃（截止 > now）则跳过；无截止或截止过期时，pod 非空强制写 `warm_idle` 且保留原 pod、pod 为空写 `reserve`（pod=null），generation 在现值上 +1，只写 state 键、不删不改 inflight field；动作计数 `jupiter_dispatch_reconcile_actions_total{action='rate_limit_recovered'}`；预期以 store 桩单测覆盖「新冷却跳过/有 pod 保留/无 pod 回 reserve/不触碰租约」四个分支，真实 Redis/PG 用例补入 `test/integration/scheduling-reconciler.test.ts`（九江 `npm run test:integration` 运行）。
- [ ] 3.3 fastify inject 回归：在 `test/unit/` 按 `chat-dispatch.test.ts` 的 buildApp+inject+FakeSeatAgent 风格新增用例，构造 `rate_limited` 状态加已过期冷却截止的身份，POST `/v1/chat/completions` 预期 HTTP 200 且选中该身份并完成 Fake 回合；另一用例构造未来冷却截止，预期 503 `model_dispatch_unavailable` 且带 Retry-After；本地 `npm test` 绿。
- [ ] 3.4 范围红线自查：本任务不实现官方 usage 端口、`agy -p /usage` 解析、到期预热与轮换打分（归 add-seat-pool-scheduling 任务 5.1-5.6，BLOCKED-ON-E3）；预期 diff 中无 usage 解析/预热/策略打分新模块，design D1 边界注释落在代码注释里。

## 4. 副本心跳与健康集合探针

- [ ] 4.1 实现副本心跳组件（`src/scheduling/pod-heartbeat.ts` 或等价位置）：按 `SCHEDULING_POD_HEARTBEAT_INTERVAL_MS` 周期对契约键 `buildPodHeartbeatKey(podId)` 执行 `SET key <podId> PX <TTL>`，开关 `SCHEDULING_POD_HEARTBEAT_ENABLED` 默认开，定时器 `unref()` 并暴露 `stop()` 供关停序列 clearInterval；预期用假 Redis 与假定时器的单元测试断言 SET/PX 参数、默认间隔与 TTL 取自配置、开关关闭不产生写命令、stop 后再推进假时钟无写入。
- [ ] 4.2 实现健康 Pod 探针：SCAN `seat:sched:pod:*`（或经契约键前缀派生的 match 模式）后用 `parsePodHeartbeatKey` 归因得到存活 pod 集合；探针返回类型放宽为 `Promise<ReadonlySet<string> | null>`，Redis 异常或结果不可信（如 SCAN 失败）时返回 null；`CandidateSelector` 规则 9 改为仅在集合非 null 且不含 `state.pod` 时排除，null 时跳过 pod_unhealthy 判定；`SCHEDULING_POD_HEARTBEAT_ENABLED=false` 时装配回退到现有 `deriveHealthyPods` 状态扫描探针；预期 fake 依赖单测覆盖「集合含 pod 保留、不含 pod 排除、null 跳过规则 9」三场景，本地 `npm test` 绿。
- [ ] 4.3 探针可观测与容错：探针内部 catch 记录结构化 warn（不含令牌/连接串）并累加失败观测（可用 rounds 日志或 reliability 指标的失败面，不新增未登记指标名）；预期单测断言探针 Redis reject 时 `select()` 不 reject、不产出 pod_unhealthy 误排，且 warn 桩被调用。

## 5. 对账循环装配与死节点归属重置

- [ ] 5.1 在 `StateReconciler`（或其装配的新协作方法）实现死节点重置步骤，全部条件满足才写：健康集合为非空集合、`entry.pod !== null` 且不在集合内、`store.countInflight(id, now) === 0`、当前状态为 busy/warm_idle/rate_limited 等带归属运行态；满足后强制写 `{ state: 'reserve', pod: null }`（generation+1，沿用 reconciler 强制写口径）并计 `jupiter_dispatch_reconcile_actions_total{action='dead_pod_reset'}`；健康集合为 null 或空集合时整步跳过；frozen/cooldown 不归本动作；预期桩单测覆盖「死 pod 且零租约重置、死 pod 但有存活租约跳过、健康 pod 不动、空/null 集合全部跳过、frozen 不走本动作」五个分支。
- [ ] 5.2 在 `src/server.ts` 的 `assembleDispatchStack` 装配对账循环：为 reconciler 建独立 Redis 连接（第 4 条调度侧连接，遵守一 store 一连接），构造 `StateReconciler`（identities/policy/dispatchStore/redis 四依赖），装配后立即调度首轮（不阻塞 `app.listen`，异常 catch 记日志与失败计数），其后 `setInterval` 按 `SCHEDULING_RECONCILE_INTERVAL_MS` 运行；单飞标志保证上一轮未完成时跳过本轮并 warn；每完成一轮 `jupiter_dispatch_reconcile_rounds_total` +1；定时器 `unref()`；扩展 `ShutdownComponents` 与 `createShutdownRunner` 纳入 clearInterval 与该连接 quit（沿用已交付的优雅停机幂等范式）；预期在 `test/unit/graceful-shutdown.test.ts` 新增/扩展用例断言关停时定时器被清理、新 Redis 连接进入 quit 序列且 quit 失败走 disconnect 不阻断，本地 `npm test` 绿。
- [ ] 5.3 集成测试（真实 Redis/PG，九江）：扩展 `test/integration/scheduling-reconciler.test.ts` 覆盖死 pod busy 无租约被重置为 reserve、有未过期租约不重置、空健康集合不重置；扩展 `test/integration/scheduling-dual-replica.test.ts` 覆盖两副本并发对账的终态一致性（身份不被重复破坏、代次单调）；在九江显式提供 `DATABASE_URL`/`REDIS_URL` 后 `npm run test:integration` 全绿，结果回填本文件。
- [ ] 5.4 真机故障演练（BLOCKED-ON-现场与用户窗口，可能消耗测试身份额度）：九江滚动 seat-router 并在旧 Pod 写有 busy 归属后删除旧 Pod，预期心跳 TTL（默认 45s）过期后 ≤2 个对账间隔内残留 busy 身份被重置为无主可派发状态，`GET /admin/v1/scheduling/state` 可见恢复，`/metrics` 出现 rounds 与 `action="dead_pod_reset"` 序列；演练记录（时间、配置、观测）写入 change 验证报告。

## 6. 回合租约续期与启动约束

- [ ] 6.1 在 `src/scheduling/identity-state-store.ts` 新增 `renewInflightLease(identityId, leaseId, ttlMs, nowMs?)`：在实例级 watch 互斥锁内 WATCH inflight 键、HGET 本 leaseId，value 为有限数字且 `> nowMs` 时 MULTI 执行 HSET 新过期时刻与 PEXPIRE（TTL 与 acquire 一致）并返回 renewed；field 不存在或已过期返回 `{ renewed: false, reason: 'lost' }`；WATCH 冲突按 `CAS_MAX_RETRIES` 重试，最终冲突抛错；预期在 `test/integration/scheduling-state-store.test.ts` 新增用例：未过期续期后 value 与键 PTTL 顺延、过期/不存在返回 lost 且不新建 field、其他 field 不受影响，九江 `npm run test:integration` 运行。
- [ ] 6.2 在 `DispatchService` 接入在途续期：占用成功并 CAS busy 后启动续期定时器，间隔取 `DISPATCH_LEASE_RENEW_INTERVAL_MS`（默认 floor(TTL/3)），每次调 `renewInflightLease` 续同一 leaseId；completed/cancelled/timeout/upstream_error 所有终态路径与占用失败分支都清理定时器（复用现有 settle/finish 结构，不新增泄漏路径），timer `unref()`；结果计 `jupiter_dispatch_lease_renewals_total{result}`（renewed/lost/failed），lost/failed 记 warn 但不中断回合；构造依赖新增 `leaseTtlMs` 由 `server.ts` 从 `DISPATCH_LEASE_TTL_MS` 传入（补上当前漏传）；预期 `test/unit/scheduling-dispatch-service` 风格桩测试（假定时器 + store 桩）覆盖：长回合触发多次同 leaseId 续期、每个终态后定时器清零、lost 计数且回合照常收尾、并发计数在续期期间不超 maxConcurrency，本地 `npm test` 绿。
- [ ] 6.3 配置闸门与部署物：完成 2.1 的跨字段校验并在 `deploy/k8s/seat-router.yaml` ConfigMap 与 `deploy/k8s/README.md` 补 `DISPATCH_LEASE_TTL_MS`、`DISPATCH_LEASE_RENEW_ENABLED`、`DISPATCH_LEASE_RENEW_INTERVAL_MS` 三键及「关闭续期时回合超时必须小于租约 TTL」的排障说明（deploy/ 改动只在 apply 批准后进行，立项不修改）；预期 README 占位/变量清单逐项可对照，YAML 语法校验通过。
- [ ] 6.4 fastify inject 长回合回归：用可控延迟的 FakeSeatAgent 配合短 TTL/短续期间隔配置（测试内注入，不等待真实 120 秒），inject 一个 chat completions 回合；预期存储桩/假 Redis 观察到同一 leaseId 多次 renew、回合 200 完成后 `releaseInflightLease` 返回 true 且无残留心跳；本地 `npm test` 绿。
- [ ] 6.5 真机长回合项（BLOCKED-ON-用户确认烧额度）：九江把 `DISPATCH_ROUND_TIMEOUT_MS` 调到 >120000 并保持续期默认开，跑通一个真实长回合；预期 `/metrics` 有 `result="renewed"` 增长、回合期间该身份 inflight 计数不超过 maxConcurrency、结束后租约 field 释放；结论与耗时回填验证报告。

## 7. 粘滞命中续期

- [ ] 7.1 在 `IdentityStateStore` 新增 `renewStickyBinding(callerId, sessionDigest)`：对契约粘滞键执行 `PEXPIRE key stickyTtlMs`（复用构造注入的 TTL，默认 30 分钟），键不存在时 Redis 返回 0 并视为 no-op，不 GET/SET、不改变值；预期在 `test/integration/scheduling-sticky.test.ts` 新增用例：存在键 TTL 被重置且 JSON 值逐字段不变、不存在键不抛错，九江集成运行。
- [ ] 7.2 在 `StickyManager` 新增 `touch(key)`（或 `renew`）薄方法委托存储；`DispatchService.dispatchRound` 在 `resolveBinding` 返回非空且未判定为悬空绑定后、本回合处理前调用一次，受 `SCHEDULING_STICKY_RENEW_ENABLED`（默认 true）控制，best-effort try/catch：成功计 `jupiter_sticky_renewals_total{result='renewed'}`，异常计 `{result='failed'}` 与 warn 但不影响选号和响应；续期不修改 binding、不推进 generation、不写 `sticky_rebind` 事件；预期单元测试与 fastify inject 用例断言：续期前后 identityId/upstreamSessionId/generation 完全一致、无重绑定事件、Redis 抛错时回合仍正常返回且 failed 计数 +1，本地 `npm test` 绿。
- [ ] 7.3 真机/集成长会话项：九江可用短粘滞 TTL 配置验证同一 sessionKey 跨越原 TTL 边界连续两回合，预期第二次仍命中同一身份与上游会话标识、无 sticky_rebind 事件；或在真实 >30 分钟连续会话抽验；结果回填。

## 8. 过期租约 field 惰性回收

- [ ] 8.1 修改 `acquireInflightSlot`：WATCH/HGETALL 遍历计数时，把 value 为有限数字且 `<= nowMs` 的过期 field 收集为待删列表，在既有 MULTI 事务中对这些 field 排队 HDEL（与 HSET 新 field、PEXPIRE 同事务），实际删除 field 数累加 `jupiter_dispatch_lease_cleanup_total{trigger='acquire'}`；损坏 value（非有限数字）不删，维持 warn 与不计数；预期在 `test/integration/scheduling-state-store.test.ts` 预置过期、存活、损坏三类 field 后占用：过期 field 被 HDEL、存活与损坏 field 保留、占用成功且存活计数正确，九江集成运行。
- [ ] 8.2 修改 `releaseInflightLease` 过期分支：HGET 得到本 leaseId 对应有限数字且 `<= nowMs` 时，在 WATCH/MULTI 内 HDEL 该自身 field，EXEC 成功后返回 false（语义仍为「未释放存活租约」），删除数累加 `jupiter_dispatch_lease_cleanup_total{trigger='release'}`；field 不存在（nil）维持 unwatch 返回 false 且不产生计数；预期集成用例覆盖「过期释放只删自身 field 且返回 false」「其他 lease field 不动」「同一 leaseId 重复 release 幂等」。
- [ ] 8.3 若实现中抽出过期 field 筛选纯函数（如 `collectExpiredFields(entries, nowMs)`），在 `test/unit/` 补边界单测：`expireAt === nowMs` 判过期、未来时间保留、NaN/非数字不删；预期本地 `npm test` 绿；若不抽函数，该边界由 8.1 集成用例覆盖并在任务记录说明。
- [ ] 8.4 真机体积观测（九江）：高频身份经滚动/异常退出演练后，用 `HGETALL`/`HLEN` 抽查 inflight 哈希 field 数，对照 `jupiter_dispatch_lease_cleanup_total` 序列确认只增不减问题收敛；若仍有不可接受体积（如大量损坏 field），把周期 SCAN 清理（design D5 方案 C）记录为后续 change 输入，本 change 不扩范围实现。

## 9. scheduling_events 索引与保留期清理

- [ ] 9.1 新建迁移：apply 时先 `ls -1 services/seat-router/migrations/ | sort` 复核最大编号（立项日为 `20261224000002_capacity_runtime.js`，计划文件名 `20261224000003_scheduling_event_indexes.js`；若已被占用按当前最大号续编，禁止改动已应用迁移）；迁移 `up` 用 `pgm.createIndex` 在 `seat_control.scheduling_events` 建 `idx_scheduling_events_identity_event`（`identity_id, event_id`）与 `idx_scheduling_events_kind_event`（`kind, event_id`），均 `ifNotExists: true`，沿用仓内只提供 up 的惯例；若实施时表已具生产规模，改用 node-pg-migrate noTransaction 加 `CREATE INDEX CONCURRENTLY` 并在任务记录原因；预期 `test/integration/migrations.test.ts` 在真实 PG（BLOCKED-ON-现场，九江）验证迁移成功、`pg_indexes` 能查到两索引且重复执行幂等。
- [ ] 9.2 在 `src/scheduling/scheduling-event-repository.ts` 新增 `pruneExpiredEvents(input: { cutoff: Date; batchSize: number }): Promise<{ deleted: number; batches: number }>`：以参数化 `DELETE ... WHERE event_id IN (SELECT event_id FROM seat_control.scheduling_events WHERE ts < $1 ORDER BY event_id LIMIT $2)` 分批循环直到本批删除 0 行，返回总行数与批次数；不提供通用 delete/update，append/list 语义不变；预期用 fake QueryRunner 的单元测试断言 SQL 含固定子查询与 LIMIT、cutoff/批次参数传递、循环终止与计数，本地 `npm test` 绿；真实 PG 删行与保留边界用例补入 `test/integration/scheduling-event-repository.test.ts`（构造新旧事件，只删 cutoff 之前，九江运行）。
- [ ] 9.3 装配事件清理器：随派发栈创建独立 `setInterval` 循环（风格对齐任务 5.2：unref、try/catch、stop 纳入关停序列，不与对账单飞锁共用），按 `SCHEDULING_EVENT_PRUNE_INTERVAL_MS` 周期运行；`SCHEDULING_EVENT_RETENTION_ENABLED=false`（默认）时不创建定时器/不执行 DELETE；开启后 cutoff=`now - SCHEDULING_EVENT_RETENTION_DAYS 天`、batch=`SCHEDULING_EVENT_PRUNE_BATCH_SIZE`，每轮删除行数累加 `jupiter_dispatch_event_prune_total` 并输出含 cutoff/批次数/行数的结构化日志，单轮失败 catch 后下轮重试；预期假定时器 + fake repository 单测覆盖默认关闭零删除、开启分批删除、repository reject 不杀定时器三个场景，本地 `npm test` 绿。
- [ ] 9.4 真机数据库项（九江）：迁移后用 `EXPLAIN`/`EXPLAIN ANALYZE` 验证 `GET /admin/v1/scheduling/events` 的 identity/kind 过滤分页查询命中两索引之一；在用户确认的维护窗口临时开启保留清理并手工插入超期事件，验证分批删除、保留期内事件不动与指标增长，验证后恢复既定配置；结果与 EXPLAIN 摘要回填验证报告。

## 10. 全量验证、合并纪律与归档

- [ ] 10.1 在仓库根运行 `openspec validate harden-dispatch-state-machine --strict`；预期输出 `Change 'harden-dispatch-state-machine' is valid`，退出码 0；若报 Scenario 井号数、Requirement 描述超 500 字符、缺 Purpose/ SHALL/MUST 等问题，只在 `openspec/changes/harden-dispatch-state-machine/` 目录内修复并重跑至通过；不使用 `--all`。
- [ ] 10.2 在仓库根运行 `scripts/verify-all.sh`；预期 shared/contracts 先构建，随后各包 typecheck 与 seat-router `npm test`（test/unit）全部通过，最后的 npm audit 步骤需公网 registry；若 audit 因网络或既有漏洞失败，如实区分环境问题与本 change 引入问题并记录，不得跳过验证步骤。
- [ ] 10.3 汇总本地 fastify inject 与单元回归：到期恢复（3.3）、租约续期（6.4）、粘滞续期（7.2）三组场景在 `services/seat-router` 的 `npm test` 中全绿；预期不依赖本机 docker，不新增需要真实 Redis/PG 才能跑的 unit 用例。
- [ ] 10.4 九江集成验收：在可连真实 Redis/PG 的环境设置 `DATABASE_URL`/`REDIS_URL` 后运行 `npm run test:integration`，预期 migrations、scheduling-state-store、scheduling-reconciler、scheduling-sticky、scheduling-dual-replica、scheduling-event-repository、scheduling-candidate-selector 相关用例全绿；5.4、6.5、7.3、8.4、9.4 真机项在用户批准与额度确认后执行并勾选，未执行项保持 `[ ]` 并在验证报告标注 BLOCKED-ON-现场。
- [ ] 10.5 合并与归档：实施前确认 add-seat-dispatch 已合并并 rebase 到最新 main，迁移号撞号按 9.1 续编；按全局 worktree 纪律小步提交（用户未批准前不创建 worktree/分支、不 git add/commit）；归档使用 openspec-archive-change 流程，新能力规格合入 `openspec/specs/dispatch-reliability/spec.md`；platform-contracts 规格无需新增 MODIFIED 条文（指标目录与会话键扩展属于其既有「契约条目经 OpenSpec 评审增补 + 工件生成」机制，本 change 的 proposal/design 已登记来源）。
