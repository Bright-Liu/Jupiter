# Tasks: complete-console-operations

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## 1. API 层与公共能力

- [x] 1.1 新增 scheduling/capacity live 客户端（建议 `web/console/src/api/live-scheduling.ts`、`live-capacity.ts`），端点与方法严格对齐 `services/seat-router/src/admin/scheduling-routes.ts:171-242` 与 `services/seat-router/src/capacity/capacity-routes.ts:591-687`：`GET /admin/v1/identities`、`GET/PATCH /admin/v1/scheduling/policy`、`GET /admin/v1/scheduling/state`、`GET /admin/v1/scheduling/events`、`POST /admin/v1/scheduling/breakers/:scope/restore`、`GET /admin/v1/capacity`、`GET /admin/v1/capacity/recommendations`、`PATCH /admin/v1/capacity/config`、`GET/POST /admin/v1/capacity/drain`、`GET /admin/v1/capacity/events`、`POST /admin/v1/capacity/pod-scale-events`。预期路径、query 名（snake_case）、请求体（camelCase 转 snake 按既有 admin-client 约定）与源码一致，ops 写请求沿用 403 `admin_forbidden` 会话降级。
- [x] 1.2 在 `api/types.ts` 增加五页 live 投影类型与查询类型（SchedulingStateRow、SchedulingEventRow、IdentityAdminRow、PolicyRecord、CapacitySummary、CapacityConfig、RecommendationItem、DrainTask、CapacityEvent 及对应 Query），状态字段复用 `@jupiter/contracts` 的 `IdentityState` 七态与 `IDENTITY_STATE_LABELS`。预期不私造状态枚举，snake/camel 边界只在客户端转换。
- [x] 1.3 扩展 `api/registry.ts` 数据集键与 `api/ledger-data.ts` 同款 `loadX + useDataset` 接线（可新建 `api/console-data.ts`）：`pool:state`、`pool:identities`、`pool:daily`、`policy:record`、`policy:events`、`capacity:summary`、`capacity:recommendations`、`capacity:drains`、`capacity:events`、`alerts:events`、`alerts:breaker`。预期 mock/live 同键取数，live 走 1.1 客户端，mock 走各页 `data.ts` 注册的模拟器，页面不出现数据源分支。
- [x] 1.4 更新 `api/live.ts` 就绪登记：五页改为数据集/块级接线后，把对应页键移入 `LIVE_READY_PAGES`（或改为页内块就绪表并同步 `live.test.ts` 的精确数组与互补断言），重写 `NOT_READY_REASONS` 残留文案，删除「调度/容量 change 尚未落地」等失实表述，改为具体缺口与承接 change 名。预期 `npm run test --workspace @jupiter/console -- src/api/live.test.ts` 通过，就绪表与原因表仍互补不相交。
- [x] 1.5 扩展 `web/console/src/testing/fakeAdminApi.ts`：新增 1.1 全部端点的内存实现，覆盖 identities 七态种子、state 的 state/channel/identity_id 过滤与 limit/offset/total、events 追加/过滤/分页、policy 读取为 null 与 PATCH 后 version 自增、capacity summary/config、recommendations、config PATCH（`mode=auto` 返回 400 `invalid_capacity_params` 与 E4/E7 reason）、drain 提交返回 202 与列表、capacity events 五类 kind、breaker restore 追加 `channel_restored`/`pool_restored` 语义事件。预期五页 live 测试全部请求落在 fake 登记路由，无真实网络。
- [x] 1.6 后端缺口只登记联调清单、不在本 change 实现：熔断当前态 GET 缺失（events 重建，承接 add-seat-pool-scheduling 收尾/complete-capacity-runtime）、取消排空端点缺失（承接 complete-capacity-runtime；若其 cancel 端点已合并则接线启用，未合并前取消按钮维持禁用）、逐 Pod 状态聚合与储备许可/预热字段缺失（承接 add-seat-pool-scheduling）、TTFT/缓存/重建率/14 天预测序列缺失（承接 complete-capacity-runtime、add-observability-stack）、告警规则通知栈缺失（承接 add-observability-stack）、当日金额与聚合补全（承接 complete-ledger-pipeline）、scheduling/capacity 路径回填 `shared/contracts/openapi/admin-api.yaml` 与错误码目录（归对应后端 change）。预期 design 第 1.3/2 节与本清单逐条对应，tasks 中无偷偷实现后端端点的条目。

## 2. 五页接线

### 2.1 总览 overview

- [x] 2.1.1 实现总览 live 投影与 loader：运行形态数字取 `GET /admin/v1/capacity` 的 `state_counts`、`actual_active`、`slot_capacity.total`、`reserve`，接入方数取 `GET /admin/v1/callers` 的列表长度，储备计数取 `GET /admin/v1/identities`（身份总数与状态分布用于总览储备计数），日池两节点取 `loadIdentityUsage({ kinds: ['daily'] })` 可得计数。预期每个展示数字能指到具体响应字段，`data_quality` 中非 ok 的 queue/logins/cache 桩来源在卡片上显示「桩数据/待校准」角标。
- [x] 2.1.2 储备消耗预测区接 `GET /admin/v1/capacity/recommendations`：渲染 mode、items 的 action/reason/suggested_step/blocked_by/stop_conditions，区域标题固定「估算 · 待 E4/E7 校准」标识；原 14 格 forecast 序列在 live 下替换为 `MissingDataSource`（title「逐日储备消耗序列」，source 注明 complete-capacity-runtime）。预期 live 不渲染 fixtures 的精确逐日绿/红格，mock 模式格子保持不变。
- [x] 2.1.3 Pod 槽位分布 live 只投影 `slot_capacity.per_pod` 的 pod/slots 两列，busy/warm/cold/rateLimited/memory 显示「—」并在表注说明聚合端点缺口；当日消耗估算卡无金额源时显示块级「数据源未提供」（承接 complete-ledger-pipeline）；准入状态 E1-E7 表抽为页内常量，mock/live 一致。预期 live 视图不出现 OVERVIEW fixture 的 3842、5.8 次/天等演示值（除非恰好来自真实响应）。
- [x] 2.1.4 在 `pages/overview/` 新增 `OverviewPage.live.test.tsx`：关键数字投影、估算标识与预测占位、Pod 缺列、401 清凭证回 token 输入、loading/空态。预期测试风格对齐 `ChannelsPage.live.test.tsx`，`npm run test -- OverviewPage` 全绿。

### 2.2 坐席池 pool

- [x] 2.2.1 在岗子视图接 `GET /admin/v1/scheduling/state`：全部 chip 不带 state，忙/暖空闲/冷/限速冷却分别带 `state=busy/warm_idle/cold/rate_limited`；分页切服务端模式（limit/offset、total 渲染分页器、翻页与改页长重新请求）；chip 上的计数在无分组 count 端点时不显示全量计数，禁止用当前页行数冒充。预期请求 query 与服务端 schema 一致（limit≤200），空结果显示空态与清除筛选入口。
- [x] 2.2.2 冷却中、冻结子视图分别接 `state=cooldown`、`state=frozen` 服务端分页；冻结类型用 `GET /admin/v1/identities` 的 `tos_frozen` 关联，触发时间/原因优先关联 scheduling events，缺则「—」；凭据卷与 Google 会话两列恒「—」（后端 DTO 不暴露）。预期不伪造凭据卷/会话吊销状态。
- [x] 2.2.3 储备子视图接 `GET /admin/v1/identities`：身份、类型/部门/许可到期/上次冷却/用满次数/预热/标签中无 DTO 来源的列显示「—」或在块级说明缺口；搜索框明确口径——对全量返回做前端过滤并显示「仅过滤已加载 N 条」，或在分页缺口解决前禁用并 title 说明，二选一在实现时固定且有测试。预期不把前端过滤描述成服务端搜索。
- [x] 2.2.4 通道一日池子视图接 `loadIdentityUsage({ kinds: ['daily'] })` 映射今日次数/会话/429，cap 与恢复时刻仅在 `GET /admin/v1/capacity` 的 `config.daily_pool` 有对应字段时投影，否则「—」，页注保留 E8 口径未定与「估算」标识。预期 mock 子视图行为不回归。
- [x] 2.2.5 生命周期子视图：周期事件接 `GET /admin/v1/scheduling/events?identity_id=` 服务端分页；冷却截止时刻分布表与「按项目算信号」critbox 在全量聚合端点缺失期间 live 显示 `MissingDataSource`（承接 complete-ledger-pipeline/add-seat-pool-scheduling），不得用单页数据计算总体同刻结论。预期 live 测试断言该占位出现且不渲染 mock 的 118/周二 09:14 结论。
- [x] 2.2.6 行内与工具栏写按钮（提前换、解除、批量移入冷却、锁定、登入储备身份、批量登记、导出、解锁、回收站、恢复通道）逐一对照端点：无对应写端点的一律 `disabled` 并加 title 说明；identity PATCH 能支撑的字段在联调确认语义后再启用，TOS 行「恢复通道（身份不恢复）」归告警页 breaker restore。预期 live 测试断言禁用按钮点击不产生任何请求。
- [x] 2.2.7 新增 `PoolPage.live.test.tsx` 并回归 `PoolPage` 既有 mock 渲染（若原测试缺失则补 mock 同构测试）：七态徽标取 `IDENTITY_STATE_LABELS`、chip→query 映射、服务端分页、空态、缺列「—」、ops 写按钮全禁用、卸载 abort 后不 setState。预期 `npm run test -- PoolPage` 全绿。

### 2.3 调度策略 policy

- [x] 2.3.1 当前策略卡接 `GET /admin/v1/scheduling/policy`：`policy=null` 显示「服务端尚未写入策略」空态而非报错；有值时展示 version、updated_by、updated_at（本地时区工具）与 policy_data 的 classification/dispatch 已知键，其余键进只读 JSON 区。预期刷新页面后版本号与服务端一致。
- [x] 2.3.2 admin 编辑：提供 policyData JSON 编辑入口（非空 JSON 对象校验，解析失败就地提示），保存发 `PATCH /admin/v1/scheduling/policy`，请求中保存按钮 disabled 防重复，成功以响应的 policy（含新 version）整体替换；错误经 `describeAdminError` 展示，并在 `admin-errors.ts` 文案表补登 `invalid_policy_params`、`invalid_scheduling_query` 等新码（与服务源码码值一致）。预期 PATCH 请求体为 `{ policyData: <对象> }`，ops 不出现保存入口。
- [x] 2.3.3 把 rotationParams/residentParams/channel1Params/unifiedParams、signals、rate429Rows、cooldownRules、e3Decisions 抽为页内常量模块（如 `pages/policy/policyReference.ts`），mock 与 live 渲染同一份；这些方法论文案不得作为服务端策略字段投影。预期 live 下参照表完整可见，且 Network 面板无对应「参照表请求」。
- [x] 2.3.4 派单理由表接 `GET /admin/v1/scheduling/events`（联调确认真实 kind，候选 `dispatch_finished`，必要时不带 kind 拉取后在投影层过滤），服务端分页，time 本地化，score/rejected 从 `details` 投影、缺字段「—」。预期该 kind 无事件时显示空态，不回退 POLICY.fixtures 的 7 行假派单。
- [x] 2.3.5 新增 `PolicyPage.live.test.tsx`：null 空态、有策略只读展示、admin PATCH 请求体与成功刷新、非法 JSON 拦截、ops 只读、事件分页与空态、参照表 mock/live 一致。预期测试全绿。

### 2.4 容量与弹性 capacity

- [x] 2.4.1 控制卡接 `GET /admin/v1/capacity`：activeTarget/hardCap/hourlyLoginLimit/stepAndCooldown 分别投影 config 的 `active_target`、`max_active_identities`（或 `max_total_slots`，按字段语义）、`max_new_logins_per_hour`、`scale_up_step_max/scale_down_step_max/scale_up_cooldown_ms`，当前在岗与本小时登入取 snapshot；config=null 时整卡显示「容量配置未初始化」空态。预期 live 不显示 fixture 的 32/200/60/+4/5m 常量（除非来自响应）。
- [x] 2.4.2 「应用激活目标」接 `PATCH /admin/v1/capacity/config`：本地校验整数与 config 上限，admin 可点、ops 禁用、pending disabled 防连点；服务端 400（`max_active_identities`/`invalid_capacity_params`）展示 reason 与错误码；成功后重新 GET summary/config。预期连点只发出一个 PATCH。
- [x] 2.4.3 auto 分段按钮在 E4/E7 完成前后端拒绝期间恒禁用，title 与行内说明展示「E4/E7 校准未完成，后端拒绝 auto（invalid_capacity_params）」；manual/off 按 `config.mode` 回显；若绕过 UI 提交收到 400，错误条展示服务端 reason 且不切按钮状态。预期测试断言 auto 按钮 disabled 且无 PATCH auto 请求。
- [x] 2.4.4 建议条接 `/capacity/recommendations`：raise_active_target 显示 suggested_step 与 blocked_by 未通过项，hold 显示 stop_conditions，items 为空显示「暂无建议」；「采纳并调到 N」仅把建议值填入目标输入框（不直接发请求）。压力卡只投影 snapshot 可得字段（queue_depth、dispatch_wait_p95_ms、slot_utilization、inflight_total、login_failure_rate、sticky_bindings、rebinds_last_hour、reserve），TTFT/缓存占比/会话重建率/周转率显示「—」并标待 E7/complete-capacity-runtime；`data_quality` 桩注记可见。
- [x] 2.4.5 日池统计卡接 daily 台账聚合与 `config.daily_pool` 可得字段，缺口标 E8/complete-ledger-pipeline；调整判定表保留为页内常量并保留「阈值为初始值，E4/E7 后校准」标识。预期 mock 渲染不回归。
- [x] 2.4.6 排空表接 `GET /admin/v1/capacity/drain`：投影 drain_id/scope/target_id/status/deadline_at，Pod 行展开 pending 的 inflight/sticky_count，identity 行缺 inflight 时「—」；「排空」提交使用两段式确认（复用 `REVOKE_CONFIRM_RESET_MS` 模式，首次「确认排空」、出现「取消」、5 秒复位），POST `/capacity/drain` 成功（202）后刷新列表；「取消排空」按钮：若 complete-capacity-runtime 的 cancel 端点已合并则接线启用，未合并前维持禁用并 title 注明承接 complete-capacity-runtime，列表无 draining 任务时同样禁用。预期测试覆盖两段式取消不发请求、确认发出 POST、取消按钮禁用。
- [x] 2.4.7 变更记录表接 `GET /admin/v1/capacity/events` 服务端分页，五类 kind 映射中文文案与徽标色调；「提交 Pod 扩容申请」带内联 reason 输入，POST `/capacity/pod-scale-events`（reason 必填、pending disabled），按钮旁注明「只登记扩容事件，不改变 Pod 副本」。预期记录出现在刷新后的 events 首页。
- [x] 2.4.8 新增 `CapacityPage.live.test.tsx`：config/snapshot 投影、PATCH 目标请求体与 400 回显、auto 门控、建议 blocked_by、排空两段式与取消禁用、events 分页、缺失指标占位、ops 只读、pending 防重复。预期测试全绿。

### 2.5 告警与熔断 alerts

- [x] 2.5.1 熔断横幅由 `GET /admin/v1/scheduling/events` 的 `pool_breaked`/`channel_frozen`/`channel_restored` 重建：按 event_id 顺序取各 scope 最后状态（事件量大时按 design 第 4.5 节用 limit=1+total 取末页），冻结态展示 scope/reason/identity/ts，恢复态或无事件显示「无熔断」。预期 fake 种子的冻结事件让横幅出现，追加 restored 后横幅消失。
- [x] 2.5.2 「恢复通道」接 `POST /admin/v1/scheduling/breakers/:scope/restore`，scope 取当前冻结事件（pool 或 `channel:channel2`），两段式确认 + pending disabled + ops 禁用；无 active 熔断时按钮禁用；成功后重新拉 events 并显示恢复态。预期请求路径与 scope 正确，测试覆盖确认/取消两分支。
- [x] 2.5.3 事件流表接 `GET /admin/v1/scheduling/events` 服务端分页：time 用本地时区工具，level 按 kind 映射 crit/warn/info（映射表见 design 4.5），text 由 identity_id+kind+reason 组合，action 优先取 details 处置字段、缺则「—」；未知 kind 不丢行、按 info 渲染。预期翻页带 limit/offset，total 正确。
- [x] 2.5.4 403 四分类表保留为页内常量，本周次数列 live 显示「—」；告警规则表（含影子运行模式）与可观测 SLO 卡在 live 下替换为 `MissingDataSource`（source「Alertmanager/Prometheus（add-observability-stack）」），mock 模式继续渲染 `ALERTS.rules/observability`。预期 live 测试断言 mock 规则名（如「条款类 403」规则行）与 99.7% 等 mock 指标不出现，占位 testid 存在。
- [x] 2.5.5 新增 `AlertsPage.live.test.tsx`：熔断重建三分支、restore 请求体与禁用态、事件分页与级别映射、规则/SLO 占位不伪造、401 清凭证、ops 只读。预期测试全绿。

## 3. 前端卫生

- [x] 3.1 `api/transport.ts` 的 `bearerJsonRequest` 增加可配置 `timeoutMs`（默认 15000ms）与外部 `signal` 组合：内部 AbortController + 超时定时器 + 外部 abort 转发，结束清理定时器；超时产生可识别错误并在 `describeAdminError` 给中文超时文案，外部 abort 静默透传；超时/abort 不得清除 token 或降级角色。预期 transport 单测用可控延迟 fetch 覆盖超时、外部 abort、成功后 timer 清理；`adapter-client.ts` 裸 fetch 同步获得超时（健康探测超时走降级占位）。
- [x] 3.2 `usePageData` 与 `useDataset` 以及五页新数据 hook 接入 AbortController：effect cleanup 调 abort 并保持 alive=false 双保险，signal 透传到 fetch。预期组件测试在请求 pending 时卸载，无「Cannot update state」警告且 fetch 收到 aborted signal。
- [x] 3.3 新增 `web/console/src/api/time-format.ts` 统一本地时区格式化（`formatLocalClock`/`formatLocalDateTime`，Intl 支持注入 timeZone，无效值回退原串）；替换 `pages/ledger/LedgerPage.tsx:32-35` 与 `pages/requests/RequestsPage.tsx:24-26` 的 `iso.slice(11,19)`，时间单元格加 `title={iso}`；`api/live-callers.ts:44-56` 的 `formatAdminTime` 改为复用该工具并保留导出。预期新增 `time-format.test.ts` 覆盖 UTC/Asia/Shanghai/America 时区与无效串，台账/请求监控既有测试改为按本地格式化断言后全绿。
- [x] 3.4 统一危险操作禁用/防重复模式（建议 `useAsyncAction` hook 或各页 pending state），按 design 5.4 矩阵落地 PoolPage/AlertsPage/CapacityPage 全部按钮：ops 全禁用、无端点动作禁用、无 active 排空/熔断时取消/恢复禁用、pending 时触发按钮 disabled；两段式确认复用 `KeyTables.tsx` 的 `REVOKE_CONFIRM_RESET_MS` 模式。预期组件测试断言连点只发一次写请求、禁用按钮不发请求、5 秒复位生效。
- [x] 3.5 CSP 落地：在 `deploy/k8s/web-console.yaml` 的 ConfigMap `default.conf` server 块加 `add_header Content-Security-Policy`（策略串见 design 5.2，含 `script-src 'self'`、`style-src 'self' 'unsafe-inline'`、`connect-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'`）；新增 `deploy/docker/web-console.nginx.conf`（同 server 配置），在 `deploy/docker/web-console.Dockerfile` COPY 到 `/etc/nginx/conf.d/default.conf`，并在 `deploy/docker/web-console.Dockerfile.dockerignore` 的白名单追加 `!deploy/docker/web-console.nginx.conf`（当前 `**` 全排除，不追加则 COPY 失败）；`npm run build --workspace @jupiter/console` 后检查 `dist/index.html` 无内联 script，若有则按 design 补 sha256 或 nonce 方案并在验证报告记录；Vite dev 不加 CSP 头。预期构建成功；本地验证收窄为三项：nginx/ConfigMap 文本核对（策略串与 design 5.2 一致）、`dist/index.html` 内联脚本 grep、构建通过；不跑容器，vite preview 不下发 CSP，容器内浏览器 CSP 验证（九页渲染、三条反代可用、控制台无 CSP 违规）并入 task 4.6 的 DEFERRED 项。
- [x] 3.6 三个 fake 与真实接口的投影复核：逐字段比对 `fakeAdminApi.ts`（callers/audit + 新增 scheduling/capacity）、`fakeLedgerApi.ts`（attempts/models/identities/reconciliation）、`fakeAdapterApi.ts`（health/models）与对应路由 DTO/`ledger-client.ts`/`adapter-client.ts`，为每个新 live mapper 补投影测试（含缺字段、越界枚举、错误码文案），补齐 contracts-align 未逐投影覆盖的缺口；mock 中真正的时间先后比较改用 `Date.parse`/时间戳（展示用正则匹配保留）。预期 `contracts-align.test.ts` 与新增投影测试全绿，fake 响应字段偏差在测试中显式修正。
- [x] 3.7 清理过时注释与文案：`live.ts`、五页 data.ts/页面注释中指向「待 add-capacity-control/add-seat-pool-scheduling 落地」的失实表述改为当前状态与承接 change（complete-capacity-runtime/add-observability-stack/complete-ledger-pipeline）；保留历史归档 change 编号的溯源引用。预期 grep 五页与 api 目录无「尚未落地」类过期表述（引用归档历史的除外）。

## 4. 测试与构建验收

- [x] 4.1 五页 live 测试齐备并通过：`OverviewPage.live.test.tsx`、`PoolPage.live.test.tsx`、`PolicyPage.live.test.tsx`、`CapacityPage.live.test.tsx`、`AlertsPage.live.test.tsx`，覆盖投影、服务端分页、空态、401 清凭证、ops 只读、写操作禁用与两段式确认；既有 `CallersPage/ChannelsPage/LedgerPage/RequestsPage` live 测试与 `security/security.test.tsx` 不回归。预期 `npm run test --workspace @jupiter/console` 全绿。
- [x] 4.2 mock/live 同构测试：对 `pool:state`、`policy:events`、`capacity:drains`、`capacity:events`、`alerts:events` 等服务端分页块，用同一筛选-翻页-改页长序列分别驱动 mock 模拟器与 fake live，断言行 id 集合、total、空态语义一致。预期同构测试通过，差异仅允许来自数据源刻意不同的种子值。
- [x] 4.3 静态验收：`npm run typecheck --workspace @jupiter/console`（即 `tsc --noEmit`）零错误；`npm run build --workspace @jupiter/console` 成功并完成 CSP 内联脚本检查；`npm run` 脚本清单与 `web/console/package.json` 一致（typecheck/test/build 三个）。预期命令退出码 0，dist 产物生成。
- [x] 4.4 根级回归：运行 `scripts/verify-all.sh`（根 npm ci、shared 构建、逐包 typecheck/test），确认 console 改动不破坏 shared/contracts 与其他包；若 services 集成测试依赖真实 Redis/PostgreSQL 或九江环境而失败，按既有 change 惯例标 DEFERRED 并记录原因，不得修改 services 代码迁就。预期脚本在本地可用范围内退出码 0 或失败项均有 DEFERRED 记录。
- [x] 4.5 安全场景核对：九页与禁止项（无员工治理/New API 入口）、token 仅内存（localStorage/sessionStorage 零残留）、一次性 key 关闭后不可见、ops 只读、401 清凭证、CSP 头存在且策略串与 design 一致。预期 `security.test.tsx` 全绿并人工核对 CSP 配置文本。
- [ ] 4.6 真机/浏览器联调标 DEFERRED（九江环境或本地 docker nginx/preview + 真实 seat-router:3000、seat-ledger:3100、assistant-adapter:3300）：验证 nginx 反代、容器内浏览器 CSP 验证（控制台无违规；vite preview 不下发 CSP，须在 nginx 容器内验证）、本地时区显示、五页真实端点字段、空态与 401 流程。未完成前本项不勾选，归档说明 MUST 列出 DEFERRED 项与承接环境，不得声称真机验收。
- [x] 4.7 规格校验：在仓库根运行 `openspec validate complete-console-operations --strict`，修复全部 error/warning（每条 Requirement 描述不超过 500 字符、每个 Requirement 至少一个恰好四个 `#` 的 `#### Scenario:` 且含 WHEN/THEN）；不得运行 `openspec validate --all`。预期命令输出通过（无 ✗），并把最终校验结果写入归档前验证报告。
