# Design

## Context

seat-ledger 的查询面与存储面已归档上线：Fastify 服务监听 3100，`attempts` 表以 `attempt_id` 为主键、`(correlation_id, attempt_no)` 为唯一键，写入侧的多 VALUES upsert 与事务内 `DELETE + INSERT ... SELECT` 聚合重算已在 `shared/ledger-client/src/writer.ts`、`src/aggregate.ts` 实现并有 PG 集成测试。但这套写入能力目前只被 seat-ledger 自身进程以 `new LedgerClient(pool)` 空转引用（仅用于 hung 计数与关停），三个生产端都没有调用它：

- assistant-adapter 已有事件组装器 `buildChannel1Event` 与 `LedgerSink` 端口/日志实现，但生产 `onLedger` 回调只写一行日志。
- agy-shell 已有 `LedgerSink` 接口、日志 sink 与 `toChannel2LedgerEvent` 映射，但只装配日志 sink，且映射拒绝失败/取消/缺用量回合。
- seat-agent 不产生台账事件，只把 `process.env` 清洗后透传给同 Pod 的 agy-shell 子进程。

同时评审确认了 11 项缺陷（见 proposal「11 项已核实缺陷」），核心是：writer 关停丢数据、start 校验不全、error_class 词表错位使 429/403 聚合恒 0、quota-diff 多模型误报、identities 无分页、缺索引/时间上限/保留期、日志关闭、adapter 口径与超时、单测空跑。

约束（来自已归档规格与用户指令）：

- 事件字段、错误码、指标名以 `shared/contracts` 为唯一正本；不得私造字段与错误码；改正本必须重新生成 JSON Schema/数据工件并过漂移测试与黄金向量双消费。
- 台账故障 MUST NOT 中断已经开始的模型流（seat-ledger spec「写入可靠性」）。
- 本 change 只改 `openspec/changes/complete-ledger-pipeline/` 内文件完成立项；批准前不动 services/、web/、deploy/。
- 本地验证以纯单测与 Fastify inject 为主；真实 PG 集成与九江验收标 DEFERRED。

## Goals / Non-Goals

Goals：

1. 打通「生产端 → HTTP 批量上报 → seat-ledger 校验/幂等落库 → 聚合重算 → 查询/对账消费」全链。
2. writer 客户端达到可在生产进程长期运行的可靠性：有界、可退避、可优雅关闭、坏记录不堵队列。
3. 收口 #39–#47 全部 P2：分类一致、对账准确、分页完整、查询有界、数据有保留、日志可排障、adapter 口径与超时正确、单测不再空跑。
4. 部署物与网络策略可直接在九江 apply（本 change 只改文件，不执行）。

Non-Goals：见 proposal 同名节。设计层面另外明确：不引入消息队列/死信表；不把 ledger-client 改成同时兼容「进程内 PG 直写 + HTTP」的双模式类，而是拆成两个职责明确的导出面；不做跨服务分布式事务，批量语义以单请求单事务为界。

## Decisions

### D1 拓扑与端点：生产端 HTTP 上报，seat-ledger 独占台账库写入

```
assistant-adapter ──┐
agy-shell(seat-agent Pod) ──┤── HTTP POST /ledger/v1/attempts/events (Bearer LEDGER_WRITER_TOKEN)
                             │            │
                             └────────────┴──> seat-ledger:3100
                                                  ├─ Zod 逐条校验（contracts 正本）
                                                  ├─ 单事务批量 upsert attempts
                                                  ├─ 事务内 recomputeAggregates
                                                  └─ PostgreSQL（seat_ledger schema）
```

- 生产端不持有台账库连接串、不直连 PG。理由：现有 network-policies 只给 seat-ledger 与 assistant-adapter 放行了 PG（adapter 是为准入库 `seat_control`，不是台账库 `seat_ledger`）；让三个生产端直连台账库会扩大凭据与 schema 耦合面，也使幂等/聚合逻辑出现多份实现。
- 端点定稿为 `POST /ledger/v1/attempts/events`。备选 `/ledger/v1/ingest` 更短，但现有全部台账路由都在 `/ledger/v1/<资源>` 下，`attempts/events` 表达「attempt 事件集合」与 REST 层级一致；最终命名在 tasks 1.3 实现时允许二选一，但 MUST 同步 `ledger-api.yaml`、网络策略注释与本 design，不得静默分叉。
- 请求体为 contracts 新增的 ingest 信封 `{ "events": [ <开始项|终态项>, ... ] }`，条目用 `event_kind` 判别：`attempt_start`（开始记录，对应现有 `StartRecord` 字段组）与 `attempt_finish`（现有 `ledgerEventSchema` 通道一/二终态事件）。不把 `event_kind` 塞进现有 `ledgerEventSchema` 的事件对象，避免破坏已冻结的 strict 五字段组与黄金向量；判别只存在于新信封层。
- 批量上限：`LEDGER_INGEST_MAX_BATCH` 缺省 200 条，批条数超限走路由层 400 `invalid_parameter`（tasks 1.6 信封级校验）；Fastify `bodyLimit` 缺省 1 MiB（可配置），请求体超 bodyLimit 的 413 保留框架响应（不改写为 `invalid_parameter`，两者语义在 `ledger-api.yaml` 描述与部署 README 中区分说明）。

### D2 认证选型：新增独立写令牌 `LEDGER_WRITER_TOKENS`，复用哈希比较与守卫结构

选定方案：seat-ledger 配置新增 `writerTokens: string[]`（环境变量 `LEDGER_WRITER_TOKENS`，逗号分隔，与 `ADMIN_TOKENS`/`OPS_TOKENS` 同构）。ingest 路由使用新增 `requireWriter` preHandler：

- 命中 writer 令牌集合 → 放行（角色 `writer`，仅 ingest 端点）。
- 命中 admin 令牌 → 放行（break-glass 与手工重放；admin 本就有全部权限）。
- 命中 ops 令牌或 `sk-seat-` caller key → 403 `admin_role_denied`（ops 是只读角色，caller key 不得进入服务间平面）。
- 无/未知令牌 → 401 `admin_auth_required`。

备选方案与否决理由：

- **复用 OPS_TOKENS**：否决。OPS 令牌可读全部台账与对账数据，分发给三个生产工作负载会扩大泄露面；轮换运维只读令牌会被迫重启生产业务进程，反之亦然。
- **复用 ADMIN_TOKENS**：否决，理由同上且 admin 可触发对账 run/导入，权限过大。
- **k8s ServiceAccount Token / 服务账号**：本期集群清单明确 `automountServiceAccountToken: false`（seat-ledger 与业务 Deployment 都是），引入 SA 令牌评审与 TokenReview 校验依赖 k8s API，超出「文件级部署物」范围；保留为未来演进。

实现复用 `auth.ts` 的 SHA-256 + `timingSafeEqual` 与「只比对摘要、错误不含令牌」纪律。生产端配置 `LEDGER_WRITER_TOKEN`（单数，Secret 键），服务端配置是可多值的 `LEDGER_WRITER_TOKENS`。错误码全部使用 `errors.ts` 已注册六码，**不新增错误码**，因此不触发 platform-contracts「六个局部码」场景的修订。

### D3 幂等：以 attempt_id 与 `(correlation_id, attempt_no)` 自然键为准，不新增 event_id 字段

- 开始项：`INSERT ... ON CONFLICT (correlation_id, attempt_no) DO NOTHING`（现有 `buildStartInsert` 语义）。
- 终态项：`ON CONFLICT (correlation_id, attempt_no) DO UPDATE`（现有 `buildEndInsert` 语义）；`attempt_id` 主键冲突同样被 ON CONFLICT 覆盖。
- 同一批次因 5xx/网络超时被客户端整批重试时，服务端重放结果等价：行不重复、计数不叠加；聚合重算按受影响分组 `DELETE + INSERT ... SELECT`，重放后聚合值相同。
- 不引入独立 `event_id` 与去重表：contracts strict 事件没有该字段，私加违反唯一正本约束；`att_<uuid>` 形态的 `attempt_id`（`generateAttemptId`）已全局唯一并由客户端在缺省时回填，承担事件级去重键。传输层不强制 `Idempotency-Key`；若九江验收发现「同一 attempt_no 不同 attempt_id」的客户端重试形态（理论上不应发生，attempt_id 在首次构造时固定并随重试保留），再走 contracts 变更增加信封级 `event_id` 与 `ingest_requests` 去重表，列为 Open Question。
- 批次内允许同时包含同一键的 start 与 finish：start 先插入 started 行，finish 在同事务 upsert 为终态；顺序由服务端按「先 start 后 finish」排序后写入，避免多 VALUES 同键内部冲突。

### D4 部分失败、坏记录隔离与客户端死信

服务端：

1. 信封级校验（body 是对象、`events` 是非空数组、条数 ≤ 上限、`event_kind` 可判别）失败 → 400 `invalid_parameter`，不写库。
2. 条目级逐条 safeParse：合法条目进入待写集合；非法条目进入 `rejected[]`，含 `index`、可选 `attempt_id`、`field_paths`（沿用 `LedgerValidationError.issues` 只含字段路径、绝不含字段值的纪律）。
3. 合法条目在**单事务**内批量写入并做聚合重算；事务失败（PG 故障）→ 整个请求 5xx `internal_error`，客户端可安全整批重试（D3 幂等）。条目语义冲突（如通道与用法不匹配但 Zod 未拦住）若在 SQL 层暴露，按事务失败处理并由日志定位，不做静默部分提交。
4. HTTP 200 响应体：`{ "accepted": <n>, "rejected": [ ... ] }`。全部被拒也是 200 + `accepted:0`：这是「批内部分失败」而非请求级错误；客户端只对 5xx/网络错误重试，对 rejected 不重试。

客户端（重写后的 HTTP `LedgerEventWriter`）：

- 队列项为已通过 Zod 的 start/finish 记录；入队前完成全字段校验，校验失败直接走死信出口（计数 `writeDroppedTotal` + 脱敏 warn 日志，含字段路径），不进入队列，杜绝坏记录卡住队头。
- 死信不建表、不写磁盘：本期以指标 + 日志为死信出口（日志采集在九江已有 stdout JSON 链路）；坏记录的原始 payload 可能含敏感字段，MUST NOT 整体入日志。
- 发送失败按现有指数退避（base 100ms、上限 5s、maxRetries 5）重试整批；重试耗尽按现有 `dropOldestQueued` 优先牺牲最旧 end 项并计 `jupiter_ledger_write_dropped_total`。

### D5 队列背压、close 有界排空与指标

- 保留 `BoundedQueue`（容量缺省 10000、batchSize 缺省 200 与服务端上限对齐、flushIntervalMs 200ms）。队列满时沿用驱逐最旧项策略，**不阻塞生产主链路**：assistant-adapter 的 `onLedger` 在 executor 内被 try/catch 包裹且模型流不等待台账；agy-shell 的 sink 调用同样是同步 fire-and-forget 边界。背压以「丢弃 + 指标 + 日志」表达，而不是反压模型响应（seat-ledger spec 明确台账故障不得中断已开始的响应）。
- 新增待发量观测：writer 暴露 `pending`（队列长度）与 `lastFlushAgeMs`，由各服务 `/metrics` 或 seat-ledger 现有 `syncMetrics` 模式同步；指标名 MUST 先登记进 contracts `METRIC_CATALOG`（补齐归档报告遗留项 9 的一部分：六个既有 ledger 指标与新增 writer 指标一并登记），未登记名过不了契约约定校验。
- `close()` 语义重写：
  1. 置 `closed`，清 interval 与 retry timer。
  2. 若有在途 `processing` 批次，等待其完成，最多等 `closeDrainTimeoutMs`（缺省 10000ms，配置项）。
  3. 循环 `drain(batchSize) → POST`，直到队列空、或达到总排空时限/最大轮数（有界，防止 PG 长时间故障时关停无限挂起，顺带关闭归档遗留项 1 的关停挂起风险）。
  4. 时限到仍有剩余：把剩余条数计入 `writeDroppedTotal`（或新增 `writeCloseRemaining` 计数，命名以 contracts 登记为准）并 `onError`/warn 日志输出剩余数，不输出事件内容。
  5. 每次 POST 使用独立 AbortSignal 超时（`httpTimeoutMs` 缺省 5000ms），避免关停 drain 被死连接拖住。

### D6 query_count 裁决：通道一一次成功查询计 1，失败草稿不产生 token 伪造

- GE `streamAssist` 响应不提供 token usage（assistant-adapter 现有协议层无 usage 解析），因此通道一沿用已冻结契约：`usage: { query_count: 1 }`，六个 token 字段不存在（schema 为 `channel1Usage` 严格对象）。
- 计量时点裁决：**一次进入执行编排且拿到终态的查询尝试计一条 `query_count=1` 的终态事件**，与现有 `buildChannel1Event` 一致（成功/失败都产生终态行；取消按既有映射归 `failed` 且 `error_class=null`）。聚合 SQL 的 `query_count = count(channel='channel1' AND status<>'started')` 已排除 started 行，因此「开始项」不重复计数。
- 重试语义：adapter 对上游 5xx/429 有进程内重试（`GE_MAX_RETRIES`），每次尝试有独立 `attempt_id`/`attempt_no`，对应台账多行（与「每次上游尝试一行、换号另记」一致）；`query_count` 统计的是**上游尝试次数**而非对外请求数。该口径在 design 与台账页文案保持「尝试次数」语义；若未来要对外请求级计数，另立 change。
- 通道二成功终态携带六 token 字段与 quotatype（现有 `channel2Usage`）；失败、取消、缺用量回合按 D7 的缺失标记入账，MUST NOT 写零值 token 冒充真实用量。

### D7 通道二五类记录与「用量缺失」契约形态

agy-shell 在回合生命周期已有 `ledgerStart`（server.ts 约 209 行）与 `ledgerEnd`（约 300 行）两个发射点，取消与超时都收敛到终态 `ledgerEnd`。本 change 把 sink 从 1 个日志 sink 扩展为 `[httpSink, logSink]`（日志 sink 保留为降级与本地排查），并把 `toChannel2LedgerEvent` 拆成两个映射：

1. `toChannel2StartItem(event, ctx)`：产出信封 `attempt_start` 项（字段来自现有 `AgyRuntimeEvent` 与 `LedgerCallContext`），开始即可见，支撑 hung 扫描。
2. `toChannel2FinishItem(event, ctx)`：产出 `attempt_finish` 项：
   - 成功且 `usageSource==='final'` 且用量可解析 → 现有完整 `channel2LedgerEventSchema` 形态。
   - 失败/取消/超时/缺用量 → contracts 新增的**用量缺失形态**：在通道二事件的 `usage` 联合中增加 `channel2UsageMissing = { status: 'missing', reason: <登记词表> }`（strict，reason 为枚举：`upstream_error`/`cancelled`/`timeout`/`usage_unavailable`/`intermediate_suppressed` 等，最终词表在 tasks 1.2 与黄金向量定稿），并允许 `result.status` 为 `failed`；成功但缺用量的边缘情形同样用 missing 形态且在 reason 区分。
   - `usageSource==='intermediate'`（tool_calls 挂起的中间估算）继续禁止映射为完整用量事件（防双计裁决不变），改为发 missing 形态（reason=`intermediate_suppressed`）或仅发开始项；推荐前者，保证回合终态可追溯。
3. 契约演进 MUST 同步：`ledger-event.ts` Zod 正本 → `npm run gen:artifacts` 重新生成 `schemas/ledger-event*.json` 与数据工件 → 在 `fixtures/vectors/` 增加 missing/start 向量 → `golden-vectors.test.ts` 双消费通过 → 更新 `openspec/specs/platform-contracts/spec.md` 中「台账事件 schema」「黄金测试向量」的描述（apply 期规格同步，proposal Impact 已登记此例外；本立项目录按指令不放 platform-contracts delta）。

### D8 error_class 自由字符串入库与分类桶映射（#39）

- ingest 不按词表拒收：`ledger-event.ts:65` 的 `error_class` 现状是 `z.string().min(1).nullable()` 自由字符串，本 change 保持该现状，ingest schema 不为它加枚举或正则校验，未登记形态照常入库。contracts 新增 `src/error-classes.ts`（或并入 `error-codes.ts`，实现时以 contracts 现有组织为准）提供的词表只作为「分类桶映射」的正本，供聚合与告警消费，不是写入校验器。
- 生产端实际形态（词表登记与测试以此为基准）：
  - agy-shell（`src/errors.ts:49-62`）产出：`rate_limit`、`tos_violation`、`auth`、`identity_cooldown`、`channel_frozen`、`client_disconnected`、`other`；注意 draft 预置映射里的 `channel_frozen_by_tos` 实际不存在，正确码是 `channel_frozen`。
  - assistant-adapter（`src/errors.ts:65-71`）产出：`upstream_status_*`（`errorClassFor` 的 `` `${kind}_${status}` `` 形态，如 `upstream_status_429`）、`upstream_body`、`identity_unavailable`、`invalid_request`。
- `LEDGER_ERROR_CLASS_VALUES` 登记上述生产端形态与平台码子集（字符串值与 `ERROR_CODE_CATALOG` 对齐）：`model_not_allowed`、`source_ip_not_allowed`、`caller_rpm_limit_exceeded`、`caller_concurrency_limit_exceeded`，本地终态类 `round_timeout`、`upstream_unavailable`、`cancelled`（如采用）、`internal`；draft 码仅 `daily_quota_exhausted` 预置映射并标 draft（转正前生产不产出）。
- `LEDGER_ERROR_BUCKETS` 与 `classifyLedgerErrorClass(raw): 'rate_limited' | 'forbidden' | 'unclassified'`：
  - `rate_limited`（对应现有输出列 `status_429_count`）：`upstream_status_429`、`caller_rpm_limit_exceeded`、`caller_concurrency_limit_exceeded`、`daily_quota_exhausted`(draft 预置)。
  - `forbidden`（对应 `status_403_count`）：`upstream_status_403`、`model_not_allowed`、`source_ip_not_allowed`、`channel_frozen`（agy-shell 实际码，替换原草案误写的不存在的 `channel_frozen_by_tos`）。
  - 其余（含未登记字符串）→ `unclassified`，不进 429/403 计数；null（成功/取消无错误）不计数。
- 聚合改造：`shared/ledger-client/src/aggregate.ts` 的 `recomputeAggregates` 与 `services/seat-ledger/src/routes/aggregate.ts` 的 models 路由不再写死 `error_class = '429'/'403'`，改为 `error_class = ANY($<n>)`，参数数组由 contracts 导出的桶成员列表生成；两处 MUST 共用同一导出，禁止各自维护字面量。输出列名 `status_429_count`/`status_403_count` 保持不变（控制台与 `IdentityUsageRow` 已消费）。
- 黄金向量：覆盖「词表→分类桶」映射而非「词表接受/拒绝」——policy 类向量断言 `upstream_status_429→rate_limited`、`upstream_status_403→forbidden`、`model_not_allowed→forbidden`、`caller_rpm_limit_exceeded→rate_limited`、`channel_frozen→forbidden`、`round_timeout→unclassified`、未知字符串→unclassified；error_class 在 schema 层保持自由字符串，不新增接受/拒绝边界向量。
- 历史数据：聚合改桶后，旧的 `'429'`/`'403'` 字面行（若九江库存在手工/测试写入）不会被新列表匹配；本期不写数据回填迁移（生产管道此前不存在，无真实历史数据；集成库数据可重建）。若 apply 时发现真实旧行，在验证报告登记并补一次性 UPDATE。

### D9 额度核对身份级收敛（#40）

`runQuotaDiff` 的平台侧改为身份级聚合：

- 方案：保留 `PLATFORM_AGGREGATE_SQL` 的按模型明细用于报告 `note`/下钻，但主比较查询改为子查询/CTE 先 `GROUP BY identity_id` 收敛：daily 取 `sum(query_count)`、weekly 取 `sum(total_tokens)`，时间窗与通道条件不变；外层再与 `DISTINCT ON (identity_id)` 官方快照逐身份比较。
- 报告粒度变为每 `(identity_id, ledger_kind, window_start, metric)` 一行，`model` 列为 NULL 或写 `'*'`（与 `REPORT_PROJECTION` 可空 model 兼容）；多模型明细写入 `note`（如 `models=a:q1,b:q2`），不新增表。
- `exceedsThreshold` 纯函数与阈值配置不变；缺官方快照仍跳过不产行（防误报红线不变）。
- 测试：构造同身份两模型、官方为身份总量的夹具，断言只产一行且阈值判定基于收敛值；该纯聚合尽量导出为可 inject 测试的函数。

### D10 identities 分页与查询时间上限（#41、#43）

- `/aggregate/identities` 复用 `parsePagination`，`queryIdentityUsage` 增加 `limit`/`offset` 与配套 count：对 daily/weekly `UNION ALL` 的结果包一层 `SELECT count(*) OVER()` 或独立 count 查询（实现择一，单测固定响应壳），响应统一 `{ items, total, page, page_size }`。注意现有 `kinds` 空数组返回空集的语义保留。
- 新增 `LedgerConfig.queryMaxRangeDays`（`LEDGER_QUERY_MAX_RANGE_DAYS` 缺省 31）与 `resolveTimeRange(query, {defaultDays, maxDays})` 纯函数（放 `routes/attempts.ts` 或新 `routes/time-range.ts`）：
  - `from`/`to` 显式给全：校验 `to - from ≤ maxDays`，超界 400 `invalid_parameter`。
  - 只给一端：按 maxDays 收敛另一端（给 to 则 from=to-maxDays；给 from 则 to=from+maxDays）。
  - 都不给：默认近 `defaultDays`（attempts/models 用 7 天，identities 维持现有近 7 天，reconciliation run 窗口由 body 给定但跨度同样受 maxDays 约束）。
  - `/aggregate/identities` 现有「显式 until 时不加默认 since」的逻辑被该统一函数取代，行为变化（历史回看也被 31 天上限截断）在 tasks 3.3 与 spec 场景明确。
- attempts 列表、models、identities、reconciliation GET 与 run 全部接同一上限，避免留下无界查询入口。

### D11 迁移、received_at 索引与保留期作业（#42、#44）

- 新迁移文件：`migrations/<YYYYMMDDHHMMSS>_ledger_hardening_indexes.js`，时间戳 MUST 晚于 `20261222120000`（apply 当日取时间，tasks 不硬编码）。内容至少：
  - `CREATE INDEX IF NOT EXISTS attempts_received_at_idx ON seat_ledger.attempts (received_at DESC);`（attempts 列表 `ORDER BY received_at DESC, attempt_id ASC` 可考虑复合 `(received_at DESC, attempt_id ASC)`，实现时以 EXPLAIN 验证；本地无大数据量时以定义正确为准，真机 EXPLAIN 标 DEFERRED。）
  - 顺带评估把遗留 `attempts_started_idx` 扩展为 `(status, received_at)` 部分索引；若改动则在同一迁移 `DROP ... CREATE`，不扩其他 scope。
- 保留期：新增 `src/retention.ts`（或 `src/reconciliation/retention.ts`）`RetentionScanner`，模式对齐 `HungScanner`（setInterval、unref、stop 幂等、onError 日志与指标）：
  - `LEDGER_RETENTION_DAYS`（attempts 流水，缺省 180；`0` 关闭流水清理）。
  - `LEDGER_AGGREGATE_RETENTION_DAYS`（daily/weekly 聚合表、usage_snapshots、reconciliation_reports，缺省 400；`0` 关闭该类清理）。
  - 删除按 `ctid`/主键分批（每批 1000–5000 行，批间 small sleep 或同事务限量），谓词用现有时间归属表达式，避免长事务与锁升级。
  - 每次运行写 `jupiter_ledger_retention_deleted_total{table=...}` 指标（名登 contracts）与脱敏日志（只含表名/批数/行数）。
  - 启动顺序在 `server.ts` 排在迁移与 HungScanner 之后；关停顺序纳入 `stop()`。
- 迁移与保留都不删 `reconciliation_reports` 中未过期的人工报告；报告保留期与聚合表一致。

### D12 结构化日志、adapter 403 与入站超时（#45、#46）

seat-ledger 日志：

- `Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info', redact: {...} } })`，并设置 `requestIdHeader: 'x-request-id'`、`genReqId` 复用 contracts 关联 ID 生成（若 `@jupiter/admission` 的 correlationHook 可在 seat-ledger 复用则挂同一钩子，使 `X-Request-Id`/`X-Oneapi-Request-Id` 行为与其他服务一致；否则用 Fastify 原生 request id 并在响应头回写）。
- redact 路径至少：`req.headers.authorization`、`req.headers.cookie`、`req.body`（台账 ingest body 含事件，整体不进访问日志）、`req.query`（可能含过滤值；现有边界是查询串不进日志）、`err.cause` 中可能的连接串。自定义 `serializers.err` 只输出 `type`/`message`/`code`/`stack` 首行并过 `redactText` 类脱敏。
- `setErrorHandler` 对非 AppError 的 500 调 `request.log.error({ err: error instanceof Error ? {name,message,code} : error }, 'unhandled error')`，日志行含 `request_id`（Fastify 自动注入 reqId）；响应体维持现有 `{error:{message,code,request_id}}` 不回显细节。

adapter 403：

- 在 `errors.ts` 增加受控构造（如 `forbiddenModel(modelEcho)`），错误码固定 `model_not_allowed`、`httpStatus=403`、`retryable=false`；`responseStatusFor`/`toErrorBody` 对该 kind 输出契约码而非统一 `internal_error`（现有「AdapterError 对外码恒 internal_error」的注释按此例外更新；其余 AdapterError 不变）。
- `parseChatRequest` 的 modelMap 未命中改抛该错误；消息保留 `model_not_allowed: <截断回显>` 或仅固定文案（模型名是请求字段不是密钥，但沿用 `modelEcho` 长度限制）。
- 一致性测试断言 HTTP 403 且 body `error.code === 'model_not_allowed'`，并与 seat-router 准入拒绝响应同码同状态（契约错误码目录已有条目，无需改 contracts 错误码目录）。

adapter 超时：

- `Fastify({ connectionTimeout, requestTimeout, headersTimeout, keepAliveTimeout })`，新增 `ADAPTER_HTTP_CONNECTION_TIMEOUT_MS`（缺省 10000）、`ADAPTER_HTTP_REQUEST_TIMEOUT_MS`（缺省 120000，MUST ≥ `GE_UPSTREAM_TIMEOUT_MS` 缺省上游值 + 缓冲）配置。
- Node/Fastify 语义：`requestTimeout` 限制的是**接收完整请求**的时间，不限制 SSE 响应持续时长；测试用配置断言 + inject 慢请求验证，另加一条流式响应在超时阈值后仍可分块产出的单测（fake timer 或直接断言 server 配置与 Node 文档语义注释，避免真机等待）。上游 `fetch` 超时继续由 `GE_UPSTREAM_TIMEOUT_MS`/AbortSignal 负责，本项不替代。

### D13 测试策略与「空跑报绿」修复（#47）

- `services/seat-ledger/test/unit/` 新建：
  - `pagination.test.ts`：默认值、上限、非法值、page=0。
  - `auth.test.ts`：正确 admin/ops/writer 摘要比对、错误令牌 401、ops 越 ingest 403、caller key 403、时序比较不抛。
  - `time-range.test.ts`：缺省窗口、单端补齐、超跨度 400、边界等于 maxDays。
  - `error-classification.test.ts`：contracts 分类器与聚合参数数组派生（若分类器测试放 contracts 包，这里测 SQL 参数装配）。
  - `quota-diff.test.ts`：身份级收敛纯函数/夹具 SQL 结果映射（fake runner 返回多行）。
  - `ingest.test.ts`：Fastify inject + fake pool 覆盖批量成功、部分拒绝、信封 400、鉴权 401/403、幂等键 SQL 片段包含 ON CONFLICT。
  - `retention.test.ts`：分批删除循环与 0 关闭（fake runner 计数）。
- `vitest.config.ts` 移除 `passWithNoTests: true`（Vitest 5 下无测试文件默认非零退出）；`test:integration` 配置保留但同样在 tasks 4.7 确认行为。
- `scripts/verify-all.sh` 更新第 15–16、71 行注释；可选加显式断言（`npm test` 输出必须包含 test/unit 用例数），最简方案是移除「绿灯属预期」注释并依赖非零退出。
- 真实 PG 集成（ingest 落库、迁移 up/down、聚合数值、retention DELETE、并发幂等）复用 `test/integration/support.ts`，在本地 `docker compose up -d` 可跑，但按用户指令在 tasks 中标 DEFERRED 九江统一验收；本地 apply 闸门只要求单测、typecheck、contracts 漂移与黄金向量。

### D14 部署、网络策略与配置清单

- `deploy/k8s/seat-ledger.yaml`：Secret `seat-ledger-secret` 增加 `LEDGER_WRITER_TOKENS` 占位；ConfigMap 增加 `LEDGER_INGEST_MAX_BATCH`、`LEDGER_QUERY_MAX_RANGE_DAYS`、`LEDGER_RETENTION_DAYS`、`LEDGER_AGGREGATE_RETENTION_DAYS`、`LOG_LEVEL`（可选）；Deployment env 全部接线。
- `deploy/k8s/assistant-adapter.yaml`：ConfigMap 增加 `LEDGER_URL: "http://seat-ledger:3100"`、`LEDGER_ENABLED: "true"`（或 `LEDGER_MODE=http|log`，实现二选一后同步 README）；Secret 增加 `LEDGER_WRITER_TOKEN`；env 接线。
- `deploy/k8s/seat-agent.yaml`：Secret 增加同一个 `LEDGER_WRITER_TOKEN` 键（值与 seat-ledger 的 `LEDGER_WRITER_TOKENS` 中某项相同；README 说明用 `openssl rand -hex 24` 生成一处、两处填同值）；seat-agent 容器 env 增加 `LEDGER_URL`/`LEDGER_WRITER_TOKEN`/`LEDGER_ENABLED`，经 `instance.ts` 现有 `...process.env` 透传至 agy-shell 子进程；如未来 seat-agent 自身发事件，同一配置直接可用。
- `network-policies.yaml`：在 `allow-web-console-to-seat-ledger` 之外新增 `allow-producers-to-seat-ledger`（一条策略多个 from 条目：同 namespace 的 `assistant-adapter` 与 `seat-agent` Pod 标签，端口 3100），或拆两条；推荐一条多来源，注释说明 agy-shell 与 seat-agent 同 Pod 共享标签。更新文件头「放行关系一览」。**不新增/修改 egress 规则**；harden-egress-network 立项后，producer→seat-ledger:3100 与 seat-ledger→PG 5432 的 egress 成套规则归该 change。
- `deploy/k8s/README.md` 占位符清单增加三个占位符与「生产端令牌同值」说明、回滚方式（把 `LEDGER_ENABLED` 置 log 即降级为纯日志，无需回滚镜像）。

## Risks / Trade-offs

1. **契约演进影响冻结工件**：ingest 信封、缺失用量标记、错误词表都改 `shared/contracts`。缓解：tasks 组 1 把 Zod 正本、生成工件、黄金向量、漂移测试作为一个原子提交；严格遵守「改正本必须重新生成 + 双消费」；不向现有事件对象塞字段，新增面集中在信封与 usage 联合。
2. **writer 传输重写可能破坏 seat-ledger 服务端现有 LedgerClient 引用**：`server.ts` 用它做 hung 计数与 close。缓解：保留 PG 写入/聚合模块为服务端可用的 repository 导出（如 `persistBatch`/`PgEventRepository`），HTTP 客户端命名为 `LedgerEventWriter`（或 `HttpLedgerWriter`）；seat-ledger 进程内不再启动 HTTP writer，只保留 scanner 与 ingest 路由；tasks 2.1 明确拆分导出面并保持 `npm run typecheck` 全绿。
3. **时间上限/保留期误配导致 400 或误删**：缺省值保守（31 天查询、180/400 天保留），保留删除分批且 `0` 可关闭；上线前在九江用真实数据分布核对窗口；首次启用保留作业前先以 dry-run 日志输出将删行数（如实现成本低则加 `LEDGER_RETENTION_DRY_RUN`，列为可选任务）。
4. **SSE 被入站超时误杀**：Node `requestTimeout` 语义是收请求而非响应时长，但框架版本行为需测试锁定；tasks 4.5 包含长流不被误杀的 inject/单测断言。
5. **部分失败语义被客户端误当全成功**：响应必须显式 `accepted`/`rejected` 计数，writer 对 rejected 计死信指标；验收时用注入坏记录验证指标与日志。
6. **合并冲突面广**：proposal「合并顺序建议」给出两阶段方案；若用户批准不同顺序，tasks 组 5 的九江验收前 MUST 完成各活跃 change 的 rebase 与全量 `verify-all.sh`。
7. **九江真机依赖**：真实 PG、网络策略 CNI 执行、跨 Pod DNS 与令牌同值都只能在集群验证；本 change 归档不声称端到端已验证，tasks 组 5 保留 unchecked 并在验证报告如实记录 DEFERRED 项。

## Migration Plan

1. 合并阶段一（契约 + seat-ledger + ledger-client）后，先在九江单独滚动 seat-ledger：应用新迁移（仅加索引，不锁表风险低；`CREATE INDEX` 非 CONCURRENTLY 在小表可接受，大表真机评估改为并发迁移），配置 `LEDGER_WRITER_TOKENS` 与保留期，验证 `/health/ready`、迁移记录与既有查询不回归。
2. 阶段二合并并构建三服务镜像；先部署 assistant-adapter（通道一），以 `LEDGER_ENABLED=log` 启动确认无启动错误，再切 http 观察 `jupiter_ledger_write_success_total` 与 accepted/rejected。
3. 部署 seat-agent（携带新 env，agy-shell 子进程透传），通道二在九江冒烟窗口烧少量额度验证五类记录（需用户批准）。
4. 应用 network-policies 新增段，按 README 核对 CNI 执行与连通性；若拒绝连接，临时回退策略段不影响其他流量。
5. 回滚：生产端设 `LEDGER_ENABLED=log` 即停止 HTTP 上报并保留日志 sink；seat-ledger 回滚镜像不回滚索引（索引向后兼容）；保留期作业可设 `LEDGER_RETENTION_DAYS=0` 停止删除。

## 合并顺序

详见 proposal「合并顺序建议」。执行摘要：

1. 本 change 阶段一（shared/contracts、shared/ledger-client 服务端面、services/seat-ledger 全部）优先合入。
2. `harden-agy-runtime`、`add-ge-credential-refresh`、`add-adapter-tool-simulation`、`add-seat-dispatch`、`harden-egress-network` 按各自节奏合入；本 change 阶段二（三个 producer 接线与 deploy 清单）rebase 后最后合入，或与各 change 协商把接线拆入对应 change（若拆走，本 change tasks 2.4/2.5/5.x 相应勾选移交并在验证报告登记）。
3. 任何顺序下，`openspec validate complete-ledger-pipeline --strict` 与 `scripts/verify-all.sh` 必须在合并前通过；九江真机项保持 DEFERRED 直到用户批准现场窗口。

## Open Questions

1. 端点最终名：`/ledger/v1/attempts/events`（推荐）还是 `/ledger/v1/ingest`；apply 首轮评审定，契约 OpenAPI 与代码同提交。
2. 通道二「用量缺失」reason 枚举与 usage 联合的最终 Zod 形态（联合对象 vs `usage: null` + 顶层 `usage_status`）；tasks 1.2 出两方案的黄金向量后由用户/评审拍板，本 design 推荐联合对象。
3. 是否需要信封级 `Idempotency-Key`/`event_id` 与服务端去重表；当前自然键足够，待九江重试形态验证后决定。
4. 保留期缺省天数（180/400）是否满足九江磁盘与排查窗口；现场数据量明确后可在 ConfigMap 调整，不改代码。
5. seat-ledger 是否复用 `@jupiter/admission` 的 correlationHook 以统一双响应头；若引入新的 workspace 依赖需在 tasks 4.4 与 verify 脚本顺序中确认（admission 已在 shared 构建序列）。
