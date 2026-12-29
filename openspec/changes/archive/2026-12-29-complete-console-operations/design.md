# Design: complete-console-operations

## 1. 现状与设计约束

### 1.1 控制台现状

- 九页与全部子视图已由归档 change `2026-12-23-add-admin-console` 固定，本 change 不增删页面。
- live 已接线四页：`callers`、`channels` 走整页 loader 与独立客户端；`ledger`、`requests` 走数据集式 `useDataset`（见 `web/console/src/api/ledger-data.ts:60-135`），服务端筛选分页，mock loader 在 fixtures 上模拟同一查询模型。
- 五页仍在 `web/console/src/api/live.ts:16-22` 的 `NOT_READY_REASONS` 中，live 整页显示 `NotReadyPlaceholder`。五个页面组件当前只消费 `usePageData<XxxData>(key)` 的整页 mock 类型（`api/types.ts:29-216`），页内筛选、分页、计数全部在前端对 fixtures 计算。
- 页面写按钮大多仍是原型静态按钮：PoolPage 的「提前换/解除/批量移入冷却/锁定/登入」、CapacityPage 的「应用激活目标/采纳建议/排空」、AlertsPage 的「恢复通道」均无 onClick 与 disabled 处理。

### 1.2 后端端点核对结论（2026-12-28 读码）

管理面端点全部挂 `/admin/v1`，admin/ops 双角色，ops 写操作由 `adminAuth` 拒绝（403 `admin_forbidden`）。

调度侧（`services/seat-router/src/admin/scheduling-routes.ts`）：

| 方法与路径 | 行号 | 鉴权 | 响应要点 |
| --- | --- | --- | --- |
| `GET /admin/v1/identities` | 171 | reader | `{ identities: IdentityDto[] }`，16 个白名单字段，含 Redis 合并的 `state/pod/inflight`，无分页 |
| `POST /admin/v1/identities` | 175 | admin | 创建身份 |
| `PATCH /admin/v1/identities/:identityId` | 183 | admin | 可改 `projectRef/credentialRef/allowedModels/maxConcurrency/enabled/tosFrozen/notes`（scheduling-schemas.ts:42-52） |
| `GET /admin/v1/scheduling/policy` | 191 | reader | `{ policy: { policy_data, version, updated_by, updated_at } \| null }` |
| `PATCH /admin/v1/scheduling/policy` | 196 | admin | body `{ policyData: object }`，空对象/非对象 422/400 |
| `POST /admin/v1/scheduling/breakers/:scope/restore` | 203 | admin | scope 例：`pool`、`channel:channel2` |
| `GET /admin/v1/scheduling/state` | 219 | reader | query `identity_id/state/channel/limit(1..200,默认50)/offset`；`{ identities: 十字段 DTO[], total }` |
| `GET /admin/v1/scheduling/events` | 232 | reader | query `identity_id/kind/limit/offset`；`{ events: 十二字段 DTO[], total }`；仓库层 `ORDER BY event_id`（bigserial 升序，event-repository.ts:136） |

容量侧（`services/seat-router/src/capacity/capacity-routes.ts`）：

| 方法与路径 | 行号 | 鉴权 | 响应要点 |
| --- | --- | --- | --- |
| `GET /admin/v1/capacity` | 591 | reader | `{ snapshot, config, data_quality }`；snapshot 含 `slot_capacity{total,per_pod}`、`active_target`、`actual_active`、`state_counts`（七态全量含 0）、`dispatchable_concurrency`、`queue_depth`、`dispatch_wait_p95_ms`、`slot_utilization`、`inflight_total`、`reserve`、`logins_last_hour`、`login_failure_rate`、`sticky_bindings`、`rebinds_last_hour`、`data_quality` |
| `GET /admin/v1/capacity/recommendations` | 601 | reader | `{ mode, items[], data_quality }`；item 为 `raise_active_target`（含 `suggested_step/blocked_by`）或 `hold`（含 `stop_conditions`） |
| `PATCH /admin/v1/capacity/config` | 617 | admin | `mode=auto` 在 E4/E7 校准前由控制服务拒绝：400 `invalid_capacity_params`，reason 明示 E4/E7 pending（capacity-routes 注释 616 行；control-service 同语义） |
| `POST /admin/v1/capacity/drain` | 629 | admin | 202；body 二分支：`{scope:'identity',identityId,reason}` 或 `{scope:'pod',podId,reason,timeoutMs}` |
| `GET /admin/v1/capacity/drain` | 647 | reader | `{ drains: DrainDto[] }`，Pod 排空额外带 `pending[{identity_id,inflight,sticky_count}]`；状态词 `draining/completed/timeout` |
| `GET /admin/v1/capacity/events` | 668 | reader | query `kind/limit/offset`，`ORDER BY event_id DESC`；kind 封闭集：`capacity_config_updated/pod_scale_requested/drain_requested/drain_finished/drain_timeout`（capacity-events.ts:5-12） |
| `POST /admin/v1/capacity/pod-scale-events` | 677 | admin | 201；只留痕，不触发真实扩 Pod |

台账侧已就绪（本 change 复用，不新写客户端）：`GET /ledger/v1/aggregate/identities` 支持 `kinds=daily|weekly`（`api/types.ts:526-550`），可补日池与周用量列。

### 1.3 已知后端缺口（本 change 不实现）

1. 无「查询熔断器当前状态」GET 端点；只有 restore 写端点。当前态只能由 scheduling events 的 `pool_breaked`/`channel_frozen`/`channel_restored` 重建（breaker-store.ts:147）。
2. 无取消排空端点；drain 只有提交与列表，状态机无 `cancelled`。
3. `GET /scheduling/state` 行无 `slot` 字段，无逐 Pod 状态聚合；`GET /identities` 无分页、无许可到期/类型/部门/预热字段（IdentityDto 只有 project_ref/credential_ref/notes 等）。
4. 容量快照的队列与登入指标当前是诚实桩源，`data_quality` 有注记；TTFT p95、缓存 token 占比、会话重建率、周转率、14 天储备消耗序列不在快照或建议端点内。
5. Alertmanager/Prometheus 规则、求值、通知与 SLO 指标端点全缺（`add-observability-stack` 目录目前只有 `.openspec.yaml`）。
6. 当日消耗美元估算无金额端点；台账只有 token 与次数，定价子视图本身仍是「数据源未提供」。
7. `shared/contracts/openapi/admin-api.yaml` 只描述 callers/audit，scheduling/capacity 端点尚未回填 OpenAPI 与 contracts 错误码目录（`invalid_scheduling_query`、`invalid_capacity_query`、`invalid_capacity_params`、`invalid_policy_params`、`drain_not_found` 等目前只在服务源码）。

## 2. 每页数据源映射表

就绪口径：「就绪」= 本 change 可直接写 live 客户端；「部分」= 只能投影部分列，缺列占位；「缺口」= 无端点，块级占位。

| 页面 / 子视图 / 块 | 端点（方法 路径） | 状态 | 缺口与承接 change |
| --- | --- | --- | --- |
| 总览 · 运行形态数字 | `GET /admin/v1/capacity`（state_counts/actual_active/slot_capacity/reserve） | 就绪 | dailyActive/dailyExhausted 取 `kinds=daily` 聚合，E8 前为估算（add-seat-pool-scheduling 5.5） |
| 总览 · 关键数字 | capacity snapshot + recommendations + `GET /admin/v1/identities`（接入方数改用既有 `GET /admin/v1/callers`） | 部分 | 当日消耗美元估算缺金额源（complete-ledger-pipeline） |
| 总览 · 储备消耗预测 | `GET /admin/v1/capacity/recommendations` | 部分 | 只有动作建议，无 14 天逐日覆盖序列；序列与校准归 complete-capacity-runtime（E4/E7） |
| 总览 · Pod 槽位分布 | capacity `slot_capacity.per_pod` | 部分 | 仅 pod/slots；逐 Pod busy/warm/cold/rateLimited 与内存缺（complete-capacity-runtime、add-agy-runtime） |
| 总览 · 准入状态 E1-E7 | 无（页内常量） | 常量 | 原型固定参照内容，两模式一致，不冒充后端数据 |
| 坐席池 · 在岗 | `GET /admin/v1/scheduling/state`（state=busy/warm_idle/cold/rate_limited 或全部） | 部分 | 无 slot；周用量 join 台账 weekly 聚合；duration/rate429/verdict 部分由 inflight/last_error_class/events 投影，缺列「—」 |
| 坐席池 · 通道一日池 | `GET /ledger/v1/aggregate/identities?kinds=daily` + capacity `config.daily_pool` | 部分 | 日上限口径与恢复时刻待 E8（add-seat-pool-scheduling 5.5/5.6、complete-ledger-pipeline） |
| 坐席池 · 储备 | `GET /admin/v1/identities` | 部分 | 无服务端分页；许可/类型/部门/预热/标签/历史用满次数字段缺 |
| 坐席池 · 冷却中 | `GET /admin/v1/scheduling/state?state=cooldown` | 部分 | 有 cooldown_until；退出时刻/原因/消耗/CD 来源需 events+台账关联，缺列「—」；E3 前 reset_time 口径未校准 |
| 坐席池 · 冻结 | `GET /admin/v1/scheduling/state?state=frozen` + `/identities` 的 tos_frozen | 部分 | 凭据卷/Google 会话后端永不暴露，恒「—」；触发时间/原因从 events 关联 |
| 坐席池 · 生命周期 | `GET /admin/v1/scheduling/events?identity_id=` + 台账身份聚合 | 部分 | 周期消耗/时长依赖 complete-ledger-pipeline；全量 CD 截止分布聚合端点缺，禁止用首页 200 条伪造总体信号 |
| 策略 · 当前策略 | `GET /admin/v1/scheduling/policy` | 就绪 | policy_data 为自由 JSON，已消费键仅 `classification`、`dispatch`（identity-service.ts:92）；其余键只读展示 |
| 策略 · 编辑 | `PATCH /admin/v1/scheduling/policy` | 就绪 | 无乐观锁版本入参，保存后以响应 version 为准 |
| 策略 · 固定参照表 | 无（页内常量） | 常量 | 轮换/常驻参数、三叠加判据、429 分类、冷却规则、E3 决策是方法论文档，不是服务端策略行 |
| 策略 · 派单理由 | `GET /admin/v1/scheduling/events?kind=<派单 kind>` | 部分 | 派单 kind 词汇与 details 打分形状需联调核对；无匹配时显示空态 |
| 容量 · 控制卡 | `GET /admin/v1/capacity` 的 config + snapshot | 就绪 | 硬上限/步长/冷却以 config 十五字段为准，禁止继续显示 mock 常量 200/60 |
| 容量 · 应用目标 | `PATCH /admin/v1/capacity/config` | 就绪 | auto 被 400 拒绝（E4/E7），前端门控 + 错误回显 |
| 容量 · 建议条 | `GET /admin/v1/capacity/recommendations` | 就绪 | 建议是规则输出，不是精确预测 |
| 容量 · 压力/SLA 卡 | capacity snapshot 可得字段 | 部分 | TTFT、缓存占比、重建率、周转率缺（complete-capacity-runtime E7、add-observability-stack） |
| 容量 · 日池统计 | 台账 daily 聚合 + config.daily_pool | 部分 | E8 口径未定 |
| 容量 · 调整判定表 | 无（页内常量，标注阈值初值待 E4/E7） | 常量 | 两模式一致 |
| 容量 · 排空表 | `GET /admin/v1/capacity/drain` | 部分 | identity 行无 inflight/sticky；取消端点缺（complete-capacity-runtime） |
| 容量 · 排空提交 | `POST /admin/v1/capacity/drain` | 就绪 | 两段式确认；reason 必填 |
| 容量 · 变更记录 | `GET /admin/v1/capacity/events` | 就绪 | 服务端分页 |
| 容量 · Pod 扩容申请 | `POST /admin/v1/capacity/pod-scale-events` | 就绪 | 仅留痕，UI 必须写明不真实扩容 |
| 告警 · 熔断横幅 | scheduling events 三 kind 重建 | 部分 | 直接状态 GET 缺（add-seat-pool-scheduling 收尾或 complete-capacity-runtime） |
| 告警 · 恢复通道 | `POST /admin/v1/scheduling/breakers/:scope/restore` | 就绪 | 两段式确认 |
| 告警 · 事件流 | `GET /admin/v1/scheduling/events` | 就绪 | 服务端分页；ASC 排序，流视图在页内反序或按页展示 |
| 告警 · 403 四分类表 | 无（页内常量） | 常量 | 本周次数无来源，显示「—」 |
| 告警 · 规则/通知区 | 无 | 缺口 | add-observability-stack；live 显示 MissingDataSource |
| 告警 · 可观测 SLO 卡 | 无（metrics 端点未接） | 缺口 | add-observability-stack；live 块级占位 |

## 3. mock/live 同构策略

### 3.1 沿用数据集模式，不新造框架

- 在 `api/ledger-data.ts` 同款位置（或新建 `api/console-data.ts`，实现时二选一，保持 `useDataset` 复用）登记新数据集键：`pool:state`、`pool:identities`、`pool:daily`、`policy:record`、`policy:events`、`capacity:summary`、`capacity:recommendations`、`capacity:drains`、`capacity:events`、`alerts:events`、`alerts:breaker`。
- 每个键提供 `loadX(query)`：live 调对应客户端；mock 走 `getMockLoader(key)`，由各页 `data.ts` 在导入时注册模拟器。模拟器 MUST 在 fixtures 上实现与服务端相同的过滤、`limit/offset` 切片、`total` 计数与空结果，对齐 `ledger-mock.ts` 既有做法。
- 页面组件只依赖投影后的行类型与 `useDataset` 状态（loading/ready/error），不出现 `if (mode==='live')` 分叉；需要区分的只有「块级占位」：当某块在 live 下无数据源时，由 live 投影层返回显式 `missing` 标记或页面渲染 `MissingDataSource`，mock 模式仍由 fixtures 供数。该区分通过数据状态表达，而不是组件读环境变量。
- 整页 mock 类型（如 `PoolData`）保留为 mock 组合根：`data.ts` 的整页 loader 内部改为调用各数据集模拟器聚合，避免一次性重写全部测试；新增服务端分页块直接用数据集键。

### 3.2 投影与守卫

- 新增 `api/live-scheduling.ts`、`api/live-capacity.ts`（命名实现时可调整）承担 snake_case DTO → camelCase 行类型转换，字段白名单与路由 DTO 一一对应；枚举用 `expectOneOf` 与 contracts 七态对齐，未知枚举按协议错误处理，不静默渲染。
- 时间字段在投影层保留原始 ISO，展示层统一走时间工具（见 5.3），投影不预先切成字符串片段。
- `data_quality`、`blocked_by` 等服务端注记必须进入视图模型，页面以角标/说明呈现「桩数据」「估算」，防止把诚实桩误读为线上实测。

## 4. 各页交互设计要点

### 4.1 总览

- 顶部运行形态图的数字改由 snapshot 的 `state_counts` 与 `reserve/actual_active/slot_capacity` 驱动；日池两个节点无可靠源时显示「—」并给 title 说明 E8。
- 关键数字卡按可得字段渲染；「当日消耗估算」卡缺源时卡内显示「数据源未提供」而非沿用 fixtures 的美元数。
- 预测区：recommendations 的每个 item 渲染为建议条（action 中文映射、reason、blocked_by 未通过项），区域标题旁固定「估算 · 待 E4/E7 校准」徽标；原 14 格 forecast 图在 live 下替换为 `MissingDataSource`（title「逐日储备消耗序列」，source 注明 complete-capacity-runtime）。
- Pod 表 live 只填 pod/slots，其余列「—」；准入 E1-E7 表保持页内常量。

### 4.2 坐席池

- 在岗子视图的状态 chip 与服务端 `state` 查询一一对应：全部=不带 state；忙=`busy`；暖空闲=`warm_idle`；冷=`cold`；限速冷却=`rate_limited`。chip 计数在服务端模式下不做全量计数（端点无 count 分组），显示当前页/总数或去掉小计数，禁止用当前页行数冒充全量计数。
- 通用分页器切服务端模式：页码/页长变化 → 新 query → `loadPoolState`；`total` 取响应字段；空结果显示空态（「当前筛选下无身份」+ 清除筛选）。
- 储备子视图的搜索框：`/identities` 无查询参数，live 下明确两种实现选一并在 design 落地时固定：对已取回全量列表做客户端过滤并标注「仅过滤已加载 N 条」，或禁用搜索并提示后端分页缺口。倾向后者配合 `/identities` 全量加载（身份量级可接受时）做前端过滤，但 MUST 显示过滤口径说明，不得冒充服务端搜索。
- 日池表复用 `loadIdentityUsage({ kinds: ['daily'] })`，行映射 identityId/attemptsCount/queryCount/status429Count；`used/cap` 口径在 E8 前标注估算。
- 生命周期的 CD 分布表与「按项目算信号」框在 live 下整体显示 `MissingDataSource`（全量聚合端点缺），不得用 `limit=200` 的首屏数据计算「118 个全部同一时刻」这类总体结论。
- 行内动作按钮：当前没有对应的「提前换/解除冷却/批量操作」端点，live 下一律 `disabled` + title「调度动作端点未提供」；身份 PATCH 能支撑的「解锁/停用」语义需在联调确认字段含义后再启用（`enabled`/`tosFrozen` 不可混用，TOS 冻结按设计不恢复身份）。

### 4.3 调度策略

- 页面上部「当前策略」卡接 policy 端点：`null` 时显示「服务端尚未写入策略（policy=null）」空态；有值时展示 version、updated_by、updated_at（本地时区）与已知键 classification/dispatch 的结构化只读视图，其余键放入只读 JSON `<pre>`。
- 编辑：admin 可见「编辑 policyData」JSON 文本域（或对已映射键的表单，二选一，实现时优先 JSON 编辑器，因为服务端 schema 就是自由 record），保存时 `PATCH { policyData: parsed }`；校验必须是非空 JSON 对象，否则前端拦截；保存中按钮 disabled；成功后用响应整体替换并退出编辑态。ops 与 mock-ops 下编辑入口隐藏或禁用。
- 四组参数 KV 表、三叠加判据卡、429 表、冷却规则、E3 决策表全部抽为页内常量模块（如 `policyReference.ts`），mock 与 live 渲染同一份；这些是设计方法论文案，`PolicyData` mock 类型中对应字段迁移为常量，避免 live 投影被迫编造 rotationParams。
- 派单理由表接 events；联调先确认真实 kind（候选 `dispatch_finished`），无数据时走空态。

### 4.4 容量与弹性

- 控制卡四个输入：activeTarget 可编辑（admin），hardCap/hourlyLoginLimit/stepAndCooldown 只读，值全部来自 config；config 为 null（未初始化）时整卡显示「容量配置未初始化」空态，不回退 mock 数字。
- 「应用激活目标」：本地校验为整数且不超过 `max_active_identities` 等 config 上限（前端先拦，服务端 400 再兜底显示 reason）；请求中 disabled；成功后刷新 summary。
- auto 分段按钮恒 disabled（E4/E7 完成前），title 与行内说明展示后端门控原因；若未来后端放开，以 `/capacity` 或配置中的模式能力位为准启用，不硬编码日期。
- 建议条：有 item 时显示 action/reason/blocked_by；`hold` 显示 stop_conditions；无 items（off/未初始化）显示「暂无建议」。「采纳并调到 N」只在 item 为 raise_active_target 且带 suggested_step 时出现，点击等于把目标填入输入框（仍需点「应用」并确认），不直接发写请求，避免一键误操作。
- 排空：表接 GET drain；「新建排空」用行内/表单选择 identity 或 pod + reason，提交按钮走两段式（首次「排空」→「确认排空」+「取消」，5 秒无操作复位，复用 `REVOKE_CONFIRM_RESET_MS` 模式）；POST 成功（202）后刷新 drain 列表。「取消排空」按钮在取消端点缺失期间恒 disabled，title「后端尚未提供取消排空端点（承接 complete-capacity-runtime）」；列表无 `draining` 行时同样禁用。
- 变更记录服务端分页；「提交 Pod 扩容申请」弹内联 reason 输入，POST pod-scale-events，按钮文案旁注明「只登记扩容事件，不改变 Pod 副本」。

### 4.5 告警与熔断

- 熔断重建规则：分别取（或一次取最近 200 条）kind ∈ {`pool_breaked`,`channel_frozen`,`channel_restored`} 的事件，按 `event_id`（bigserial，等价时间序）取每个 scope 的最后一条；最后一条是 freeze 类则横幅展示熔断态，是 restored 或无事件则显示「无熔断」。若事件量超过单页，取数策略为以 `limit=1` 先读 total 再取末页（两次请求/kind），或在后端补状态端点后替换；该限制在代码注释与测试中固定。
- 恢复按钮 scope 取当前横幅事件的 scope（pool 或 `channel:channel2`，fallback `channel:channel2`），两段式确认后 POST restore，成功后重新拉取 events。
- 事件流表服务端分页；级别映射：`pool_breaked/channel_frozen` → crit；`quota_exhausted/rate_limited_cooldown/dispatch_unavailable/drain_timeout` → warn；其余 → info。动作文本优先取 `details` 中的处置字段，缺则「—」。
- 规则区与 SLO 卡：live 下渲染 `MissingDataSource`（title 分别为「告警规则与通知」「可观测 SLO 指标」，source 写「Alertmanager/Prometheus（add-observability-stack）」）；403 四分类常量卡保留，周计数列在 live 下显示「—」。mock 模式继续渲染 ALERTS.fixtures，保证原型评审不丢。

## 5. 前端卫生设计

### 5.1 请求超时与卸载取消

- `bearerJsonRequest` 的 options 增加 `timeoutMs?: number`（默认 `DEFAULT_REQUEST_TIMEOUT_MS = 15_000`）与 `signal?: AbortSignal`。
- 内部建 `AbortController`：`setTimeout` 到点调用 `controller.abort(new DOMException('request timeout','TimeoutError'))`；外部 signal abort 时监听并转发 abort；请求结束 `clearTimeout` 并移除监听。优先用 `AbortSignal.any([external, timeoutSignal])`（目标浏览器与 Node 22 支持），若 tsc lib 不满足则手写组合，实现时以 typecheck 为准。
- 错误分类：外部 signal 触发的 abort 原样抛出 `AbortError`，调用方（卸载流程）静默；超时 abort 包成 `AdminNetworkError` 或新增 `AdminRequestTimeoutError`，`describeAdminError` 输出「请求超时（15 秒），请检查网络或稍后重试」。超时 MUST NOT 触发 401 凭证清除与会话降级。
- `usePageData`、`useDataset` 内部为每次 effect 建 controller，cleanup 调 `abort()`，并把 signal 透传到 `loadX → client → bearerJsonRequest`；mock loader 不收 signal 也可，cleanup 的 `alive=false` 已保证不写状态。
- `adapter-client.ts` 的裸 `fetch`（健康探测与模型请求）同步加超时，健康探测超时语义保持「降级占位」而非整页错误。

### 5.2 Content-Security-Policy

现状核对（2026-12-28）：

- `web/console/index.html` 无任何 CSP `<meta>`。
- 仓库内唯一 nginx 配置是 `deploy/k8s/web-console.yaml` 的 ConfigMap `web-console-nginx-conf/default.conf`（SPA try_files + `/admin/v1/`、`/ledger/v1/`、`/adapter/` 反代）；`deploy/docker/web-console.Dockerfile` 只 COPY 静态产物，镜像内无 conf。

方案（响应头为唯一生效点，不加 meta）：

- 在 ConfigMap 的 `server` 块加：
  `add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" always;`
- 各指令理由：`connect-src 'self'` 覆盖三条同源反代；React 大量使用内联 `style={{...}}` 属性，CSSOM 要求 `style-src 'unsafe-inline'`；`img/font data:` 兼容原型内联资源；`frame-ancestors 'none'` 替代 X-Frame-Options 点击劫持防护。
- 生产构建的 `dist/index.html` 预期只有外置 `<script type="module" src="/assets/...">`（Vite 7 的 modulepreload polyfill 打入入口 chunk，不是 HTML 内联脚本），因此 `script-src 'self'` 可用。实施 task 4.3 必须构建后 grep `dist/index.html` 验证；若出现内联 `<script>`，按其内容计算 `sha256-<base64>` 追加进 `script-src`（polyfill 内容随 Vite 版本固定，升级 Vite 时重新计算）；若 hash 方案不可接受，改用 nginx `set $csp_nonce $request_id;` + `sub_filter` 给 HTML script 标签加 nonce 的方案，design 在实施时二选一并在验证报告记录。MUST NOT 用 `'unsafe-inline'` 放开脚本。
- 同步新增 `deploy/docker/web-console.nginx.conf`（复制 ConfigMap 的 server 段并含同一 add_header），Dockerfile 增加 COPY 到 `/etc/nginx/conf.d/default.conf`，并在 `deploy/docker/web-console.Dockerfile.dockerignore` 白名单追加该 conf 路径（现有 `**` 全排除，不追加 COPY 会失败），让本地 `docker run` 与 k8s 同策略；k8s 挂载 ConfigMap 会覆盖镜像内文件，两处内容需在同一 change 保持一致，测试以 ConfigMap 为部署准绳。
- Vite dev server 不设置该头（头只在 nginx conf），避免 HMR 的 eval/ws 需求被 CSP 阻断；本地 preview 若用 vite preview 则无 CSP，CSP 真机验证以 nginx/preview 容器为准（task 4.6 DEFERRED 项）。

### 5.3 时区

- 新增 `web/console/src/api/time-format.ts`：
  - `formatLocalClock(iso, timeZone?)` → `HH:mm:ss`；
  - `formatLocalDateTime(iso, timeZone?)` → `YYYY-MM-DD HH:mm`；
  - 内部统一用 `Intl.DateTimeFormat('zh-CN', { timeZone, hour12:false, ... })`，`timeZone` 缺省取浏览器本地；无效日期回退原字符串。
- 替换 `pages/ledger/LedgerPage.tsx:32-35` 与 `pages/requests/RequestsPage.tsx:24-26` 的 `iso.slice(11,19)`；时间单元格包 `<span title={iso}>`，悬停可见原始 ISO（即原始 UTC 时刻）。
- `api/live-callers.ts:44-56` 的 `formatAdminTime` 改为复用 `formatLocalDateTime` 并保留导出，减少重复实现。
- 单测通过注入固定 `timeZone`（`UTC`、`Asia/Shanghai`、`America/Los_Angeles`）断言偏移，不依赖运行机器 TZ；测试不断言旧的 UTC 字面量。

### 5.4 禁用与两段式确认矩阵

统一规则（组件内 pending state 或抽 `useAsyncAction`）：

| 控件 | admin + 条件满足 | ops | 数据/状态不满足 | 请求 pending |
| --- | --- | --- | --- | --- |
| 容量「应用激活目标」 | 可点（脏且合法） | 禁用 | 目标非法/等于现值禁用 | disabled + 文案「提交中…」 |
| 容量 auto 分段 | 恒禁用（E4/E7 门控，含 title 原因） | 同 | 同 | 同 |
| 容量「提交 Pod 扩容申请」 | reason 非空可点 | 禁用 | reason 空禁用 | disabled |
| 容量「排空/确认排空」 | 两段式后可提交 | 禁用 | 目标/reason 缺失禁用 | 确认按钮 disabled |
| 容量「取消排空」 | 恒禁用（无端点，title 指向承接 change） | 禁用 | 无 draining 行禁用 | — |
| 告警「恢复通道」 | 两段式，仅 active 熔断时可点 | 禁用 | 无 active 熔断禁用 | disabled |
| 坐席池行内/批量写按钮 | 无端点期间恒禁用 + title | 禁用 | 未选行等 | 未来接线后统一 pending |
| 策略「保存」 | 脏且 JSON 合法可点 | 禁用/隐藏 | 未改/非法禁用 | disabled |

两段式视觉与计时复用 `KeyTables.tsx:26` 的 `REVOKE_CONFIRM_RESET_MS = 5000` 模式：第一次点击只进入 armed 态（按钮变「确认 X」并出现「取消」），第二次点击才发请求；5 秒无操作或请求完成后复位。

### 5.5 fake 后端与投影比对

- `testing/fakeAdminApi.ts` 目前只模拟 callers/audit（410/496 行），新增 scheduling/capacity 全部端点的内存实现：identities 种子（覆盖七态）、state 的 filter/limit/offset/total、events 追加与查询、policy 版本自增、capacity summary/config（含 auto 400 `invalid_capacity_params`）、recommendations、drain 提交/列表、capacity events、breaker restore 追加 restored 事件。鉴权与 `ADMIN_TOKEN/OPS_TOKEN` 规则保持与现有 fake 一致。
- 每个新 live mapper 至少一条投影测试：喂 fake DTO → 断言 camelCase 行类型与枚举；并加「坏字段」用例（缺必填、state 越界）断言协议错误。
- 复核 `fakeLedgerApi.ts`（748 行）与 `fakeAdapterApi.ts`（165 行）：对照 `ledger-client.ts`、`adapter-client.ts` 的查询参数与投影列，把缺的投影/筛选测试补进 `LedgerPage.live.test.tsx`、`RequestsPage.live.test.tsx`、`ChannelsPage.live.test.tsx` 或新增 `*.projection.test.ts`。
- mock 内任何时间比较统一 `Date.parse` 后比数值；若发现字符串比较 ISO 切片（如 `remaining` 文本匹配 `/^\d{1,3}m/` 属展示正则，不是时间先后比较，保留），在 task 3.6 记录并修正真正的先后比较点。

## 6. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 后端 DTO 字段漂移（scheduling/capacity 不在 OpenAPI） | live 投影缺字段或类型错 | 投影白名单 + 守卫 + fake DTO 与路由源码逐字段比对测试；联调阶段以真实服务响应校准；tasks 1.6 列 OpenAPI 回填建议（归后端 change） |
| `policy_data` 自由 JSON 无 schema | 编辑可能破坏 classification/dispatch | 只做整对象 JSON 编辑与非空对象校验，不做深表单；保存后以响应为准；已知键只读结构化展示 |
| events 升序且无 order 参数 | 熔断重建取「最新」需翻页 | bigserial 单调，按 event_id 取末页；limit=1 读 total 再取末页；注释固定，后端补状态端点后替换 |
| `/identities` 无分页 | 储备量大时首屏重 | 全量加载 + 明确过滤口径；分页缺口列入后端任务；若联调超阈值，储备子视图先改为服务端 state?state=reserve（state 端点有分页）投影精简列 |
| 桩指标被误读为真实 SLO | 误导容量决策 | data_quality 注记透传到 UI；TTFT/缓存/重建率缺源显示占位；预测恒带估算标识 |
| CSP 破坏构建产物或 nginx 反代 | 白屏/接口失败 | 构建后检查内联脚本；hash/nonce 兜底；CSP 只在 nginx 生效，dev 不加；本地验证收窄为 nginx/ConfigMap 文本核对 + `dist/index.html` 内联脚本 grep + 构建通过（不跑容器，vite preview 不下发 CSP）；容器内浏览器 CSP 验证并入 tasks 4.6 的 DEFERRED 项 |
| 时区改动破坏既有测试 | CI 红 | 工具可注入时区；测试改用固定时区与 Date 计算期望值；不再断言 UTC 切片文本 |
| 与 complete-ledger-pipeline 交叉改 contracts 生成类型 | 合并冲突 | rebase 后以重新生成产物为准；投影测试作为对齐安全网；本 change 不手改 contracts 产物 |
| 五页测试量大，一次落地风险高 | 评审困难 | tasks 按「API 层 → 逐页（每页独立任务组）→ 卫生 → 验收」拆分，每页可独立勾选与回归 |

## 7. 测试与验收策略

- 单元/组件：时间工具、transport 超时/abort、投影 mapper、禁用与两段式交互、分页/空态。
- 页面 live：新增 `OverviewPage.live.test.tsx`、`PoolPage.live.test.tsx`、`PolicyPage.live.test.tsx`、`CapacityPage.live.test.tsx`、`AlertsPage.live.test.tsx`，模式对齐 `ChannelsPage.live.test.tsx`（stubEnv live + installFakeAdminApi + userEvent）。
- 同构：同一组筛选/翻页操作分别跑 mock 与 fake live，断言行 id 集合、total、空态语义一致。
- 安全回归：`src/security/security.test.tsx`、CallersPage/KeyTables 既有测试、401 清凭证、ops 降级、一次性 key 不回归。
- 命令：`npm run typecheck --workspace @jupiter/console`、`npm run test --workspace @jupiter/console`、`npm run build --workspace @jupiter/console`，最后根 `scripts/verify-all.sh`。
- 真机：DEFERRED 九江环境或本地 `vite preview`/docker nginx + 真实 seat-router(3000)/seat-ledger(3100)/assistant-adapter(3300) 联调，重点 CSP 控制台无违规、时区、反代、token 流程；未完成前 tasks 4.6 不勾选，不得声称真机验收。

## 8. 边界

本 change 只产出 openspec 四工件与（批准 apply 后）`web/console/`、`deploy/docker/web-console*`、`deploy/k8s/web-console.yaml` 的前端改动。不新增后端端点、不改 services/、不部署集群、不操作凭据。后端缺口由对应承接 change 交付：`complete-capacity-runtime`（容量运行时指标、预测序列、排空取消）、`add-observability-stack`（告警规则与指标栈）、`complete-ledger-pipeline`（台账/聚合/金额）、`add-seat-pool-scheduling` 剩余 E3/E8 任务（策略参数、日池口径、熔断状态面）。
