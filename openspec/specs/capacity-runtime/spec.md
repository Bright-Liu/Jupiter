# capacity-runtime Specification

## Purpose
收口容量管控运行时的接线尾部与正确性缺口：让并发配置更新被行锁串行化，让排空任务具备活跃去重与可审计的取消终态，让排空过滤真正进入派发候选链且不迁移在途会话，让容量指标周期上报并可从 `/metrics` 观测，同时明确四条硬上限的真实执行点与估算/桩数据的诚实边界，并为控制台 change 稳定容量管理契约。

## Requirements

### Requirement: 配置更新行锁串行化

系统 SHALL 在同一数据库事务内完成容量配置的读取、上限校验、upsert、审计与事件写入。事务首读 MUST 为 `SELECT ... FROM capacity_config WHERE config_key='global' FOR UPDATE`，使并发 PATCH 串行化；两个并发请求 MUST NOT 基于同一旧配置版本分别通过上限校验后写入。空表首次写入由 `INSERT ... ON CONFLICT` 的唯一冲突串行；锁内任一步校验失败 MUST ROLLBACK，且不留审计或事件。

#### Scenario: 并发 PATCH 被行锁串行

- **WHEN** 两个 admin 请求并发 PATCH 同一 global 容量配置，且交错让其中一个请求的目标值越过 merged 上限
- **THEN** 后取得行锁的事务基于先提交的新值重新校验，越界请求收到 400 `invalid_capacity_params`，配置不发生丢失更新，审计与事件只记录成功提交

#### Scenario: 校验失败零写入

- **WHEN** 持锁事务内的上限校验或写入前任一步抛出错误
- **THEN** 事务 ROLLBACK，`capacity_config`、`admin_audit` 与 `scheduling_events` 均无该请求的部分写入，连接被释放回池

### Requirement: 活跃排空任务去重

同一 `(scope, target_id)` 已存在 `status='draining'` 的排空任务时，系统 MUST 拒绝新的排空提交并返回 409 `drain_conflict`（管理面带外错误码），错误响应 SHALL 携带活跃任务标识 `active_drain_id`，且 MUST NOT 创建新 drain 行、审计行或事件。数据库 MUST 以 partial unique index `(scope, target_id) WHERE status='draining'` 兜底并发插入；插入命中该唯一冲突时 MUST 映射为同一个 409 错误码。

#### Scenario: 重复提交同一身份排空

- **WHEN** 某身份已有一个 draining 状态的 identity 排空任务，admin 再次 POST `/admin/v1/capacity/drain` 提交同一 `identityId`
- **THEN** 返回 409 `drain_conflict` 且响应含 `active_drain_id`，不产生第二条 draining 任务，也不写审计行与 `drain_requested` 事件

#### Scenario: 并发双提交仅一个活跃任务

- **WHEN** 两个并发请求为同一 Pod 提交排空且事务前预检均未命中活跃行
- **THEN** partial unique index 使其中一个插入失败并映射为 409 `drain_conflict`，最终该 target 至多存在一条 draining 任务，成功方的审计与事件完整

### Requirement: 排空取消与取消终态

系统 SHALL 提供 admin only 的 `POST /admin/v1/capacity/drain/:drainId/cancel` 动作。取消 draining 任务 MUST 以带 `status='draining'` 守卫的条件 UPDATE 把状态置为 `cancelled`、写入 `finished_at`、审计行与 `drain_cancelled` 事件；取消后该目标 MUST 从下一次候选排除集合释放。重复取消已 cancelled 的任务 SHALL 幂等返回原记录且零写入；取消 completed/timeout 任务 MUST 返回 409 `drain_conflict`；未知 drain id MUST 返回 404 `drain_not_found`，ops 调用 MUST 返回 403 `admin_forbidden`。

#### Scenario: 取消等待中的身份排空

- **WHEN** admin 对一个 `status=draining` 的身份排空任务调用 cancel
- **THEN** 返回 200 与 `status=cancelled` 的 drain，任务行写 `finished_at`，审计与 `drain_cancelled` 事件落库；该身份在下一次派发选择中不再因排空被排除，且 cancel 不修改其 PG enabled 与 Redis 状态

#### Scenario: 取消已终结任务被拒与重复取消幂等

- **WHEN** 对 `status=completed` 或 `timeout` 的 drain 调用 cancel
- **THEN** 返回 409 `drain_conflict` 且 reason 指明当前终态，不产生新审计或事件；对已 `cancelled` 的任务再次 cancel 返回同一记录且无额外写入

### Requirement: 排空候选排除与在途会话保护

派发候选链 SHALL 以 `DrainExclusionSelector` 包裹既有 `CandidateSelector`：活跃 identity 排空的目标身份，以及活跃 pod 排空目标 Pod 上的身份，MUST 从新会话候选中移除并进入 excluded（reason 固定为 `draining`）。该过滤 MUST NOT 中断或迁移已在途回合；`draining` MUST NOT 进入粘滞重绑定白名单，绑定到被排除身份的会话保留原绑定且本轮不调用上游。开关 `CAPACITY_DRAIN_GATE_ENABLED=false` 时 SHALL 回退为未包装的原选择链且不产生额外名单读取。

#### Scenario: draining 身份与 Pod 不接新会话

- **WHEN** 选择器执行 select，且某候选身份存在活跃 identity 排空，或其 `state.pod` 命中某个活跃 pod 排空目标
- **THEN** 该身份不出现在 candidates，而在 excluded 中带 `reason=draining`，其余候选的相对顺序与内层选择结果保持一致

#### Scenario: 在途回合与粘滞绑定不迁移

- **WHEN** 某粘滞会话的绑定身份在排空期间被排除，且该身份上已有在途回合
- **THEN** 在途回合继续执行至结束并正常释放租约；该会话的新回合不调用 seat-agent、不产生重绑定事件，原粘滞绑定保留；排空仍以在途回合与未过期粘滞清零为完成条件

### Requirement: 容量指标周期上报

seat-router SHALL 在进程内构造唯一 `CapacityMetrics` 并注册到 `ServiceMetrics.registry`，使四个已在 contracts 登记的指标（`jupiter_slot_capacity`、`jupiter_active_target`、`jupiter_queue_depth`、`jupiter_slot_utilization`）与 `/metrics` 同口输出。系统 SHALL 按 `CAPACITY_METRICS_INTERVAL_MS`（缺省 60000ms）周期采集容量快照并全量 observe；单次采集失败 MUST 被捕获并记录 warn 日志，MUST NOT 崩溃进程或阻断 HTTP 服务；周期定时器 SHALL 可显式停止并纳入优雅停机序列。

#### Scenario: 周期观测后 /metrics 含容量序列

- **WHEN** reporter 对一份固定快照执行一次 tick 后抓取 `/metrics`
- **THEN** 响应文本包含四个 `jupiter_` 容量指标名，`jupiter_slot_capacity` 带 `pod` 标签且值与快照一致，配置未初始化时 `jupiter_active_target` 序列为 0 而非旧值

#### Scenario: 采集失败不影响服务与停机

- **WHEN** 周期 tick 的快照读取 reject，随后进程进入优雅停机
- **THEN** 错误被吞掉并产生一条 warn 日志，HTTP 服务与后续 tick 不受影响；停机调用 stop 后定时器清理，不再产生新的采集或数据库读取

### Requirement: 硬上限执行与估算数据诚实性

系统 MUST 对 `max_active_identities` 与 `max_total_slots` 执行真实拦截：配置 PATCH 越界与 Pod 扩容事件的槽位投影越界 MUST 返回含上限名的 400。`max_identity_turnover_percent` SHALL 基于真实的 completed 身份排空行滚动一小时计数，并在容量视图给出带 `basis` 与 `enforced=false` 标识的阈值评估；排空提交响应可附周转警告但 MUST NOT 阻断安全排空。登入管道缺失期间 `max_new_logins_per_hour` MUST NOT 被声称为已强制执行；登入与排队读数 MUST 保持桩值并携带 `data_quality` 标记，任何 API 或页面 MUST NOT 把桩值呈现为真实测量。

#### Scenario: 槽位上限在配置与扩容投影两处拦截

- **WHEN** PATCH 把 `maxTotalSlots` 调到低于 `SLOT_CAPACITY_PODS` 声明的槽位总和，或 pod-scale-events 携带的 `slots` 使投影槽位总和超过 `maxTotalSlots`
- **THEN** 请求被 400 `invalid_capacity_params` 拒绝且 reason 含 `max_total_slots`，配置、审计与事件均无越界写入；未携带 `slots` 的 pod-scale-events 维持既有只留痕行为

#### Scenario: 登入桩携带数据质量标记

- **WHEN** 管理员调用 `GET /admin/v1/capacity` 且登入管道未接线
- **THEN** `logins_last_hour=0`、`login_failure_rate=null` 与 `data_quality.logins='login_pipeline_not_wired_stub'` 同时返回，该字段在契约与控制台呈现为未接入的估算占位，而不是真实零登入

#### Scenario: 周转评估来自真实排空计数

- **WHEN** 近一小时存在 completed 的 identity 排空任务且管理员读取容量总览
- **THEN** `turnover.turns_last_hour` 等于按 `scope='identity'`、`status='completed'` 与 `finished_at` 窗口统计的行数，`threshold` 按 `active_target × max_identity_turnover_percent / 100` 计算，响应显式带 `enforced=false` 与计数口径 `basis`

### Requirement: 容量管理契约稳定与控制台对接

容量管理 API 既有七端点（GET 容量快照、GET 建议、PATCH 配置、POST 与 GET 排空、GET 事件、POST pod-scale-events）的路径、方法与既有响应字段 MUST 保持向后兼容；新增 cancel 动作、`cancelled` 状态、`turnover` 评估块、`limit_warnings` 与 pod-scale 可选 `slots` MUST 均为加法变更，并 SHALL 同步进 OpenAPI 契约与双向一致性测试。本 change MUST NOT 修改 `web/` 目录代码；控制台容量页 live 接线由 complete-console-operations 承接，合并前 SHALL 完成一次只核对 OpenAPI 与 TypeScript 类型的联调检查并记录差异。

#### Scenario: OpenAPI 与路由双向一致

- **WHEN** 运行 `shared/contracts` 的管理容量 API 一致性测试
- **THEN** `capacity-api.yaml` 的每个路径×方法都在 `capacity-routes.ts` 注册，反之亦然；各响应的 `x-error-codes` 与容量源码中实际抛出的管理面错误码集合一致，且 `drain_conflict` 被标为 409 管理面带外码

#### Scenario: 控制台依据稳定加法契约对接

- **WHEN** complete-console-operations 依据 `capacity-api.yaml` 与 `web/console/src/api/types.ts` 既有类型核对容量页数据
- **THEN** 原七端点 DTO 无破坏式变更，`data_quality` 三个注记字符串逐字保留，所有新能力以可选或追加字段提供；联调差异清单记录在案，且本 change 工作树中 `web/` 零改动
