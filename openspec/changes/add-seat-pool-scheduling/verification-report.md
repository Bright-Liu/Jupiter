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
