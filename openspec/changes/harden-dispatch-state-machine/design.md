# Design

## Context

本 change 是立项文档，只描述设计与任务，不在本阶段改代码。2026-12-28 对 trunk 逐文件复核，六类缺口的现状锚点如下（行号会漂移，以符号与注释为准）：

- 限速死锁：`services/seat-router/src/scheduling/candidate-selector.ts` 的 `firstExclusionReason` 规则 6（约 224-229 行）把 `state?.state === 'rate_limited'` 与 `rate429.cooldownUntilMs > nowMs` 用 OR 连接。状态位由 `fault-handler.ts` `handleRateLimit429`（约 320-354 行，强制写 `rate_limited` 在 334 行、写冷却截止在 335 行）写入后，没有任何到期迁回路径。`StateReconciler.restoreRecords` 只处理 frozen/cooldown/正常三分支，不识别 rate_limited 到期。
- 对账零装配：`scheduling/state-reconciler.ts` 导出 `StateReconciler`（类在 69 行），提供 `restoreFromPg` 与 `reconcile`（后者含 SCAN 孤儿清理），但 `src/` 内除注释外无 `new StateReconciler`；唯一引用在 `test/integration/scheduling-reconciler.test.ts`。`server.ts` 的 `assembleDispatchStack`（245-313 行）装配 selector/sticky/store/faultHandler/dispatchService，不装配 reconciler，也没有任何 `setInterval` 后台循环（全 src 仅 dispatch-service 的回合超时 `setTimeout`）。
- 健康集合自引用：`server.ts` `deriveHealthyPods`（271-285 行）从 `warm_idle`/`busy` 状态条目收集 distinct pod。死节点残留的 busy 条目会把死 pod 自己放进健康集合，规则 9（candidate-selector.ts 239-241 行）对这类残留永远不触发；241-243 行注释自陈「误判窗口由上游失败处置兜住，权威健康判定归 E4/E7」。
- 租约无续期：`dispatch-service.ts` 138-139 行 `DEFAULT_LEASE_TTL_MS = 120_000`，构造函数接受 `leaseTtlMs`（204 行）但 `server.ts` 299-308 行装配时未传入，生产恒用默认。租约是 HASH field（value=过期毫秒），存储层只有 acquire/release/count，无 renew；回合超时 `roundTimeoutMs` 由 `routes/chat-dispatch.ts` 约 210 行透传。`config.ts` 108-109 行注释「须小于 DEFAULT_LEASE_TTL_MS」，但跨字段校验（126-137 行）只校验 ADMIN/OPS token，没有超时与 TTL 的约束。
- 粘滞无续期：`sticky-manager.ts` 全文 95 行只有 `resolveBinding`/`bind`/`clear`；`IdentityStateStore.setStickyBinding`（526-529 行）每次 SET 带 `PX stickyTtlMs`，默认 30 分钟（83-84 行），没有 `PEXPIRE`/touch 方法。
- 过期 field：`identity-state-store.ts` 34-36 行注释「读侧过滤，不做破坏性清理」；`releaseInflightLease`（375-396 行）在 field 不存在或已过期时直接 `unwatch` 返回 false（382-385 行），不 HDEL；`acquireInflightSlot`（326-366 行）WATCH/HGETALL 已遍历全部 field 但只计数不清理。键级 `PEXPIRE` 在每次 acquire 时按 TTL 重设（357 行），热身份键长期不过期。
- 事件表：迁移 `migrations/20261224000001_scheduling_core_runtime.js` 39-62 行建 `scheduling_events`，只有 `event_id bigserial` 主键，无二级索引。`SchedulingEventRepository.list`（118-141 行）固定 `ORDER BY event_id`，过滤列白名单为 `identity_id`、`kind`（48-51 行）。
- 迁移编号：`migrations/` 当前四个文件，最大为 `20261224000002_capacity_runtime.js`；命名约定 `<14 位时间戳>_<名称>.js`，由 `src/db/migrate.ts` 的 `MIGRATION_FILE_PATTERN = /^\d+_.+\.js$/` 识别，只提供 up 是仓内先例。
- 契约纪律：`shared/contracts/src/metrics.ts` 的 `METRIC_CATALOG` 是指标名唯一注册表，未登记名过不了 `metricNameSchema`，`data/metrics.json` 由 `npm run gen:artifacts` 生成并有 `test/artifact-drift.test.ts` 漂移检查；`session-keys.ts` 冻结四类键格式（sticky 与 identity 三键），新增键族必须扩展正本与黄金向量（`fixtures/vectors/` + manifest）。
- 测试约定：`npm test` 只跑 `test/unit/**`（vitest.config.ts），`test/integration/**` 需显式 `npm run test:integration` 且强制真实 `DATABASE_URL`/`REDIS_URL`（test/integration/support.ts，缺省直接报错）。本机不起 docker，本 change 的本地验证以 unit 与 fastify inject（参照 `test/unit/chat-dispatch.test.ts`）为主，真实 Redis/PG 后移九江。

## Goals / Non-Goals

**Goals:**

- 修掉 rate_limited 状态位死锁，冷却到期身份自动恢复候选且不丢占槽语义。
- 把 StateReconciler 以可配置、可观测、可回滚的周期循环装配进派发栈，并让死节点残留归属可被安全重置。
- 保证长回合（可超过 120 秒）下并发租约计数不失守，或在配置层拒绝不安全组合。
- 长会话粘滞不因 30 分钟 TTL 静默断上下文。
- 高频身份 HASH 不被过期 field 无限撑大。
- 事件查询有索引支撑，事件增长有可配置的保留期清理手段。
- 全部新增指标与键名先入 `shared/contracts` 注册表与工件。

**Non-Goals:**

- 不做 E3/E8 的官方 usage 冷却策略、预热恢复、轮换与均衡出票（add-seat-pool-scheduling 5.x）。
- 不做 k8s API 级权威节点健康判定与 RBAC 部署（E4/E7 容量波）；本 change 用 Redis 心跳给出 v1 健康集合。
- 不做 PG 分区/归档、pg_cron 等重运维保留方案。
- 不重写租约存储形态（不换 Lua、不换 key 结构、不引入新依赖）。
- 不改 seat-agent、agy-shell、web 与通道一链路。

## Decisions

### D1 rate_limited 恢复：冷却截止是唯一活跃判据，状态迁回归对账

选择侧规则 6 改为：仅当 `rate429.cooldownUntilMs !== null && cooldownUntilMs > nowMs` 时以 `rate_limited` 排除；`state==='rate_limited'` 单独不再构成排除理由。边界沿用全仓口径：严格大于，等于 now 即到期放行。这样即使状态位尚未被任何循环迁回，身份在冷却到期后的第一次 select 也会重新进入候选；后续占用成功的 CAS busy 会自然覆盖陈旧状态。

状态位迁回由对账循环的 `rate_limit_recovered` 动作补齐，避免管理面 `/admin/v1/scheduling/state` 长期显示陈旧 rate_limited：对账读到 `rate_limited` 时重读 rate429 快照，截止仍在未来则跳过（故障处置刚写了新冷却）；无截止或截止已过才迁回——`pod` 非空写 `warm_idle` 并保留原 pod（限速处置明确「限速仍占槽位」，fault-handler `clearPod: false`），`pod` 为空写 `reserve` 且 pod=null；generation 在现值上 +1。迁移只写 state 键，不触碰 inflight HASH 的任何 field。

已知边界：上游 `reset_time` 为过去时间时，`setRate429Cooldown` 按现状是 no-op（identity-state-store.ts 477-478 行），会产生「rate_limited 状态但无未来截止」的组合；新判据下该身份立即可恢复，不再形成即时死锁，此场景纳入单测。

与 add-seat-pool-scheduling 5.3 的区分：5.3 是 BLOCKED-ON-E3 的官方 usage 端口、reset_time 归一、到期 `agy -p` 预热恢复与轮换策略；本决策只让既有冷却截止（服务端 reset_time 或本地退避阶梯）到期后状态机不锁死，不实现任何 usage 解析、预热或打分，默认退避阶梯常量不变。

### D2 对账循环部署形态：进程内单飞定时器 + Redis 副本心跳健康集合

**健康集合来源选型。** 现状 `deriveHealthyPods` 自引用（Context 已述），三选一：

- 方案 A：调 k8s API 列 Pod。权威，但仓内当前无 ServiceAccount/Role/RoleBinding（deploy/k8s 全目录无 RBAC 对象），也无 k8s client 依赖，部署面与真机验证成本高，权威节点判定本就规划归 E4/E7。否决为 v1。
- 方案 B：静态环境变量列健康 Pod。滚动更新后新 Pod 名全部变化，配置更新滞后会把全部新 Pod 误判为死节点。否决。
- 方案 C（推荐）：Redis 副本心跳。每个派发副本按间隔写带 TTL 的心跳键，健康集合由 SCAN 存活心跳键得到；死副本心跳在 TTL 后自动消失，滚动更新无需改配置；不引入新依赖、不需要集群 RBAC，与现有 Redis 状态外置架构一致。

心跳键族 `pod:{podId}:heartbeat` 是新缓存键，MUST 先在 `shared/contracts/src/session-keys.ts` 增加 `buildPodHeartbeatKey`/`parsePodHeartbeatKey` 与组件 schema、JSON Schema 工件、黄金向量和 manifest 条目（tasks 1.1）。完整键仍由 seat-router 外拼 `SCHEDULING_KEY_PREFIX`（`seat:sched:pod:<podId>:heartbeat`），使对账 SCAN 统一遍历；orphan 清理用 `parseIdentityKey` 归因，心跳键首段是 `pod` 而非 `identity`，解析为 undefined 被跳过，绝不误删。

心跳参数：间隔 `SCHEDULING_POD_HEARTBEAT_INTERVAL_MS` 默认 15000，TTL `SCHEDULING_POD_HEARTBEAT_TTL_MS` 默认 45000（3 个周期，容忍一次 Redis 抖动）；每次心跳用 SET PX 覆盖。`POD_ID` 缺失时派发栈本就不装配（server.ts 206 行三要素闸门），不存在无 podId 的心跳。

**候选过滤 fail-open。** `healthyPods` 探针返回 `ReadonlySet<string> | null`：Redis 读失败或心跳集合尚不可信时返回 null，CandidateSelector 规则 9 在 null 时跳过（不得按空集合处理，否则所有带 pod 身份被误排）。探针实现对 SCAN/GET 异常 catch 后记 warn 与指标，不向 select 抛错。心跳开关关闭时探针回退到现有 `deriveHealthyPods` 状态扫描，保留回滚路径。

**对账循环形态。** 在 `assembleDispatchStack` 内构造 `StateReconciler`（新增独立 Redis 连接做第 4 个注入句柄，遵守「一 store 一连接」与 reconciler 自带 redis 句柄的约定；关停纳入 `createShutdownRunner` 的 `schedulingRedis` 序列）。循环用 `setInterval`：

- 装配后立即调度首轮（不 await、不阻塞 `app.listen`），首轮与每轮异常 catch：记结构化 warn 与失败计数，绝不让后台异常变成 unhandled rejection 或拖垮进程。
- 单飞：上一轮 reconcile 未结束时跳过本轮并记 warn，避免 PG/Redis 慢时请求堆叠。
- 间隔 `SCHEDULING_RECONCILE_INTERVAL_MS` 默认 60000，zod 校验最小值 10000 防误配热循环；主开关 `SCHEDULING_RECONCILE_ENABLED` 默认 true，关闭后不创建定时器（心跳可由独立开关关闭）。
- 定时器 `unref()`，避免阻止进程退出；优雅关停序列先 `clearInterval` 再关 Redis（#15 优雅停机已交付的范式）。

**死节点重置动作的安全条件（全部满足才写）。** 对账在既有 PG 恢复与孤儿清理之外新增一步：条目 `pod` 非空、pod 不在非空健康集合、`countInflight(identity, now) === 0`（读侧存活租约为零）、当前状态属于带归属的运行态（busy/warm_idle/rate_limited）。满足后强制写 `{ state: 'reserve', pod: null }`，generation +1，计 `jupiter_dispatch_reconcile_actions_total{action='dead_pod_reset'}`。两条硬防护：

1. 健康集合为 null 或空集合时跳过死节点重置（空集合可能是心跳未建立或探针降级，不能批量重置全池空闲身份）。
2. 有任一存活租约（含本副本在途回合）时跳过：被 SIGKILL 的旧副本租约最长在 TTL（默认 120 秒）后被读侧过滤，届时才允许重置；重置不删 inflight field，过期 field 的物理回收归 D5。

frozen/cooldown 身份仍走 reconciler 既有 PG 权威分支，不用死节点动作处理。多副本并发对账的幂等性由强制写与上述条件收敛；v1 九江按单副本试点验证，双副本滚动演练列为真机任务。

### D3 回合租约选型：心跳续期 + 启动配置闸门（组合方案）

- 方案 A 只做启动约束：零新机制，但不支持真实长回合；agy 编码类回合超过 120 秒时只能被迫把 TTL 调大，而 TTL 是全局值，调大后异常退出的租约占位更久。
- 方案 B 只做续期：支持长回合，但续期关闭或间隔配错时没有防线。
- 裁决采用组合 C：

1. `DISPATCH_LEASE_TTL_MS` 新增为显式配置（正整数，最小 10000，默认 120000），`assembleDispatchStack` 把它传入 `DispatchService`（补上当前漏传）。
2. 新增 `renewInflightLease(identityId, leaseId, ttlMs)` 存储原语：在实例互斥锁内 WATCH 租约键，HGET 本 leaseId，field 存在且 value>now 才 HSET 新过期时刻并对键 PEXPIRE（与 acquire 同 TTL）；field 不存在或已过期返回 `{ renewed: false, reason: 'lost' }`；WATCH 冲突走既有重试上限。不新增 Lua。
3. `DispatchService` 在占用成功、CAS busy 之后启动续期定时器：间隔 `DISPATCH_LEASE_RENEW_INTERVAL_MS` 默认 `floor(ttl/3)`（默认 TTL 下 40000ms），配置值必须为 `0 < interval < ttl`。每次回合至多一个心跳；completed/cancelled/timeout/upstream_error 全部终态路径与「占用失败无租约」分支都不遗留定时器（统一在现有 settle/finish 路径 clear，timer `unref`）。
4. 续期结果计 `jupiter_dispatch_lease_renewals_total{result='renewed'|'lost'|'failed'}`：Redis 命令异常为 failed（catch 后下一轮重试，定时器不自杀）；lost 表示 field 已过期或消失（如 Redis 故障切换丢键），记 warn 并停止本轮续期，但不强行中止上游回合（进程内没有安全中止 agy 回合的手段），最终 release 仍是幂等 no-op。规格只承诺「Redis 可用且续期成功期间，同一 leaseId 持续被计数、并发上限不失守」，不承诺 Redis 数据丢失场景。
5. 启动闸门：`DISPATCH_LEASE_RENEW_ENABLED=false`（默认 true）时，`loadConfig` 跨字段校验 `dispatchRoundTimeoutMs < leaseTtlMs`（严格小于），冲突抛 `ConfigError`，消息只列变量名（沿用 config 纪律）。续期开启时不加该约束：回合仍被 `roundTimeoutMs` 本地竞速兜底（超时 cancel + 释放），续期只保证租约不先于回合过期。

对在途请求影响：续期是新增旁路命令，不改变 acquire/release 语义；默认配置下 90 秒超时 < 120 秒 TTL，即使续期开关回滚关闭，现网行为仍满足闸门。

### D4 粘滞续期：命中即 PEXPIRE，只延寿不改值

`IdentityStateStore` 新增 `renewStickyBinding(callerId, sessionDigest)`：对 contracts 正本构造的粘滞键发 `PEXPIRE key stickyTtlMs`，单命令原子，不 GET 不 SET；键不存在时 Redis 返回 0，方法视为 no-op（不报错）。TTL 复用现有 `stickyTtlMs`（构造注入，默认 30 分钟），不新增 TTL 配置。

`StickyManager` 新增 `touch`/`renew` 薄方法委托存储；不修改 binding 对象、不推进 generation、不 append 事件。`DispatchService.dispatchRound` 在 `resolveBinding` 得到非空绑定、且该身份未被判定为 PG 悬空删除时调用一次（回合开始处，与本轮是否最终成功派发无关：被暂态原因拒绝的会话仍是活跃会话，保留绑定利于客户端重试）。调用 best-effort 包裹：失败只计 `jupiter_sticky_renewals_total{result='failed'}` 与 warn，不改变选号、不抛进主链路；成功计 `{result='renewed'}`。开关 `SCHEDULING_STICKY_RENEW_ENABLED` 默认 true，关闭后完全不调 PEXPIRE，行为同今日。

策略上选择「每次命中都续满 TTL」而非「剩余 TTL 低于一半才续」：后者需要 PTTL+条件判断，省的一条命令相对于每回合并发的 select/acquire/state 读写可忽略，却多一套分支与测试。续期不参与候选排序，不影响均衡出票。

### D5 过期租约 field 清理裁决：占用时惰性 HDEL + 释放自身过期 field

三个候选：

- A 维持现状（读侧过滤 + 键级 TTL）：零写入放大，但热身份键每次 acquire 都把键级 PEXPIRE 滑回 120 秒，键永不整体过期；异常退出（SIGKILL、Redis 断连导致 release 未执行）留下的 field 在高频 HASH 中只增不减，HGETALL 与 WATCH 段成本随 field 数线性增长。不能作为唯一方案。
- B 惰性清理（推荐）：两处。其一，`acquireInflightSlot` 的 WATCH/HGETALL 本就遍历全部 field，在同一 MULTI 事务内对「value 为有限数字且 `<= nowMs`」的过期 field 排队 HDEL，再 HSET 新 field 与 PEXPIRE；计数判定与删除在同一 watch 段，WATCH 冲突按既有重试重来，不引入新事务模型，也无额外往返。其二，`releaseInflightLease` 读到本 leaseId 的值是有限数字但已过期（`<= nowMs`）时，在 WATCH/MULTI 内 HDEL 这一个自身 field 后返回 false；field 为 nil（不存在）维持 no-op。只删本 leaseId 自己的 field，其他 field 一概不动，保留「旧 Pod 过期租约释放不了新占用」的保证。
- C 周期 SCAN/HGETALL 清理：覆盖全量键，但给大 HASH 增加周期性 CPU 与 Redis 往返放大，且 D2 对账循环已有职责；v1 不做。若九江真机观测到 B 后仍有不可接受的 field 体积（例如大量损坏 value），再单独立 change 做周期清理。

安全边界：损坏 value（`hashNumberOrNull` 返回 null）不删，维持 warn 与「不计数」现状，避免误删无法判定的 field；键级 PEXPIRE 继续作为整键无活跃 field 时的最终回收。每次实际删除的 field 数累加 `jupiter_dispatch_lease_cleanup_total{trigger='acquire'|'release'}`（计数器按删除 field 数递增，不是按事务次数）。

### D6 事件索引与保留期：新迁移两索引 + 应用内分批清理（默认关）

迁移文件计划名 `20261224000003_scheduling_event_indexes.js`（apply 时先 `ls` 按最大号续编，见合并纪律）。`up` 内用 `pgm.createIndex` 在 `seat_control.scheduling_events` 建两个显式命名索引：

- `idx_scheduling_events_identity_event` ON (`identity_id`, `event_id`)
- `idx_scheduling_events_kind_event` ON (`kind`, `event_id`)

均 `ifNotExists: true`，沿用仓内迁移只提供 up 的惯例，不写 down。当前表未上生产、数据量小，用普通 CREATE INDEX（迁移事务内）即可；若 apply 时现场已有可观数据，任务要求改用 node-pg-migrate 的 noTransaction 模式 + `CREATE INDEX CONCURRENTLY`，该判断与执行记录留在实施任务里。

保留期方案三选一：PG 分区 + DROP PARTITION 最干净但要重建表与迁移双写；pg_cron 依赖托管 PG 扩展；应用内定时分批 DELETE 与现有仓库/装配/指标体系一致，v1 采用。`SchedulingEventRepository` 新增 `pruneExpiredEvents({ cutoffMs, batchSize })`：`DELETE FROM scheduling_events WHERE event_id IN (SELECT event_id FROM scheduling_events WHERE ts < $1 ORDER BY event_id LIMIT $2)`，循环到本批删除行数为 0；参数化、列名固定，不接受调用方传表名/SQL 片段。清理器随派发栈装配独立 `setInterval`（不复用对账单飞锁，但同风格 unref、catch、关停 clear）：

- `SCHEDULING_EVENT_RETENTION_ENABLED` 默认 **false**：审计留存天数需用户/九江现场确认（开放问题 Q1），未确认前不自动删事件。
- `SCHEDULING_EVENT_RETENTION_DAYS` 默认 90（开启时生效，zod 整数 1-3650）；`SCHEDULING_EVENT_PRUNE_INTERVAL_MS` 默认 86400000（24 小时，最小 3600000）；`SCHEDULING_EVENT_PRUNE_BATCH_SIZE` 默认 1000（1-10000）。
- 每轮删除行数累加 `jupiter_dispatch_event_prune_total` 并写结构化日志（cutoff、批次数、总行数）；清理失败只记 error 日志与指标失败面（复用 counter 不新增错误码），下轮重试。
- 索引迁移与清理开关解耦：索引随迁移无条件生效；清理器只控 DELETE。

### D7 契约扩展：6 个指标 + 1 个心跳键族，先契约后服务

新增指标全部进入 `shared/contracts/src/metrics.ts` 的 `METRIC_CATALOG`（name 符合 `jupiter_` snake_case，counter 以 `_total` 结尾），并 `npm run gen:artifacts` 重生成 `data/metrics.json`，由 artifact-drift 测试守门：

| 指标名 | 类型 | 标签 | 用途 |
| --- | --- | --- | --- |
| `jupiter_dispatch_reconcile_rounds_total` | counter | 无 | 完成的对账轮次（首轮与周期轮，成功跑完一轮 +1） |
| `jupiter_dispatch_reconcile_actions_total` | counter | `action` | 对账身份级动作数，白名单 `dead_pod_reset`/`rate_limit_recovered`/`orphan_removed` |
| `jupiter_dispatch_lease_renewals_total` | counter | `result` | 租约续期结果，白名单 `renewed`/`lost`/`failed` |
| `jupiter_dispatch_lease_cleanup_total` | counter | `trigger` | 惰性清理的过期 field 数，白名单 `acquire`/`release` |
| `jupiter_dispatch_event_prune_total` | counter | 无 | 保留期清理删除的事件行数 |
| `jupiter_sticky_renewals_total` | counter | `result` | 粘滞续期结果，白名单 `renewed`/`failed` |

标签值白名单在 seat-router 实现侧仿 `SchedulingMetrics` 的 reason 双闸（TS 联合类型 + 运行时校验），契约注册表只冻结标签名（与既有 `identity_id,reason` 同惯例）。心跳键族按 D2 扩展 session-keys 正本、`schemas/session-key-components.schema.json`（经生成脚本）与 `fixtures/vectors/` 黄金向量及 manifest。不新增错误码：本 change 不改变 HTTP 错误响应集合，`model_dispatch_unavailable` 等码维持现状。

### D8 新增配置项总表

| 环境变量 | 默认值 | 校验/约束 | 开关与回滚作用 |
| --- | --- | --- | --- |
| `SCHEDULING_RECONCILE_ENABLED` | `true` | 布尔 | 关：停对账循环与死节点/rate_limited 迁回（既有 PG 恢复能力也不周期跑） |
| `SCHEDULING_RECONCILE_INTERVAL_MS` | `60000` | 整数，`>=10000` | 对账周期 |
| `SCHEDULING_POD_HEARTBEAT_ENABLED` | `true` | 布尔 | 关：健康集合回退状态扫描（旧行为），不写心跳键 |
| `SCHEDULING_POD_HEARTBEAT_INTERVAL_MS` | `15000` | 整数，`>=1000` | 心跳写入周期 |
| `SCHEDULING_POD_HEARTBEAT_TTL_MS` | `45000` | 整数，`>= interval` | 心跳键 TTL |
| `DISPATCH_LEASE_TTL_MS` | `120000` | 整数，`>=10000` | 租约 TTL，传入 DispatchService |
| `DISPATCH_LEASE_RENEW_ENABLED` | `true` | 布尔 | 关：启动强制 roundTimeout < leaseTtl |
| `DISPATCH_LEASE_RENEW_INTERVAL_MS` | `40000` | 整数，`0 < x < leaseTtl` | 续期周期，默认 floor(TTL/3) |
| `SCHEDULING_STICKY_RENEW_ENABLED` | `true` | 布尔 | 关：粘滞不续期（旧行为） |
| `SCHEDULING_EVENT_RETENTION_ENABLED` | `false` | 布尔 | 事件清理总开关，默认不删 |
| `SCHEDULING_EVENT_RETENTION_DAYS` | `90` | 整数 1-3650 | 保留 cutoff |
| `SCHEDULING_EVENT_PRUNE_INTERVAL_MS` | `86400000` | 整数，`>=3600000` | 清理周期 |
| `SCHEDULING_EVENT_PRUNE_BATCH_SIZE` | `1000` | 整数 1-10000 | 单批 DELETE 上限 |

配置解析沿用 `config.ts` 既有 zod + 跨字段校验风格；非法值启动失败且错误消息只含变量名。deploy ConfigMap 与 README 在实施任务中同步这些键与默认值。

## Risks / Trade-offs

- **对账误重置活跃身份** → 四重条件（非空健康集合、pod 不在集合、零存活租约、运行态归属）+ 强制写幂等；对在途请求零影响：在途回合持有未过期 lease field，`countInflight > 0` 时直接跳过。主开关一键停循环；误重置后的身份回到 reserve 仍可被选中，不删 PG 数据。
- **后台定时器泄漏或阻止停机** → 全部 `unref()`，关停序列 clearInterval 后再 quit Redis；续期心跳挂在回合终态路径统一 clear，并有单测用假定时器断言终态后无残留回调。
- **续期 Redis 命令放大** → 每长回合每 40 秒一次 WATCH/MULTI，量级等于一次 acquire；失败不重试到失控（下一节拍再试），lost 即停。
- **启动校验阻断现网部署** → 仅在显式 `DISPATCH_LEASE_RENEW_ENABLED=false` 时强制超时 < TTL；默认续期开启且现网 90s < 120s，升级即兼容。若现场已把超时调到 ≥120s 又关闭续期，新版本按预期 fail-fast，README 与部署任务写明两条解法（开续期或调小超时）。
- **惰性 HDEL 与并发事务相互打断** → 删除与占用在同一 WATCH/MULTI watch 段，冲突走既有 `CAS_MAX_RETRIES` 重试；只删过期 field，存活 field 与其他租约不受影响，集成测试用双连接（仿 scheduling-dual-replica）覆盖跨连接并发。
- **事件清理误删审计数据** → 默认关闭；开启后 cutoff 严格按 ts 与保留天数计算，只删超期行，分批限锁；回滚仅需关开关，已删行不可恢复，故保留天数默认保守且开放问题 Q1 需用户确认。
- **新契约条目与兄弟 change 撞车** → 指标名带 `dispatch_`/`sticky_` 特性前缀，心跳键用新 `pod` 段；若 add-seat-dispatch 先引入同名条目，rebase 时以契约注册表为准合并，不私造别名。
- **合并冲突** → 与 add-seat-dispatch 同改 server.ts/dispatch-service.ts/chat-dispatch 链路， MUST 串行；建议 add-seat-dispatch 合并后 rebase 开工。
- **真机未验证项** → 双副本滚动死节点重置、>120s 真实长回合、>30 分钟粘滞、PG 索引与清理批次均依赖九江真实 Redis/PG；本地以 unit + fastify inject + 假定时器/假仓库覆盖逻辑，集成测试按现有真实依赖风格写好但运行后移，tasks 中逐项标注。

## Migration Plan

1. 契约先行合入：shared/contracts 指标/键正本 + 生成工件 + 向量，契约包测试与 build 绿。
2. 服务侧按 tasks 分组实施，本地每组配 unit/fastify inject 验证；不接触集群。
3. 迁移文件随代码评审；在九江部署窗口先 `npm run migrate`（或部署 Job）应用 `20261224000003`（实际编号以当时最大号续编），用 `pg_indexes` 与 `migrations.test.ts` 核对两索引。
4. 滚动 seat-router 新镜像（携带新 ConfigMap）：观察启动日志无 ConfigError、心跳键出现、`jupiter_dispatch_reconcile_rounds_total` 增长。
5. 真机演练（用户在场并确认额度/清理策略后）：杀旧副本验证死节点重置；构造或等待 >120s 回合验证续期；短 TTL 配置验证粘滞续期；开启事件清理验证分批删除。
6. 回滚：镜像回退上一 tag + 还原 ConfigMap 即可；新索引保留不影响旧版本；新增 Redis 键（心跳）带 TTL 自动消亡；事件清理默认关，无数据回滚需求。

## Open Questions

- Q1：`scheduling_events` 审计留存天数与清理开关默认值。本 design 建议默认 90 天且 `SCHEDULING_EVENT_RETENTION_ENABLED=false`，待用户/九江确认是否有更长审计留存要求（如 180/365 天）。
- Q2：健康集合是否在 E4/E7 阶段切换为 k8s API 权威源并补 ServiceAccount/RBAC；Redis 心跳作为无 RBAC 环境兜底保留多久，待容量波设计评审。
- Q3：九江生产形态是单副本还是双副本起步；多副本下对账单飞是「每副本都跑（幂等收敛）」还是需要 Redis 选主，待双副本演练后决定是否加选主锁。
- Q4：租约续期间隔与 TTL 比值（建议 1/3）、心跳 TTL 倍数（建议 3）需在真机观测 Redis 负载与故障检测时延後校准。
- Q5：死节点重置目标态定为 `reserve + pod=null`（保守、语义为无运行期归属）；若真机证明 warm 进程在 seat-agent 侧仍存活、需要保留 warm_idle 归属语义，apply 期可改为 `warm_idle` 保留可恢复 pod 名，需同步补规格场景与测试。
