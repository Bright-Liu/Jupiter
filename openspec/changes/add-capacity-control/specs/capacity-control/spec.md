## Purpose

把物理槽位、激活身份数和可派并发分开管理，在硬上限与登入速率约束下提供可审计的人工容量调整、扩容建议、安全缩容排空，并为校准后的自动扩缩容保留受控实现。

## ADDED Requirements

### Requirement: 容量模型与实时视图

系统 SHALL 分别展示 `slot_capacity`、`active_target`、实际激活身份数、`dispatchable_concurrency`、`queue_depth`、`dispatch_wait`、`slot_utilization`、储备数量与最近一小时登入数。`slot_utilization` MUST 按在途回合数除以在岗身份并发上限之和计算，不得只用 CPU 代替。

#### Scenario: 有槽位但无可派身份

- **WHEN** 物理槽位充足，但储备耗尽或身份均已达到并发上限
- **THEN** 容量视图明确区分 slot 余量、可激活储备与可派并发，不显示为同一类空闲容量

### Requirement: 硬上限与登入速率

系统 MUST 执行 `max_active_identities` 与 `max_total_slots`：配置 PATCH 与扩容投影越过上限时 MUST 拒绝并返回含上限名的明确原因。`max_identity_turnover` SHALL 由真实排空/变更事件滚动计算并在容量视图给出带口径标识的阈值判定。登入管道未接线期间 `max_new_logins_per_hour` MUST NOT 被声称为已强制执行，`logins_last_hour` 等为带 `login_pipeline_not_wired_stub` 标记的估算桩；管道接入后该上限转为 MUST 强制。

#### Scenario: 超过激活身份上限

- **WHEN** 管理员或自动策略请求把 active_target 调到 max_active_identities 之上
- **THEN** 请求被拒绝或钳制到上限并提示，配置不记录为更高值

#### Scenario: 登入管道未接线时返回诚实桩与数据质量标记

- **WHEN** 登入管道未接线，容量视图或下游消费方读取 `logins_last_hour` 与登入失败率
- **THEN** 系统返回桩值 0/null 并携带 `login_pipeline_not_wired_stub` 数据质量标记，不把桩值解读为真实「零登入」，也不产生基于该上限的强制拒绝

### Requirement: 人工调整与审计

admin SHALL 能修改 active_target、容量模式与限制参数，并提交带原因的 Pod 扩容事件；ops MUST 只读。每次调整 MUST 记录触发指标、前后值、操作者、原因、来源 IP、correlation_id 与受影响身份数。

#### Scenario: 管理员提高 active_target

- **WHEN** admin 在限制内把 active_target 从 10 调到 14 并填写原因
- **THEN** 系统接受变更、返回新值并写审计；调度器随后只按储备与登入能力激活身份

#### Scenario: ops 请求修改

- **WHEN** ops 调用容量写接口
- **THEN** 返回 403，配置不变且不产生成功审计

### Requirement: 有序扩容建议

系统 SHALL 按固定顺序生成建议：先利用已有身份剩余并发；再在持续排队且暖空闲不足时提高 active_target；最后在 active_target 达到 slot_capacity 且压力持续时建议增加 Pod。储备不足、登入失败率升高或上游故障时 MUST 停止扩容建议并告警。

#### Scenario: 现有身份仍有余量

- **WHEN** queue_depth 上升但 dispatchable_concurrency 仍充足
- **THEN** 建议优先派发或提高现有身份利用率，不建议激活新身份或加 Pod

#### Scenario: 储备不足

- **WHEN** 需要提高 active_target 但可登入储备不足或登入失败率超过阈值
- **THEN** 系统停止扩容，说明瓶颈在储备或登入，而不是继续建议加 Pod

### Requirement: 安全缩容与身份排空

系统 SHALL 只允许回收无在途回合且无未过期粘滞绑定的身份。缩容前 MUST 将身份标记为 draining 并停止接新会话；长期有主的会话不得为缩容被换身份。Pod 排空 MUST 停止接收新身份并等待活跃回合，超时只报告未完成项，不得强杀正在输出的进程。

#### Scenario: 身份仍有粘滞绑定

- **WHEN** 某候选身份无在途回合但存在未过期粘滞绑定
- **THEN** 它不被缩容退出，直到绑定过期或按明确的会话重建策略处理

#### Scenario: Pod 排空超时

- **WHEN** 超过排空时限仍有活跃回合或无法漂移的会话
- **THEN** 系统返回未完成清单并告警，不强制终止回合

### Requirement: 自动模式受控

系统 MAY 提供自动调整 active_target 的控制器，但默认 MUST 为 off。auto 模式 MUST 使用连续观察窗口、步长、冷却、硬上限与停止条件；条款熔断、人机验证连发、上游 5xx 激增、配额 429 异常或登入失败率升高时停止扩容，粘滞或缓存指标恶化时停止缩容。

E4/E7 未完成前，生产环境 MUST NOT 启用自动模式；初始阈值 MUST 标记为待校准。Pod 副本不由本服务直接修改。

#### Scenario: 默认关闭

- **WHEN** 新环境未显式配置容量模式
- **THEN** 模式为 off 或 manual，控制器只展示建议，不自动修改 active_target

#### Scenario: 上游故障期间停止扩容

- **WHEN** 上游 5xx 或条款熔断触发，同时 queue_depth 上升
- **THEN** 自动控制器保持当前容量并告警，不继续激活身份

### Requirement: 通道一日池容量视图

系统 SHALL 根据日需求、`daily_cap` 与目标使用率计算通道一活跃身份下限，并与通道二槽位分开展示。公式参数 MUST 可配置；E8 未确认日池口径前，结果 MUST 标注为估算而非上游硬限制。

#### Scenario: 计算日池活跃集合

- **WHEN** 输入日需求 D、daily_cap 与目标使用率 r
- **THEN** 页面和 API 返回 `D ÷ (daily_cap × r)` 的活跃身份下限及输入来源，不把该数值计入 Pod slot_capacity

### Requirement: 容量指标与控制台数据

系统 SHALL 暴露排队、等待、TTFT、利用率、登入、周转、储备、粘滞、会话重建与缓存相关指标，并提供控制台容量页、总览储备预测和调整历史所需的分页数据。指标命名 MUST 遵循 contracts。

#### Scenario: 回看一次扩容

- **WHEN** 管理员打开某次容量调整事件
- **THEN** 可看到调整前后值、触发指标、步长、操作者或策略版本与受影响身份数，能解释为何调整
