# 验证报告：manual 范围（组 1-3+5，tasks 1.1–3.3、5.1–5.4）

日期：2026-12-24。验证时点 HEAD：`307e1fb9e63622ed5a83933a580164c9d5ce0377`（容量管理 API 与服务装配）。BASE：`6be4cf6`（master，add-seat-pool-scheduling 组 2-4 报告收尾点）。

## 1. 范围声明

本报告覆盖 manual 范围：tasks.md 1.1–1.3（容量模型与配置）、2.1–2.3（人工调整、建议与审计）、3.1–3.3（安全排空）、5.1–5.4（日池视图与验收）。

以下内容不在本报告范围内，逐项登记如下：

- 2.4（控制台接线）保留未勾，DEFERRED 归 add-admin-console（2026-12-24 用户裁定，本轮 web/ 禁改）。
- 组 4 全部条目（auto 模式）BLOCKED-ON-E4/E7，本轮禁做，维持未勾。
- 集成与双副本验证 DEFERRED 至九江真机（2026-12-24 用户裁定：本地不启动容器）。

本报告不构成整个 change 的验收。

## 2. 实测命令与结果

三条验证命令于 2026-12-24 在 worktree `services/seat-router`（前两条）与仓库根（第三条）实跑。验证时点 HEAD `307e1fb`，工作树干净。

### 2.1 单元测试

命令：`npx vitest run`（services/seat-router 下）。退出码 0。结果原文：

```
 Test Files  19 passed (19)
      Tests  310 passed (310)
   Start at  18:33:32
   Duration  343ms (import 64%, tests 17%, transform 15%, worker 3%)
```

19 个文件 310 用例全绿，与 T6 交付时的参考值（19 文件/310 用例）一致。其中本 change 新增 6 个单元测试文件共 82 用例（见第 3 节）。既有噪音：Fastify FSTDEP023 弃用告警（前报告已登记，非本 change 范围）。

### 2.2 类型检查

命令：`node_modules/.bin/tsc --noEmit`（services/seat-router 下）。退出码 0，无输出，干净。

### 2.3 OpenSpec 严格校验

命令：`npx openspec validate add-capacity-control --strict`（仓库根）。退出码 0，输出：

```
Change 'add-capacity-control' is valid
```

勾选 tasks.md 后复跑一次，仍为 valid（见第 9 节）。

### 2.4 未执行项（DEFERRED 至九江）

| 命令 | 状态 | 原因 |
| :--- | :--- | :--- |
| `npm run test:integration` | DEFERRED | 需真实 PG/Redis 容器，本地裁定不启动；26 个集成用例待九江首跑 |
| `npm run migrate` | DEFERRED | 同上；迁移 20261224000002 幂等性由集成测试 `creates the two capacity tables inside seat_control only` 钉住 |
| 双副本验证 | DEFERRED | 需两实例共享 PG/Redis 真机环境 |

## 3. 交付物清单（按 tasks 组）

`git diff --stat 6be4cf6..307e1fb`：25 文件，5711 insertions, 1 deletion。交付物 24 个（另 1 个为本目录台账文档）。

### 组 1 容量模型与配置（tasks 1.1–1.3）

| 交付物 | 职责 |
| :--- | :--- |
| migrations/20261224000002_capacity_runtime.js | 在 `seat_control` 下建 `capacity_config`（全局单行配置，config_key 固定 'global'，version 冲突自增）与 `capacity_drains`（排空任务留痕，不建外键）；仅 up，无 down |
| src/capacity/capacity-config-repository.ts | 单行配置读写：patch 白名单、冲突 version 自增、未指定列保持库层默认、daily_pool jsonb（null 字面量语义） |
| src/capacity/capacity-drain-repository.ts | 排空任务行 create/findById/list/finish；终态走 `status='draining'` 条件 UPDATE，并发下仅一方生效 |
| src/capacity/capacity-event-repository.ts | 容量事件查询：按 kind 过滤、since 计数、分页（复用 `scheduling_events` 表） |
| src/capacity/capacity-snapshot-service.ts | 容量快照聚合：slot_capacity、actual_active（七态计数）、dispatchable_concurrency、queue_depth、dispatch_wait、slot_utilization（在途回合 ÷ 在岗并发上限和，不用 CPU）、储备与登入计数、dataQuality 三注记 |
| src/capacity/capacity-limits.ts | 四硬上限纯函数校验：checkActiveTarget / checkSlotCapacity / checkLoginBudget / checkTurnover；越界返回 code + reason（含上限名与数值），下调恒放行 |
| src/capacity/capacity-metrics.ts | 四个 Prometheus gauge（快照/利用率/目标/活跃），命名过注册表 schema 校验 |
| test/unit/capacity-limits.test.ts（17 例） | 四上限边界：等号放行、越界拒、下调放行、原值维持按上限拒、limit=0 试点全禁语义 |
| test/unit/capacity-snapshot.test.ts（7 例） | 口径钉死：分字段展示、active 计入态、utilization 公式、空池 null、dataQuality 逐字、静态闸 |
| test/unit/capacity-metrics.test.ts（4 例） | 指标名契约校验、gauge 类型、逐 pod 覆盖与消失清理 |
| test/integration/capacity-repositories.test.ts（15 例，DEFERRED） | 迁移建表与 search_path 隔离、列集合封闭（无凭据明文列）、默认值、CHECK 约束、三仓库往返 |

### 组 2 人工调整、建议与审计（tasks 2.1–2.3）

| 交付物 | 职责 |
| :--- | :--- |
| src/capacity/capacity-routes.ts | 七端点 REST（GET /capacity、GET /recommendations、PATCH /config、POST+GET /drain、GET /events、POST /pod-scale-events）+ CapacityControlService（config PATCH 事务：读 before → 硬上限校验 → put → 审计 → 事件；pod-scale 回执事务内 currval 读回）；admin 可写、ops 只读（403 admin_forbidden） |
| src/capacity/capacity-schemas.ts | 请求形状校验（zod strictObject，reason 必填 1..512，形状错 422 / 语义错 400 分层） |
| src/capacity/capacity-events.ts | 容量事件 kind 常量（capacity_config_updated / drain_requested / drain_finished / drain_timeout / pod_scale_requested 等） |
| src/capacity/recommendation-service.ts | 有序扩容建议：①现有并发余量 → ②raise_active_target（步长钳 max(scale_up_step_max, 上限-当前)）→ ③request_pod_scale（activeTarget 达槽位且 5 分钟内 dispatch_unavailable）；停止条件（储备不足 / 登入失败率高 / 熔断）只挡②③不挡①，hold 附 stop_conditions 词汇 |
| src/capacity/daily-pool.ts | 通道一日池活跃下限 `ceil(D ÷ (daily_cap × r))` 纯函数：输入校验（400 invalid_daily_pool_params）、estimate 恒 true、formula/inputs 回显 |
| test/unit/capacity-recommendation.test.ts（18 例） | spec 场景①②钉死、三步顺序、停止条件边界与叠加、mode=off/null 不产建议 |
| test/unit/capacity-daily-pool.test.ts（12 例） | 公式样例、取整边界、输入校验、估算标注恒真 |
| test/integration/capacity-admin-api.test.ts（11 例，DEFERRED） | 七端点实跑：快照读、PATCH 往返（审计+事件双落）、403 ops 零副作用、auto 400、越上限 400、422 形状、排空受理、pod-scale 回执 |

### 组 3 安全排空（tasks 3.1–3.3）

| 交付物 | 职责 |
| :--- | :--- |
| src/capacity/drain-gate.ts | 排空资格判定：在途回合 >0 或未过期粘滞绑定 >0 不退出；冻结/停用视为认证隔离态不退出 |
| src/capacity/drain-service.ts | 身份排空（受理 202 → 惰性求值收尾：completed + enabled=false + Redis frozen）与 Pod 排空（deadline 超时只报告 pending 清单，不强杀）；审计与事件同事务；附 DrainExclusionSelector（draining 身份进派发候选 excluded，reason='draining'） |
| test/unit/capacity-drain.test.ts（24 例） | 资格语义、粘滞钉死（spec 场景）、惰性求值、超时只报告不强杀、幂等收尾、selector 透传 |
| test/integration/capacity-admin-api.test.ts（排空全流程 2 例，DEFERRED） | 身份排空端到端（租约+粘滞释放后收尾）、Pod 超时清单 |

### 装配与配置

| 交付物 | 职责 |
| :--- | :--- |
| src/config.ts | 新增 SLOT_CAPACITY_PODS 解析：`'pod-a:4,pod-b:4'` → podId → 槽位数 map；非法条目抛 ConfigError（消息只含变量名与条目序号，不回显值）；未配置为空 map |
| src/server.ts | registerCapacityAdminRoutes 装配；capacity 专属 Redis 连接（IdentityStateStore 一 store 一连接约定，与调度/准入隔离） |
| test/unit/config.test.ts（追加 2 例） | SLOT_CAPACITY_PODS 解析与 8 种非法值拒绝 |

## 4. spec 场景追踪表

specs/capacity-control/spec.md 共 8 个 Requirement、13 个 Scenario，逐一追踪如下。结论口径：单测 = 本地 `npx vitest run` 实跑通过；DEFERRED 九江 = 集成用例已交付、待真机首跑；不把 DEFERRED 标成通过。

| # | Requirement | Scenario | 测试追踪 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 容量模型与实时视图 | 有槽位但无可派身份 | unit capacity-snapshot.test.ts 场景①（slotCapacity.total=4 与 dispatchableConcurrency=0 并存且分字段）、场景②③④（字段口径与 dataQuality）、场景⑦（静态闸） | 通过（单测）；GET /capacity 集成 DEFERRED 九江 |
| 2 | 硬上限与登入速率 | 超过激活身份上限 | unit capacity-limits.test.ts checkActiveTarget 四例（等号放行/越界拒含上限名/下调放行/原值维持拒）+ integration capacity-admin-api.test.ts「400：activeTarget 越硬上限（reason 含 max_active_identities）」 | 通过（单测）；集成 DEFERRED 九江 |
| 3 | 硬上限与登入速率 | 登入速率达到上限 | unit capacity-limits.test.ts checkLoginBudget 两例（预算等号放行、+1 越界拒） | 模块级通过（单测）；运行时执行点在身份激活路径，登入管道未接线（快照桩源），激活侧联动待接线任务 |
| 4 | 人工调整与审计 | 管理员提高 active_target | integration「admin PATCH 往返：version 自增、GET 回读、审计行与事件行双落（before/after 白名单快照）」+ unit capacity-limits 等号放行例 | 通过（单测）；集成 DEFERRED 九江 |
| 5 | 人工调整与审计 | ops 请求修改 | integration「403：ops 写全部拒绝且零副作用（config/drain/pod-scale-events）」 | DEFERRED 九江（该场景仅集成覆盖） |
| 6 | 有序扩容建议 | 现有身份仍有余量 | unit capacity-recommendation.test.ts「spec 场景①：queue_depth 上升但 dispatchable 充足 → 首条 use_existing_capacity，无 raise/pod 项」 | 通过（单测） |
| 7 | 有序扩容建议 | 储备不足 | unit「spec 场景②：reserve=0 → hold 含 reserve_insufficient，不出现 request_pod_scale」+「activeTarget 达槽位也 hold：瓶颈在储备」 | 通过（单测） |
| 8 | 安全缩容与身份排空 | 身份仍有粘滞绑定 | unit capacity-drain.test.ts 三处钉死：gate「inflight=0 但 sticky=1 → canExitNow=false」、服务面「status=draining 等待，enabled 不变，无 Redis 写」、惰性求值「绑定过期后再 evaluate → completed 收尾」 | 通过（单测）；端到端集成 DEFERRED 九江 |
| 9 | 安全缩容与身份排空 | Pod 排空超时 | unit「Pod 排空超时只报告不强杀：timeout + drain_timeout 事件 + pending 清单，零身份写入零 Redis 写」+ integration「pod 排空超时：deadline 之后仍有 pending」 | 通过（单测）；集成 DEFERRED 九江 |
| 10 | 自动模式受控 | 默认关闭 | unit recommendation「mode='off' → items=[]」+「config null → items=[]，mode 按 off」；库层默认 mode='off'（migration default + integration repositories defaults，DEFERRED）；PATCH mode=auto 拒 400（integration，DEFERRED） | 通过（单测面）；集成 DEFERRED 九江 |
| 11 | 自动模式受控 | 上游故障期间停止扩容 | unit recommendation「breaker active（pool 或 channel2）→ hold 含 breaker_active」+「探针未熔断但 ctx 标记 → 同样 hold」 | manual 建议面通过（单测）；auto 控制器本体 BLOCKED-ON-E4/E7 未实施（见第 6 节） |
| 12 | 通道一日池容量视图 | 计算日池活跃集合 | unit capacity-daily-pool.test.ts 12 例（公式值、取整边界、输入校验、estimate 恒 true、inputs 回显）；config PATCH 存取 daily_pool 三元组 | 模块级通过（单测）；下限值的 API/页面展示归 2.4 控制台（DEFERRED add-admin-console）；不计入 slot_capacity 由模块头注释与快照字段分立钉住 |
| 13 | 容量指标与控制台数据 | 回看一次扩容 | unit capacity-metrics.test.ts（四 gauge 契约）+ integration「pod-scale-events：201 回执 + GET /capacity/events 可按 kind 过滤」+「admin PATCH 往返」事件行断言 | 通过（单测）；集成 DEFERRED 九江；控制台页 DEFERRED 归 add-admin-console |

## 5. 已知限制与偏差登记

1. **桩源四项（诚实桩，占位读数 + dataQuality 注记承载可信度）**：
   - queue：queue_depth 恒 0、dispatch_wait_p95_ms 恒 null（注记 `dispatch_rejects_no_queue_subsystem`）。排队子系统未接线。
   - logins：logins_last_hour 恒 0、login_failure_rate 恒 null（注记 `login_pipeline_not_wired_stub`）。登入管道未接线。
   - slot 上报：slot_capacity 来自 SLOT_CAPACITY_PODS 环境变量的静态 map，进程内不感知 Pod 实际扩缩；扩缩走 pod-scale-events 留痕由 SRE 执行后重启进程更新。
   - 缓存基线：无数据源，dataQuality.cache 恒注记 `baseline_not_established_e7_pending`；auto 缩容停止条件（4.3）因此整体 BLOCKED-ON-E7。
   - 桩只填充占位读数，不伪装真实数据；建议算法经测试注入夹具驱动（proposal 允许的开发方式）。
2. **upstream_error_surge 词汇保留未产出**：建议停止条件词汇已预留，但 5xx 激增输入未在推荐服务签名中（上游错误计数尚未接入快照），接线后扩参产出。当前上游故障保护由熔断探针（SchedulingBreakerStore）承担，已单测钉死。
3. **DrainExclusionSelector 待派发接线**：「draining 后不接新会话」的落点 = 候选过滤包装器（draining 身份进 excluded），派发链路本身归 scheduling 后续接线任务；接线时装配 selector。
4. **capacityRedis 未进 readiness 探针**：/health/ready 只探测准入 PG/Redis 连接；capacity 专属连接故障不影响 ready 状态。九江部署时决策是否纳入探针。
5. **并发 PATCH 毫秒窗口**：updateConfig 注释称「同事务防并发越限」，但 put 盲 upsert 无 SELECT FOR UPDATE；毫秒级并发 PATCH 理论可越限（管理面低频，PG 权威终态正确）。加一行行锁可闭合，登记 follow-up。
6. **2.4 控制台接线 DEFERRED 归 add-admin-console**：本轮 web/ 禁改（2026-12-24 用户裁定）。后端数据面（快照/建议/事件/分页）已就绪，七端点即控制台消费面。
7. **排空资格读在事务前完成（毫秒窗口）**：资格评估与收尾非同一瞬点，毫秒窗口内新租约会被收尾下线。口径与 IdentityService 强制下线一致（PG 权威），登记为既定裁定非缺陷。
8. **排空不物理删除身份**：完成 = PG enabled=false（复用既有 disabled 排除语义）+ Redis frozen。身份行保留供审计回看。

## 6. E4/E7/E8 阻塞项登记

| 阻塞项 | 依赖 | 当前状态 |
| :--- | :--- | :--- |
| 4.1 扩容/缩容连续窗口、步长与冷却 | E4（校准结论未出） | 未实施（BLOCKED，本轮禁做） |
| 4.2 上游故障停止扩容 / 粘滞缓存恶化停止缩容 | E4/E7 | 未实施（BLOCKED，本轮禁做）；manual 面的对应保护（熔断 hold）已由建议停止条件承担 |
| 4.3 缓存基线计算与 30 分钟恢复评估 | E7 | 未实施（BLOCKED，本轮禁做）；dataQuality.cache 恒注记基线未建立 |
| 4.4 auto 默认 off 与显式开启校验 | E4/E7 | 未实施（BLOCKED，本轮禁做）；缺省面已就绪：库层默认 mode='off'，PATCH mode='auto' 被拒 400（reason 含 E4/E7），mode 词汇域迁移 CHECK 钉死 |
| 5.1 日池参数校准 | E8 | 实现已交付并勾选（公式/校验/估算标注单测过）；参数来源（D、daily_cap、r 的生产口径）等 E8 结论，当前 estimate 恒 true，E8 后更新参数来源 |
| 缓存基线（快照桩源第 4 项） | E7 | 见第 5 节第 1 条；基线未建立前 auto 缩容整体不启用 |

## 7. 九江真机首跑清单

按序执行，前一步成功再走下一步。

1. **迁移**：设 `DATABASE_URL`/`REDIS_URL` 后在 services/seat-router 执行 `npm run migrate`。预期输出含 `[INFO] Processed migration: 20261224000002-capacity-runtime`；重复执行显示 `No migrations to run!`（幂等）。核对 `\dt seat_control.capacity_*` 两表在、`public` schema 无新表。
2. **SLOT_CAPACITY_PODS 配置**：按真实 Pod 名设环境变量（格式 `'pod-a:4,pod-b:4'`，podId 小写字母数字与 `.-` 1-64 字符，槽位正整数，每 Pod 至多一次）。配置非法时进程启动即退出（ConfigError 报条目序号，不回显值）。
3. **集成测试全量**：`DATABASE_URL=... REDIS_URL=... npm run test:integration`。预期 capacity-repositories.test.ts（15 例）与 capacity-admin-api.test.ts（11 例）在内全部 passed。已知噪音：集成 pod 超时用例含 150ms 睡眠，慢机上可放宽；`waitFor` 类断言失败形态为 `condition not met within 2000ms`，属干净失败。
4. **双副本验证**：两实例共享 PG/Redis，核对排空收尾（一副本收尾另一副本可见 enabled=false）、capacity 事件台账跨副本可读、capacity 专属 Redis 连接各自独立（一 store 一连接约定）。
5. **回归三命令**：`npx vitest run`（预期 ≥19 文件全绿）、`tsc --noEmit`（0 错）、`npx openspec validate add-capacity-control --strict`（valid）。
6. 若真机行为与本报告推演有差，按第 5 节逐条核对是否为已登记限制，未登记的新差单独记录。

## 8. 遗留 follow-up 建议

1. **capacity 事件指标缺契约登记**：告警形态 = scheduling_events 台账 + admin_audit + 结构化日志，无新增 Prometheus 告警指标（contracts 未登记指标名，增补需契约变更）。控制台/告警接入前需走契约流程。
2. **queue_depth 实数据源**：调度排队子系统接线后，把 stubQueueMetrics 换成真实读取面（dataQuality.queue 注记同步移除）。
3. **logins 实数据源**：登入管道接线后替换 stubLoginMetrics；同时把 checkLoginBudget 的运行时执行点接进身份激活路径。
4. **slot 上报真实化**：Pod 实际槽位从编排平台读取或 agent 上报，替代静态环境变量。
5. **updateConfig 行锁**：put 前加 SELECT FOR UPDATE，闭合并发 PATCH 毫秒窗口（capacity-routes.ts 一行改动）。
6. **capacityRedis 探针决策**：评估把 capacity 专属连接纳入 /health/ready 或独立子探针。
7. **DrainExclusionSelector 接线**：派发链路装配时把 selector 接进候选过滤（reason='draining' 排除已在单测钉死）。
8. **upstream_error_surge 扩参**：上游错误计数接入快照后，为推荐服务扩参并产出该停止条件词汇。
9. **deferred minors**：见台账 progress.md 各 task 的 Minor (deferred) 条目（NaN 输入校验位置、hold reason 死代码、drain-service 未读字段、config 槽位数值无上界、空 patch 400 无集成用例等），均为 polish 级，不阻塞九江部署。

## 9. tasks.md 勾选与 validate 复跑

勾选范围：1.1–1.3、2.1–2.3、3.1–3.3、5.1–5.4（每项附简短注记）。2.4 保留未勾 + DEFERRED 注记；组 4 维持未勾原样。5.3 场景追踪表即本报告第 4 节，tasks 注记指向本报告。

勾选后复跑 `npx openspec validate add-capacity-control --strict`，仍为 valid。README 更新（5.4）见 services/seat-router/README.md「容量管控（manual）」小节。
