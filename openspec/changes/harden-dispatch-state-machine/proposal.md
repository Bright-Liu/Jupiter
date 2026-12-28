# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

2026-12-25 全仓评审 P1-A 组的调度状态机残余缺陷，2026-12-28 复核仍在（行号以当日 trunk 为准，锚点为符号）：

1. `rate_limited` 无退出：`candidate-selector.ts` 约 224-229 行把状态位与冷却未到期写成 OR，状态位永不到期；`fault-handler.ts` 约 333-353 行只写 rate_limited，全仓无到期迁回装配，一次限速可永久排除身份。
2. StateReconciler 零装配：`state-reconciler.ts:69` 的类存在但 src 无实例化，`server.ts:245-313` 不启动对账，`server.ts:241-243` 注释自陈死节点 busy 靠上游失败兜底。
3. 回合租约无续期：`dispatch-service.ts:138-139` 仅 120 秒 TTL 无心跳；`server.ts:309-312` 透传超时，`config.ts:108` 要求超时小于 TTL 却无启动校验，长回合使并发上限失真。
4. 粘滞静默过期：`sticky-manager.ts` 无 renew/touch，TTL 固定 30 分钟（`identity-state-store.ts:83-84`），长会话丢上游上下文。
5. 过期 field 不清理：`identity-state-store.ts:34-36` 只读过滤，release（375-396 行）不 HDEL 过期 field，高频身份哈希只增不减。
6. 事件无索引无保留：迁移 `20261224000001`（40-62 行）仅主键，缺 `(identity_id,event_id)`、`(kind,event_id)` 索引；事件只追加，管理面列表（`scheduling-event-repository.ts:118-141`）将全表扫描。

## What Changes

- 限速冷却到期恢复：候选过滤改以冷却截止时刻为唯一活跃判据，到期后身份可重新成为候选，状态位不再独立造成死锁；对账循环补到期状态迁回，保留 pod 归属与存活租约语义。本项只修状态机活性，不依赖 E3 的官方 usage 冷却策略。
- 装配周期对账循环：派发栈启动开关与间隔均可配置的对账循环并暴露指标；新增副本存活心跳作为健康 Pod 集合来源，状态归属 Pod 不在健康集合且无存活租约时重置为可重新派发的无主状态；健康集合不可判定时候选过滤 fail-open，不得批量误排。
- 回合租约安全：新增租约 TTL 配置与在途回合心跳续期（开关默认开启），并补启动跨字段校验：关闭续期时回合超时上限 MUST 小于租约 TTL。
- 粘滞命中续期：粘滞命中时按策略续期 TTL，续期只延长过期时刻，不改变身份绑定、generation 与上游会话标识，不产生重绑定事件，续期失败不阻断派发。
- 过期租约 field 回收：占用事务内惰性删除过期 field，释放已过期租约时只删除自身 field，键级 TTL 保留为最终兜底；清理数量进入已登记指标。
- 调度事件索引与保留期：以新迁移补 `(identity_id,event_id)`、`(kind,event_id)` 两个索引；新增按保留天数分批清理过期事件的可配置任务（保留期与开关在 design 裁决，默认值见 design D6）。
- 契约先行：新增指标名与副本心跳缓存键先扩展 `shared/contracts` 正本，重新生成 JSON 工件与黄金向量，禁止私自定义错误码、指标名或缓存键。
- 部署物同步：`deploy/k8s/seat-router.yaml` ConfigMap 与 README 补新增环境变量；真实 Redis/PG 集成、迁移应用与真机故障演练后移九江现场。

不在本 change 内：

- E3/E8 阻塞的官方 usage 端口、冷却策略、轮换打分与 daily_cap 均衡出票：归 `add-seat-pool-scheduling` 任务 5.1-5.6，本 change 不实现 `agy -p /usage` 解析与预热恢复。
- 容量自动扩缩容：归 `add-capacity-control` 任务 4.x（BLOCKED-ON-E4/E7）。
- `DrainExclusionSelector` 装配与排空域完整运行时：归 `complete-capacity-runtime`。
- 调度指标 6.2 完整指标集（均衡、连续性、告警类）：本 change 只登记并实现新增的对账、续期与清理指标。
- 通道一 adapter 链路、seat-agent 与 agy-shell 代码、web 控制台页面：零改动。
- 集群操作、凭据处理与九江真机执行：立项阶段不做，apply 后按 tasks 勾选与现场闸门执行。

## Capabilities

### New Capabilities

- `dispatch-reliability`: 通道二调度状态机的可靠性行为契约——限速冷却到期恢复、周期对账与死节点归属重置、长回合租约续期与启动约束、粘滞命中续期、过期租约字段回收、调度事件索引与保留期清理，以及配套配置开关和已登记指标的可观察行为。

## Dependencies / 合并纪律

- 与活跃 change `add-seat-dispatch` 同改 `services/seat-router/src/server.ts`、`src/routes/chat-dispatch.ts` 与 `src/scheduling/dispatch-service.ts`；与 `add-seat-pool-scheduling` 同占 `src/scheduling/` 目录。三者 MUST 串行合并：建议 `add-seat-dispatch` 合并到 main 后，本 change 再 rebase 建 worktree 实施；若顺序变化，后合并者负责 rebase 与冲突消解。
- 与活跃 change `complete-capacity-runtime` 互相串行：本 change 先合并，capacity-runtime rebase 后合；`shared/contracts` 的 `METRIC_CATALOG` 等契约注册表同名条目以先合者为准。
- 迁移编号：立项时仓内最大迁移为 `services/seat-router/migrations/20261224000002_capacity_runtime.js`，计划新迁移编号 `20261224000003`。apply 时 MUST 先重新 `ls migrations/` 核对；若兄弟 change 已占用该号，按当前最大号续编，禁止修改已应用迁移文件。
- 契约依赖：`shared/contracts` 的指标目录、会话键正本与 JSON 工件必须先扩展并通过契约包测试，seat-router 再消费；`shared/contracts/dist` 不入库，验证前按 `scripts/verify-all.sh` 顺序先构建。
- 验证环境约定：本机不起 docker，本地只跑 unit 套件与 fastify inject；真实 Redis/PG 集成（含迁移、双副本、故障演练）统一在九江现场或显式提供 `DATABASE_URL`/`REDIS_URL` 的环境运行。

## Impact

- 代码：`shared/contracts`（指标与会话键正本、生成工件、测试/向量）；`services/seat-router`（config、server 装配、scheduling 状态机/存储/对账/粘滞/指标、迁移、集成与单元测试）；`deploy/k8s/seat-router.yaml` 与 `deploy/k8s/README.md`（新增环境变量说明）。
- 数据：一次向前迁移，仅新增两个索引，不改列、不回填、不删数据；事件清理任务默认保守，开启后只删超过保留期的事件行。
- 运行时：新增进程内周期定时器与一条调度栈 Redis 连接；全部新行为带配置开关与回滚路径，默认值与对在途请求的影响见 `design.md` 风险节。
- 契约：不新增 HTTP 错误码；新增指标名与一个心跳键族走 `shared/contracts` 评审登记，不破坏既有键格式与七态枚举。
