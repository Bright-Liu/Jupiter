# 验证报告：组 1（tasks 1.1–1.3）

日期：2026-12-24。验证时点 HEAD：`3c84839eaa76fdc844914f2e6fa211ef679ca897`。BASE：`010e620`。

## 1. 范围声明

本报告只覆盖组 1：tasks.md 1.1（身份表 + 策略配置表 + 迁移）、1.2（Redis 七态状态存储）、1.3（PG 持久标记与恢复/对账）。

组 2–6 未实施，未实施条目在第 4 节逐项登记。本报告不构成整个 change 的验收。

## 2. 实测命令与结果

所有测试命令在 `services/seat-router` 下执行，env 显式指向隔离实例（docker compose 项目 jupiter-scheduling）：PG `postgres://postgres:postgres@localhost:5434/seat_router`、Redis `redis://localhost:6380/0`。

### Step 1 全套件回归

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `DATABASE_URL=... REDIS_URL=... npm test` | 0 | Test Files 9 passed (9)，Tests 176 passed (176)，340ms |
| `DATABASE_URL=... REDIS_URL=... npm run test:integration` | 0 | Test Files 15 passed (15)，Tests 227 passed (227)，13.15s |
| `npm run typecheck` | 0 | tsc --noEmit 无输出，干净 |

unit 176/176 与 integration 227/227 均与上一参考值一致。integration 含既有 admission/admin/migrations/health/metrics 全套，15 个文件无翻红。既有噪音：Fastify FSTDEP023 弃用告警（T1② 已登记，非本组范围）。

### Step 2 根 workspace 校验

命令：`npm run typecheck --workspaces --if-present`（worktree 根）。退出码 0。

通过的 workspace：`@jupiter/contracts`、`@jupiter/ledger-client`、`@jupiter/console`。根 package.json 的 workspaces 为 `shared/*` 与 `web/*`，seat-router 不在其中，其 typecheck 由 Step 1 覆盖。

### Step 3 OpenSpec 严格校验

命令：`npx openspec validate add-seat-pool-scheduling --strict`。退出码 0，输出 `Change 'add-seat-pool-scheduling' is valid`。

Step 4 勾选 tasks.md 后复跑一次，仍为 valid。

### Step 4 tasks.md 勾选

仅改动 1.1、1.2、1.3 三行：`- [ ]` → `- [x]`，并在第 1 节末加一行完成注记指向本报告。其他组条目未动。

### Step 5 禁改清单自查

命令：`git diff --stat 010e620..HEAD`。验证时点输出（11 个文件，2665 insertions, 2 deletions）：

```
 .../2026-12-23-add-seat-pool-scheduling-group1.md  | 376 ++++++++++++++++
 services/seat-router/compose.scheduling.yaml       |  28 ++
 .../20261223000001_scheduling_identity_storage.js  | 100 +++++
 .../src/scheduling/identity-repository.ts          | 188 ++++++++
 .../src/scheduling/identity-state-store.ts         | 489 +++++++++++++++++
 .../src/scheduling/policy-repository.ts            |  68 +++
 .../seat-router/src/scheduling/state-reconciler.ts | 194 ++++++++
 .../scheduling-identity-repository.test.ts         | 387 ++++++++++++++++
 .../test/integration/scheduling-reconciler.test.ts | 376 ++++++++++++++++
 .../integration/scheduling-state-store.test.ts     | 447 +++++++++++++++++++
 services/seat-router/test/integration/support.ts   |  14 +-
```

逐项核对结论：

| 文件 | 判定 |
| :--- | :--- |
| docs/superpowers/plans/2026-12-23-add-seat-pool-scheduling-group1.md | 允许（计划文档） |
| services/seat-router/compose.scheduling.yaml | 允许（Task 1） |
| services/seat-router/migrations/20261223000001_scheduling_identity_storage.js | 允许（Task 2） |
| services/seat-router/src/scheduling/identity-repository.ts | 允许（Task 3） |
| services/seat-router/src/scheduling/policy-repository.ts | 允许（Task 3） |
| services/seat-router/src/scheduling/identity-state-store.ts | 允许（Task 5） |
| services/seat-router/src/scheduling/state-reconciler.ts | 允许（Task 6） |
| services/seat-router/test/integration/scheduling-identity-repository.test.ts | 允许（Task 3） |
| services/seat-router/test/integration/scheduling-state-store.test.ts | 允许（Task 5） |
| services/seat-router/test/integration/scheduling-reconciler.test.ts | 允许（Task 6） |
| services/seat-router/test/integration/support.ts | 允许（详见下方说明） |

support.ts 的 2 处删除位于既有 `truncateBusinessTables`：TRUNCATE 语句扩入 `pool_identities`、`scheduling_policy` 两表，及其文档注释同步扩展；新增 `truncateSchedulingTables` 导出为纯追加。该改法在 Task 2/6 评审通过，非本次验证引入。

收尾提交将只追加两个文件：本报告与 tasks.md 勾选，均在允许清单内。

零触碰核对：`git diff --name-only 010e620..HEAD | grep -E '^(package.json|package-lock.json|shared/|web/|pocs/)'` 与 `grep 'src/admission/'` 均无输出。根 package.json、根 package-lock.json、shared/contracts、web/、services/seat-router/src/admission/ 既有文件、其他 openspec change 目录、pocs/ 确认零触碰。

### Step 6 本报告

即本文件。

## 3. 组 1 实现摘要

| 交付物 | 职责 |
| :--- | :--- |
| migrations/20261223000001_scheduling_identity_storage.js | 在 `seat_control` schema 建 `pool_identities`（身份登记，凭据只存 `credential_ref` 引用列，绝不明文）与 `scheduling_policy`（策略配置 JSON + 乐观锁 version） |
| src/scheduling/identity-repository.ts | `pool_identities` 的 CRUD，identity_id 全库唯一，通道/模型/并发约束在库层 CHECK 与读取收窄两侧落地 |
| src/scheduling/policy-repository.ts | `scheduling_policy` 单行策略的读写，带 version 乐观锁与 updated_by 审计字段 |
| src/scheduling/identity-state-store.ts | Redis 七态状态存储：当前状态、所在 Pod、并发租约（HASH + PEXPIRE，field 为服务端 UUID）、429 计数、粘滞绑定，全部键经 contracts 构造函数产出 |
| src/scheduling/state-reconciler.ts | 服务启动恢复/对账：PG 持久标记（enabled/tos_frozen/cooldown_until/quota_exhausted）为权威重建 Redis 七态，并回收身份删除后的幽灵占用键 |
| test/integration/scheduling-identity-repository.test.ts | 身份 CRUD、唯一 identity_id、CHECK 约束、列集合封闭（凭据不明文的库层证明） |
| test/integration/scheduling-state-store.test.ts | 键编解码往返、TTL、租约时序（过期租约 release no-op、不释放新占用）、多副本共享 |
| test/integration/scheduling-reconciler.test.ts | 重启恢复三优先级、幽灵键回收、过期租约断言（Task 6 评审修订） |

## 4. 组 2–6 未实施登记

以下条目照抄 tasks.md 原文，截至本报告全部未实施。

### 组 2 粘滞与派发（core）

- 2.1 实现会话键解析、粘滞查询与重绑定，预期同会话跨副本命中、不同 caller 隔离、身份用完后允许重建且记录重绑定原因。
- 2.2 实现候选过滤与 Redis 原子身份并发占用，预期两副本争抢最后一个名额时只有一个成功，模型不匹配、冷却、冻结与不健康 Pod 均被排除。
- 2.3 定义并实现 seat-agent 客户端端口与 fake agent，完成「准入 → 选身份 → 占用 → 派发 → 释放」链路，预期正常完成、取消、超时、上游错误与重复释放均正确。
- 2.4 实现无可用身份错误、Retry-After 与排队/等待上限的基础行为，预期拒绝发生在调用 agent 之前，draft 错误码转正后才可在生产响应使用。

### 组 3 错误分类与熔断（core）

- 3.1 实现可配置的配额类/限速类 429 分类与计数，预期配额类一次判用完、限速类 10 分钟两次才冷却，未知类别只记录不误判。
- 3.2 实现 403 四分类、认证两次确认、人机验证 24 小时多身份熔断与条款类通道冻结，预期每类场景与恢复审批测试通过，Google 5xx 不触发换号。
- 3.3 实现熔断/恢复审计与指标，预期条款冻结、通道熔断、人工恢复均含 actor、correlation_id、前后状态且无敏感信息。

### 组 4 管理 API 与控制台只读接线（core）

- 4.1 实现身份查询、创建、修改、启停、冻结/解冻与策略查询 API，预期 admin 可写、ops 只读、非法参数 400、重复身份 409、审计写入完整。
- 4.2 实现调度状态、事件与派单理由查询，预期控制台坐席池六子视图、告警与熔断页可使用 live 数据，分页与空态符合 console 契约。

### 组 5 额度策略（policy，BLOCKED-ON-E3/E8）

- 5.1 BLOCKED-ON-E3：实现官方 usage 端口、`agy -p /usage` 输出解析与 reset_time 归一，预期夹具覆盖各 bucket、缺失字段与超时；GE 实机可用性由 E3 验证。
- 5.2 BLOCKED-ON-E3：实现三叠加判据与自算预算预警，预期官方低余量、预算预警只停新会话、配额 429 一次判完三类测试通过。
- 5.3 BLOCKED-ON-E3：实现冷却截止（官方 reset_time 优先、退出 +7 天兜底）与到期 `agy -p` 预热恢复，预期预热失败不回储备。
- 5.4 BLOCKED-ON-E3：实现轮换与常驻打分策略及配置切换，预期候选过滤、在岗优先/余量优先、重置前优先等规则由测试固定；推广默认策略等 E3 结论。
- 5.5 BLOCKED-ON-E8：实现通道一日池可用/当日耗尽状态、可配置 daily_cap 与窗口重置，预期达 cap 只停新会话、在途不迁移、重置后自动恢复；重置时刻、时区与整池/身份口径等 E8 结论。
- 5.6 BLOCKED-ON-E3/E8：实现近 7 天日池次数与周池用量归一化、共享储备百分位排序和均衡出票，预期只影响新身份顺序、不覆盖粘滞，并使用 ledger 聚合夹具验证。

### 组 6 集成与验收

- 6.1 接入 seat-ledger 真实聚合与 add-agy-runtime 测试实例，预期两个 seat-router 副本的粘滞、占用、熔断与 key 吊销行为一致；若依赖未就绪，记录阻塞并用 fake 完成 core 验证。
- 6.2 补齐身份状态、均衡、冷却、重绑定、熔断与排队指标及告警数据，预期可按 caller、身份、通道区分，指标名符合 contracts。
- 6.3 运行单元、真实 Redis/PostgreSQL 集成、双副本测试、typecheck 与 `openspec validate add-seat-pool-scheduling --strict`，预期 core 全部通过；policy 未解除阻塞的场景在验证报告逐项标记，不得标为已验收。
- 6.4 更新 README 的策略配置、熔断恢复、冷却与 E3/E8 前置说明，预期运维可按步骤查看状态、人工解冻和回滚策略。

## 5. 遗留项登记

### 5a. deferred minors（评审裁定接受、未修的 polish 项）

- T1①：compose PG 无持久卷（有意临时开发，down 即弃数据可接受）
- T1②：既有 FSTDEP023/npm allowScripts 噪音（非本组范围）
- T2②：public-schema 检查可改 WHERE IN 直查 0 行（polish）
- T2③：insertIdentity 的 adminClient 参数冗余（polish）
- T3①：测试 `{} as Record<string, never>` 冗余 cast
- T3②：identity-repository.ts 内联 tuple 类型未导出别名
- T3③：defaults 测试注释断言库层默认但实际钉代码内默认（已人工核对一致）
- T4①：task-4-report 行数笔误（无代码影响）
- T4②：T4 RED 为模块解析失败形态（全新单元固有）
- T5①：getRate429 坏数字字段未 warn
- T5②：windowMsSafe 死分支
- T5③：测试 describe 标题仍写 SETEX
- T5④：WATCH-EXEC 无 try/finally unwatch
- T6①：forceWriteState 先读后盲写、并发代次递增会被陈旧读覆盖（头注释已声明权威接管可接受，运行时 CAS 自愈）

### 5b. 后续组承接项

- stateTtl 策略、通道熔断存储：归组 3。
- 真实多副本双进程测试：归 6.1。
- 调度接线 app/server：明确不在本组做，归组 4+。
- draft 错误码 `daily_quota_exhausted`/`identity_unavailable`/`channel_frozen_by_tos` 仍未对外，待 2.4 draft 转正流程。

## 6. 评审修复史

- Task 5 第一轮：identity-state-store 加实例级互斥锁。
- Task 5 第二轮：acquire 改为事务内持锁。
- Task 6 一轮：过期租约测试断言改 toContain（容忍键级 TTL 残留字段的竞态）。

---

# 验证报告：组 2-4（tasks 2.1–4.2）

日期：2026-12-24。验证时点 HEAD：`19c6ce8`。BASE：`59bb29e`（master，组 1 已合并）。

## 1. 范围声明

本部分覆盖组 2-4：tasks.md 2.1–2.4（粘滞与派发）、3.1–3.3（错误分类与熔断）、4.1–4.2（管理 API 与查询）。

组 5 全部条目 BLOCKED-ON-E3/E8，本轮禁做。6.1 的依赖（seat-ledger 真实聚合、add-agy-runtime 测试实例）未就绪，按 tasks.md 6.1 原文用 fake 完成 core 验证（双副本一致性测试），真实聚合接入未做。6.2–6.4 未实施。

**本地资源裁定（2026-12-24 用户指令）**：本地不启动 docker 容器，不跑集成测试与 migrate。本地验证面为 unit + typecheck + openspec validate。集成测试代码照常交付并标 DEFERRED，真实 Redis/PG 集成与双副本真机验证统一后移九江真机部署阶段。本报告不构成整个 change 的验收。

## 2. 实测命令与结果

全部在 worktree `services/seat-router`（除注明处）执行。验证时点分支 HEAD `19c6ce8`，工作树干净。

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `npm test`（unit） | 0 | Test Files 13 passed (13)，Tests 226 passed (226) |
| `npm run typecheck` | 0 | tsc --noEmit 无输出，干净 |
| `npm run typecheck --workspaces --if-present`（worktree 根） | 0 | `@jupiter/contracts`、`@jupiter/ledger-client`、`@jupiter/console` 通过 |
| `npx openspec validate add-seat-pool-scheduling --strict` | 0 | `Change 'add-seat-pool-scheduling' is valid` |

勾选 tasks.md 2.1–4.2 后复跑 openspec validate --strict，仍为 valid。

未执行（DEFERRED 至九江）：`npm run test:integration`、`npm run migrate`、`docker compose up`。本组集成测试代码已交付共 10 个新文件与 2 个既有文件扩展（见第 3 节），九江首跑清单见第 5 节。组 1 报告中的容器实跑数据为裁定前历史，九江需全部重跑。

## 3. 组 2-4 交付物

`git diff --stat 59bb29e..19c6ce8`：36 文件（含计划文档与台账），交付物 35 个，全部位于 `services/seat-router/`。

| 交付物 | 职责 |
| :--- | :--- |
| migrations/20261224000001_scheduling_core_runtime.js | 四张新表：`scheduling_events`（调度审计事件）、`scheduling_breakers`（整池/通道熔断）、`scheduling_identity_faults`（身份级故障确认计数）、`scheduling_model_blocks`（模型封锁截止） |
| src/scheduling/session-resolver.ts | 会话键解析：caller+sessionId/提示指纹 → 服务端 `computeSessionDigest` 摘要，原文不进键 |
| src/scheduling/sticky-manager.ts | 粘滞绑定查询/写入/清除（跨副本共享），重绑定记 `sticky_rebind` 事件 |
| src/scheduling/identity-state-store.ts（追加） | `acquireInflightSlot`：WATCH/MULTI 条件式原子并发占用，封死 TOCTOU |
| src/scheduling/candidate-selector.ts | 候选过滤：冷却/冻结/停用/配额/并发/模型封锁/熔断/Pod 不健康，排除理由一一随结果返回 |
| src/scheduling/seat-agent.ts | `SeatAgentClient` 端口与 `FakeSeatAgent`（脚本/挂起模式），供派发服务与双副本测试注入 |
| src/scheduling/dispatch-service.ts | 派发流水线「粘滞命中 → 候选过滤 → 原子占用 → 派发 → 释放」，回合生命周期与重绑定白名单 |
| src/scheduling/scheduling-errors.ts | `SchedulingUnavailableError`（含 retryAfterSeconds）等调度错误类型 |
| src/scheduling/upstream-error-classifier.ts | 可配置 429/403 分类器（默认规则集内置） |
| src/scheduling/fault-handler.ts | 429 处置（配额一次判完/限速 10 分钟窗 2 次冷却/未知只记录）、403 四分类处置（tos 通道冻结/auth 双重确认停用/model 24h 封锁/hv 整池熔断）、Google 5xx 不换号 |
| src/scheduling/breaker-store.ts | 整池/通道熔断标志的 PG 读写与 freeze/restore 审计事件 |
| src/scheduling/model-block-store.ts | 身份级模型封锁的 PG 读写 |
| src/scheduling/scheduling-metrics.ts | `jupiter_identity_state_count` gauge（七态全量覆盖）与 `jupiter_identity_rejections_total` counter，名字过注册表 schema |
| src/scheduling/identity-service.ts | 身份 CRUD/启停/冻结解冻/策略查询/熔断人工恢复，服务层校验对齐库层约束，写路径全事务化（审计同事务） |
| src/admin/scheduling-routes.ts + scheduling-schemas.ts | REST：`/admin/v1/identities` CRUD、`/admin/v1/scheduling/policy`、`/admin/v1/scheduling/breakers/:scope/restore`、`/admin/v1/scheduling/state`、`/admin/v1/scheduling/events`；admin 可写 ops 只读 |
| src/scheduling/scheduling-query-service.ts | 调度状态十字段 DTO 白名单查询（Redis 过滤+分页）与事件查询（空态返回 `{events:[],total:0}`），last_error_class 用 DISTINCT ON 单查询 |
| src/server.ts | 装配上述服务与路由（+10 行） |
| test/unit/ 新增 4 文件 | session-resolver、fake-seat-agent、upstream-error-classifier、scheduling-metrics 的单元测试 |
| test/integration/ 新增 10 文件 | 事件仓库、粘滞、候选过滤、派发服务、429/403 故障处置、指标、管理 API、查询 API、双副本一致性（fake） |
| test/integration/ 既有 2 文件扩展 | scheduling-state-store.test.ts（追加占用用例）、support.ts（truncateSchedulingTables 扩入四张新表） |

## 4. 已知限制与偏差登记

1. **D1 偏差（design 已记）**：认证宽限、人机验证、模型封锁、整池/通道熔断标志落 PG 新表而非 Redis 新键。原因：shared/contracts 冻结，不能新增键格式。
2. **draft 错误码不映射生产响应**：`identity_unavailable`/`channel_frozen_by_tos`/`daily_quota_exhausted` 未转正；`SchedulingUnavailableError` 非 AppError 不进 HTTP 映射。2.4 交付停在错误类型与行为层（拒绝发生在调用 agent 之前、Retry-After 字段、排队上限参数化）。
3. **I-1（最终评审登记）：rate_limited 状态无自动退出路径**。写入侧 fault-handler 置 `state=rate_limited`（SET 无 TTL）；候选选择器按状态名排除（与截止时刻无关）；释放路径的 RELEASE_BLOCKING_STATES 阻止回迁 warm_idle；reconciler 规则保留既有状态。净效果：10 分钟窗内吃满 2 次限速 429 的身份被永久 bench。当前处置器零生产调用方（见第 4 条），缺陷潜伏且方向 fail-closed（只损失容量不超额放行）。手动恢复：管理员 PATCH 身份或删 Redis 状态键。后续任务须立 follow-up：限速冷却到期解除机制（选择器判据改按截止时刻，或状态写带 TTL）。
4. **I-2（最终评审登记）：FaultHandler/classifyUpstreamError 零生产调用方**。3.1/3.2 交付为库态模块（唯一调用方是 metrics 测试注入），真实上游错误到达时的分类处置接线归后续 seat-agent 真实客户端接入任务。3.1/3.2 的测试验证的是模块行为，不是运行链路。
5. **6.1 fake 阻塞**：seat-ledger 真实聚合与 add-agy-runtime 测试实例未就绪。已按 tasks.md 6.1 原文用 fake 完成 core 验证：`scheduling-dual-replica.test.ts` 四场景（同会话跨副本粘滞命中/两副本争抢单名额恰一成功/通道熔断双侧拒绝/身份吊销即时生效），两副本各独占一条 Redis 连接。真实双进程与真机集成 DEFERRED 至九江。
6. **SchedulingInputError 位置**：留在 session-resolver.ts，当前无消费者（dispatch 不做会话解析）。后续 HTTP 接线时直接从 session-resolver 导入，不迁文件。
7. **连接前置约束**：IdentityStateStore 一实例独占一条 Redis 连接。server.ts 装配第二个 store 实例时必须另建连接，不得复用。
8. **state-reconciler 未在 server.ts 装配**（组 1 交接项，本轮维持未装配）：Redis 写失败的兜底恢复未接入启动流程，九江部署时决策装配方式。
9. **M3 悬账**：粘滞命中回合若 agent 返回新上游会话号，不回写绑定（需 StickyManager 静默更新口）。影响：绑定内 session 上游侧漂移，功能不受阻。后续立项。
10. **重绑定白名单**：仅持久故障（state_frozen/tos_frozen/disabled/quota_exhausted）允许会话重建；model_mismatch/concurrency_full 等瞬时排除按无可用身份拒绝且保留绑定（最终评审确认为既定裁定）。

## 5. 九江真机首跑清单

1. 拉起 PG/Redis（本地历史用 compose 5434/6380；集群内已有 New API/PG/Redis 等价物），执行 `npm run migrate`，确认四张新表建成且幂等。
2. `npm run test:integration` 全量：组 1 既有套件 + 本组 10 个新集成文件，预期全部通过。
3. 双副本一致性 `scheduling-dual-replica.test.ts` 四场景真跑；场景 2 的 `waitFor`（2s 上限）在慢机上的失败信号为 `condition not met within 2000ms`，属干净失败。
4. 复跑 `npm test`、`npm run typecheck`、`npx openspec validate add-seat-pool-scheduling --strict`。
5. 若九江环境与本地推演有行为差，按本报告第 4 节逐条核对是否为已登记限制。

## 6. deferred minors（最终评审 triage：必须本轮修=无）

| 项 | 判定 |
| :--- | :--- |
| T1① events count/分页双查询无快照一致 | 延期：事件只追加，改 `count(*) OVER ()` 属 polish |
| T1② truncate 测试支撑 `+` 拼串 | 延期：无运行时影响 |
| T1③ 事件 list 负 limit/offset | 延期：HTTP 面 zod 已封死，仓库直调方全内部 |
| T2① bind 读改写无原子性 | 延期：后果仅事件重复，无超额放行；修复撞「不新增 Lua」纪律 |
| T2② 测试 KEYS 断言 | 延期：测试专用，清理路径已用 SCAN |
| T3① 头注释 watch 枚举缺方法名 / T3② NaN fail-open / T3③ 孤儿 WATCH | 延期：文档性/仅错误装配可达/组 1 既有暴露面 |
| T4①②③ 传参风格/冗余 slice/串行 await | 延期：polish |
| T4④ 封锁到期→保留测试、T5①② agent 顺修 | 已闭环（最终评审核实在场） |
| T6/M2 悬空绑定无测试钉 | 延期：无物理删除 API，需手工 DB 手术才可达 |
| T6/M3 粘滞新会话号不回写 | 延期：见第 4 节第 9 条 |
| T8① 重复 freeze 追加 before=after 事件 | 延期：幂等终态正确，台账式重复 |
| T8② handleTos403 PG 查无身份仍递增指标 | 延期：防御分支，口径不一致属 minor |
| T8④ 事件 before/after 表述偏差 | 留档 |
| T9① / T8③ 报告例数笔误 | 本报告已按实测数落笔（unit 13 文件 226 例） |
| T9②③ 串行 await/测试助手拷贝 | 延期：polish |
| T10① 「独占连接」注释失实 | 延期+强制注记：见第 4 节第 7 条 |
| T10② server.ts 注释错位 | 延期：纯注释 |
| T10③④ listIdentities N+1/patch 预读 | 延期：读路径 polish |
| T11① 空字符串过滤参数 | 延期：约定「清空即省略」交接 console 任务 |
| T11② loadLastErrorClasses 直连 SQL | 延期：只读参数化白名单，repo 化属结构优化 |
| M-2 events 表无二级索引 | 延期：审计流量级可接受，量级上来补 `(identity_id, event_id)` |
| M-3 表名限定风格不一 | 留档：pool search_path 已钉死，行为正确 |

## 7. 评审修复史（组 2-4）

- Task 6 一轮（commit 40c9f12）：重绑定白名单化（REBIND_ELIGIBLE_REASONS）、释放态守卫、占用测试钉、事件先于绑定。
- Task 10 一轮（commit 52a05b4）：identityId 服务层校验对齐库层 CHECK、credentialRef 长度、updatePolicy/restoreBreaker 审计入事务。
- Task 12 一轮（commit 19c6ce8）：双副本并发用例改「等第一笔拒绝 → 断败方与租约在持 → 放行胜方 → allSettled 收尾」，afterAll 清理加 undefined 防护。

## 8. 组 5-6 未实施登记

以下照抄 tasks.md 原文，截至本报告未实施（5.x BLOCKED-ON-E3/E8；6.1 仅完成 fake core 验证）。

- 5.1 BLOCKED-ON-E3：实现官方 usage 端口、`agy -p /usage` 输出解析与 reset_time 归一，预期夹具覆盖各 bucket、缺失字段与超时；GE 实机可用性由 E3 验证。
- 5.2 BLOCKED-ON-E3：实现三叠加判据与自算预算预警，预期官方低余量、预算预警只停新会话、配额 429 一次判完三类测试通过。
- 5.3 BLOCKED-ON-E3：实现冷却截止（官方 reset_time 优先、退出 +7 天兜底）与到期 `agy -p` 预热恢复，预期预热失败不回储备。
- 5.4 BLOCKED-ON-E3：实现轮换与常驻打分策略及配置切换，预期候选过滤、在岗优先/余量优先、重置前优先等规则由测试固定；推广默认策略等 E3 结论。
- 5.5 BLOCKED-ON-E8：实现通道一日池可用/当日耗尽状态、可配置 daily_cap 与窗口重置，预期达 cap 只停新会话、在途不迁移、重置后自动恢复；重置时刻、时区与整池/身份口径等 E8 结论。
- 5.6 BLOCKED-ON-E3/E8：实现近 7 天日池次数与周池用量归一化、共享储备百分位排序和均衡出票，预期只影响新身份顺序、不覆盖粘滞，并使用 ledger 聚合夹具验证。
- 6.1（残余）接入 seat-ledger 真实聚合与 add-agy-runtime 测试实例：fake core 验证已完成，真实聚合接入未做。
- 6.2 补齐身份状态、均衡、冷却、重绑定、熔断与排队指标及告警数据，预期可按 caller、身份、通道区分，指标名符合 contracts。
- 6.3 运行单元、真实 Redis/PostgreSQL 集成、双副本测试、typecheck 与 `openspec validate add-seat-pool-scheduling --strict`，预期 core 全部通过；policy 未解除阻塞的场景在验证报告逐项标记，不得标为已验收。
- 6.4 更新 README 的策略配置、熔断恢复、冷却与 E3/E8 前置说明，预期运维可按步骤查看状态、人工解冻和回滚策略。

# 验证报告：组 6（tasks 6.1–6.4）

## 1. 范围声明

- 本报告覆盖 tasks 6.1–6.4 的本地可执行部分（2026-12-29，worktree `pool-sched-group6`）。
- 交付提交：b619181（contracts 三指标登记）、e4de6f0（指标接线与埋点）、0fb8fba（台账聚合读面适配器）、84f4cc9（README 调度运维章节）。
- 真机项（真实 Redis/PostgreSQL 集成、双副本一致性、add-agy-runtime 测试实例）按仓库「本地不起容器」政策 DEFERRED 九江，逐项见第 4 节，不冒充已验证。

## 2. 实测命令与结果

- `npm run typecheck`（seat-router）：通过。
- `npx vitest run`（seat-router 全量单测）：64 文件 / 958 用例全绿（基线 893+3 文件收集失败系 worktree 缺 ledger-client dist，补建后复现集为全绿；新增 4 个测试文件）。
- `npm test`（shared/contracts）：365 用例全绿（含新登记三指标的注册表参数化断言）。
- `openspec validate add-seat-pool-scheduling --strict`：valid。
- lint：改动文件（8 个存量 + 4 个新增）biome 零诊断；根 `scripts/lint-baseline.mjs` 在 master 与本 worktree 输出完全一致（超基线条目全部来自已合并的 web/console 页面，非本组引入，verify-all 不含该步故 master 未暴露——已如实记录，待 console 侧另行修复）。

## 3. 组 6 交付物

- 6.2 指标：`jupiter_identity_state_count`/`jupiter_identity_rejections_total` 由「注册未埋点」转为实埋（SchedulingMetrics 首次装配进派发栈；FaultHandler 补上此前缺失的拒绝指标注入）；新增冷却/重绑定/熔断三指标（contracts b619181）与五处埋点（判入 enter 两点、到期 exit 一点、重绑定、熔断 open/restore）。`jupiter_dispatch_wait_ms` 维持排队子系统职责（capacity-metrics 头注释口径），`jupiter_queue_depth` 由容量快照承载（桩源注记 dataQuality），两者均不在本组越权接线。
- 6.1 真实聚合：`LedgerUsageAggregator`（调 seat-ledger `GET /ledger/v1/aggregate/identities`，admin Bearer，错误统一折算 `SchedulingUsageUnavailableError`）+ fetch 注入式单测 5 例。fake core 双副本验证已在组 2-4 报告完成。
- 6.4 README：坐席池调度运维章节（状态/事件/指标入口、策略端点、熔断人工恢复幂等语义、冷却语义与恢复边界、E3/E8 前置说明）。
- 6.3：本地验证电池全绿（见第 2 节）。

## 4. 已知限制与偏差登记（DEFERRED-九江真机 / BLOCKED-ON）

- 双副本一致性（粘滞/占用/熔断/key 吊销）真实 Redis/PG 集成与双副本测试：DEFERRED 九江（repo 政策：本地不起容器；fake core 验证已覆盖语义层）。
- add-agy-runtime 测试实例：DEFERRED 真机（实弹）。
- 均衡类指标：未登记（机制随 5.6 交付时随消费方一起增补，避免无消费方死名——contracts 注记已载）。
- 装配点：聚合读面不进运行路径（5.6 唯一消费方 BLOCKED-ON-E3/E8），避免死装配。
- 配额类冷却无自动恢复路径（5.3 BLOCKED-ON-E3；管理 API 不开放冷却字段写入系 identity-service 明文裁定）：README「冷却语义与恢复边界」已写明人工解冻两步操作（清 PG 标记 + 删 Redis 状态键）。
- policy 未解除项逐项标记：tasks 5.1–5.6 保持 BLOCKED-ON-E3/E8 原样（见下方未实施登记），本组未宣称任何策略行为已验证。
