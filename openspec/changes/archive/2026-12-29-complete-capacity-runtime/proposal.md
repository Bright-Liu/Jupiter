# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

add-capacity-control 已合并 manual 组 1-3+5（master `2b8c7cb` 及后续），容量七端点、四上限纯函数、安全排空域服务与四个指标类均已交付，但其验证报告（`openspec/changes/add-capacity-control/verification-report.md` 第 5、8 节）与 2026-12-25 P1-C 评审发现运行时接线尾部和若干正确性缺口，本 change 负责收口：

1. 配置更新存在并发窗口。`CapacityControlService.updateConfig`（`services/seat-router/src/capacity/capacity-routes.ts` 约 435 行）事务内用普通 `tx.config.get()` 读配置，`CapacityConfigRepository` 没有 `SELECT ... FOR UPDATE`。两个并发 PATCH 可基于同一旧版本通过硬上限校验，验证报告第 5 节第 5 条已登记该 follow-up（编号 #30）。
2. 排空任务没有活跃去重与取消。POST `/admin/v1/capacity/drain` 与 GET 列表已实现，但 `CapacityDrainService.requestIdentityDrain` 的 existing 检查只验证身份存在（`drain-service.ts` 约 253-255 行），不是活跃排空去重；重复提交会为同一 target 造出多条 draining 行。终态重复收尾虽有 `status='draining'` 条件 UPDATE 幂等守卫（约 360 行），但管理员无法取消一个仍在等待的排空（编号 #31）。
3. `DrainExclusionSelector`（`capacity/drain-gate.ts` 约 38 行）已实现且单测覆盖，却零生产引用；`server.ts` 约 287-308 行装配 `CandidateSelector` 与 `DispatchService` 时没有包排空过滤。add-capacity-control tasks 3.1 虽勾选，括注明确写着「DrainExclusionSelector 待派发链路接线装配」。draining 身份/Pod 仍可能接到新会话（编号 #32）。
4. `CapacityMetrics`（`capacity/capacity-metrics.ts` 约 82 行）零构造，四个已在 contracts 注册的容量 gauge 没有任何上报；`observability/metrics.ts` 约 41 行「dispatch（通道调度）尚未接入」注释在 add-seat-dispatch 合并后也已过时（编号 #33）。
5. 三条硬上限没有生产执行点。`checkSlotCapacity`、`checkLoginBudget`、`checkTurnover`（`capacity/capacity-limits.ts` 约 53/70/87 行）无生产调用方；只有 `checkActiveTarget` 用于配置 PATCH 与 `recommendation-service.ts`。登入与排队数据源是诚实桩（`capacity-routes.ts` 约 276/282 行、`capacity-snapshot-service.ts` 约 57-59、108-114 行），不能把桩当成真实登入/排队数据做硬拦截（编号 #34）。
6. 控制台接线引用悬空。add-capacity-control tasks 2.4 与验证报告把容量页 live 接线 DEFERRED 给已归档的 add-admin-console；实际控制台容量页只有 mock（`web/console/src/pages/capacity/data.ts`），`web/console/src/api/live.ts` 仍把 capacity 列为未就绪。该工作由今日新脚手架的 complete-console-operations change 承接，本 change 不写 web 代码，只保证后端契约稳定并完成一次接口核对。

## What Changes

- **配置行锁（#30）**：`CapacityConfigRepository` 新增 `getForUpdate()`；配置 PATCH 事务首读改为 `SELECT ... FROM capacity_config WHERE config_key='global' FOR UPDATE`，读-合并-上限校验-写入-审计-事件在同一行锁内串行。补 fake pg/锁注入并发单测，并在集成测试补并发 PATCH 用例（真机 PG 执行仍沿用 DEFERRED 九江约定）。
- **排空去重与取消（#31）**：同一 `(scope, target_id)` 存在 `status='draining'` 任务时重复提交返回 409 `drain_conflict`（管理面带外错误码，走 OpenAPI 契约扩展，不进 `ERROR_CODE_CATALOG`）；数据库 partial unique index 兜底并发插入。新增 `POST /admin/v1/capacity/drain/:drainId/cancel`（admin only，单请求转换，无后端 confirm token），取消后任务落新终态 `cancelled`、写审计与 `drain_cancelled` 事件，候选排除集合因只认 draining 而自动释放。新增前向迁移（续接编号 `20261228000001`）扩展 status CHECK 并建索引。
- **排空选择器接派发链（#32）**：`server.ts` 的 `assembleDispatchStack` 在 `CandidateSelector` 外层包 `DrainExclusionSelector`；注入的 draining 集合是活跃身份排空目标与活跃 Pod 排空对应 Pod 上身份的并集。`DispatchService` 的 selector 依赖类型放宽为最小结构端口。已在途回合不中断；draining 不在粘滞重绑定白名单，绑定保留、不迁移会话。新增配置开关 `CAPACITY_DRAIN_GATE_ENABLED`（缺省 true）与排除计数指标 `jupiter_drain_excluded_total`（contracts 指标目录扩展，先改契约正本并重新生成工件）。
- **容量指标装配（#33）**：`server.ts` 构造单一 `CapacityMetrics` 并挂到 `ServiceMetrics.registry`（与 `/metrics` 同口），按可配间隔 `CAPACITY_METRICS_INTERVAL_MS`（缺省 60000ms）周期采集快照并 `observeCapacity`；定时器可停止并纳入优雅停机，采集失败只 warn 不崩溃。更新 `observability/metrics.ts` 过时注释。补 `/metrics` 输出可测的单测/集成用例。
- **硬上限裁决落地（#34）**：tasks 组 4 第一项是先行「规格裁决」任务，裁决写入 design D6：`max_active_identities` 维持现有真实拦截；`max_total_slots` 在本 change 接真实执行点（配置收紧守卫 + Pod 扩容事件的槽位投影校验，数据源为 `SLOT_CAPACITY_PODS` 静态槽位总和与请求投影）；`max_identity_turnover` 用真实排空完成事件/行做滚动一小时计数，在容量视图与排空响应给出阈值判定和告警性提示，但不阻断安全排空（硬拦截属登入/激活管道，可见未来不存在）；`max_new_logins_per_hour` 无数据源，保留诚实桩与 `data_quality.logins` 标记，不伪装真实登入，并在 apply 期正式修订 add-capacity-control 未归档 spec/tasks 的对应措辞（把未实现 MUST 降级为带「估算/待校准」标识的 SHOULD/桩行为，Requirement 正文仍 ≤500 字符）。
- **控制台边界**：本 change 不修改 `web/`。容量与弹性页、总览关键数字、储备消耗预测、估算标识的 live 接线归 complete-console-operations；其任务落地前，本 change 保留一个只核对 OpenAPI/TS 类型、不改 web 的联调任务。
- **契约扩展**：新增 `shared/contracts/openapi/capacity-api.yaml` 覆盖容量八端点（原七端点 + cancel）与错误码双向一致性测试；`METRIC_CATALOG` 增补一个排空排除 counter 并重新生成 `shared/contracts/data` 与 JSON Schema 工件。

## Non-goals

- 不做 auto 扩缩容连续窗口、故障保护、缓存基线（add-capacity-control 4.1-4.4，BLOCKED-ON-E4/E7），`mode='auto'` 继续 400。
- 不做调度状态机 I-1、租约、对账（归 harden-dispatch-state-machine）；本 change 只放宽 DispatchService 的 selector 端口类型，不改占用/租约/状态迁移语义。
- 不做 seat-agent `/metrics`（归 harden-agy-runtime）。
- 不做监控告警栈与 14 条告警规则（归 add-observability-stack）；本 change 只产出原始指标与事件，不定义告警规则。
- 不实现真实登入管道或排队子系统，不把桩读数包装成真实数据。
- 不写 `web/`、`deploy/` 代码，不操作集群与凭据；九江真机集成与冒烟仍按既有 DEFERRED 约定在用户批准后执行。
- 不写 MODIFIED capacity-control 的 OpenSpec delta：capacity-control capability 尚未归档，`openspec/specs/` 无其主 spec；本 change 使用独立新 capability `capacity-runtime`。对 add-capacity-control 未归档工件的措辞修订是 tasks 中的 apply 期任务，不是本目录的 delta。

## Capabilities

### New Capabilities

- `capacity-runtime`: 容量管控运行时正确性契约——配置更新行锁串行化、活跃排空去重与取消状态机、排空候选过滤接入派发链且不迁移在途会话、容量指标周期上报与 `/metrics` 可观测、四条硬上限的真实执行点与估算/桩数据的诚实标识、容量管理端点契约稳定性。

## Impact

- 代码（apply 期，全部在 `services/seat-router/` 与 `shared/contracts/`）：
  - `src/capacity/capacity-routes.ts`、`drain-service.ts`、`drain-gate.ts`、`capacity-metrics.ts`、`capacity-config-repository.ts`、`capacity-drain-repository.ts`、`capacity-schemas.ts`、`capacity-events.ts`、`capacity-snapshot-service.ts`（仅在需要 turnover 源注入时小幅调整）。
  - `src/server.ts`（装配段与关停序列）、`src/config.ts`（两个新环境变量）、`src/observability/metrics.ts`（注释）、`src/scheduling/dispatch-service.ts`（selector 最小端口类型）。
  - 新迁移 `migrations/20261228000001_capacity_drain_cancel.js`（仅 up，续接 `20261224000002` 编号）。
  - 测试：`test/unit/` 新增配置锁、取消/去重、选择器接线、指标上报、turnover 用例；`test/integration/capacity-admin-api.test.ts` 与 `capacity-repositories.test.ts` 补用例（真机执行）。
  - `shared/contracts/`：`src/metrics.ts` 目录增补、`data/` 与 `schemas/` 重新生成、新增 `openapi/capacity-api.yaml` 与一致性测试扩展。
- 合并顺序：与 add-seat-dispatch 串行。两者都改 `src/server.ts` 的 `assembleDispatchStack`（add-seat-dispatch tasks 1-3 已勾选但真机验收未完成，装配段可能仍有修订），并可能同时触碰 `dispatch-service.ts` 与 `observability/metrics.ts`。本 change 的 apply 分支 MUST 在 add-seat-dispatch 代码合入最新 master 后 rebase，冲突解决后重跑单测、typecheck 与两个 `openspec validate --strict`。与 `harden-dispatch-state-machine` 互相串行：harden 先合、本 change rebase 后合；`shared/contracts` 契约注册表（`METRIC_CATALOG` 等）同名条目以先合者为准。
- 数据库：需要一次前向迁移（CHECK 约束替换 + partial unique index + 存量重复 active 行的确定性收尾）；迁移在九江真机执行，本地不启容器。
- 控制台：本 change 零 web 改动；complete-console-operations 的容量页任务依赖本 change 的八端点与 `data_quality` 字段稳定。
- 闸门：立项评审已通过（2026-12-28，结论见 review-notes.md），实施放行；BLOCKED-ON-USER/现场/E4/E7/E8 与真实凭据项仍是硬门。
