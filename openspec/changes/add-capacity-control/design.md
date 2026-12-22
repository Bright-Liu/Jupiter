## Context

生产设计篇 §8.3 与 ADR-009 已定容量模型：物理槽位由 Pod 资源决定，`active_target` 是实际激活身份数，二者分开。扩容顺序是先提高已有身份并发利用率，再激活储备，最后增加 Pod。缩容先 draining，不能为了容量指标迁移活跃会话。

试点初期是人工模式。E4 校准单身份并发与限速边界，E7 建立会话键准确率和缓存基线；在此之前自动规则的数值只是起始配置，不是验证结论。

## Goals / Non-Goals

**Goals:**

- 运维能看清「总槽位、激活身份、可派并发、排队、储备、登入速度」并安全调整 active_target。
- 每次容量调整可回看触发指标、前后值、操作人或策略版本。
- 扩容建议遵守三步顺序与硬限制，不在上游故障时盲目加身份。
- 缩容不破坏在途回合与粘滞会话。

**Non-Goals:**

- 不直接调用 Kubernetes API 修改 Deployment/HPA；Pod 扩容以事件/建议交给 SRE 与编排平台。
- 不决定具体 Pod CPU/内存规格与集群网络。
- 不绕过登入速率上限批量上号。

## Decisions

### D1: 容量状态来源

- `slot_capacity`：部署配置与 agy-runtime 上报的每 Pod 可用槽位之和。
- `active_target`：持久化配置，受三个上限约束。
- 实际 active 数：scheduling 状态中冷、暖空闲、忙、限速冷却身份之和。
- `dispatchable_concurrency`：未冷却、未用完、未达模型/身份并发上限的剩余可派回合数，由 scheduling 实时计算。
- `queue_depth` 与 `dispatch_wait`：已通过 caller 准入、等待身份容量的新会话队列。
- 储备与登入：身份登记中的可登入储备数、最近一小时登入数、登入/预热失败率。

### D2: 配置与审计

新增容量配置表或等效持久记录，保存 `active_target`、三个硬上限、步长、评估间隔、冷却时间、模式（off/manual/auto）和策略版本。每次人工或自动调整写审计：时间、触发指标快照、前后 active_target、建议/实际步长、操作人或策略版本、原因、受影响身份数。

### D3: 人工模式与建议

- `off`：只展示指标，不生成调整建议。
- `manual`：生成建议与理由，管理员确认后执行 active_target 调整；Pod 扩容只生成 SRE 事件。
- `auto`：只自动调整 active_target，默认关闭，需显式配置开启；Pod 副本仍由 HPA/SRE 处理。

建议算法固定顺序：

1. 先检查现有身份是否还有可派并发；有则建议优先利用，不激活新身份。
2. 现有身份接近上限、暖空闲不足且持续排队时，建议提高 active_target。
3. active_target 达到 slot_capacity 且压力持续时，建议增加 Pod。
4. 储备不足、登入失败率升高或触发停止条件时，不建议扩容并告警。

### D4: 安全缩容与排空

身份退出候选必须同时满足：无在途回合、无未过期粘滞绑定、非条款/认证处理中。先标记 draining，停止接新会话；等待回合结束与绑定过期后退出。长期有主的会话不能为了缩容被换身份。

Pod 排空是独立动作：停止向该 Pod 分配新身份，允许无会话身份退出；有粘滞绑定的身份优先漂移且保持会话归属，无法漂移时等待，超时只告警不强杀。

### D5: 自动模式限制

自动规则使用 §8.3 的初始阈值，但实现必须参数化：

- 扩容：连续 3 分钟 queue_depth > 0 或 dispatch_wait p95 > 5 秒，且可派余量不足；步长不超过 `min(4, 10% × active_target)`，两次至少间隔 5 分钟。
- 缩容：连续 20 分钟 utilization < 30%、queue_depth=0、TTFT 正常且暖空闲过高；每次不超过 `min(2, 5% × active_target)`，两次至少间隔 30 分钟。
- 停止扩容：条款熔断、人机验证连发、5xx 激增、配额 429 异常、登入失败率升高。
- 停止缩容：粘滞低于目标、会话重建升高或缓存占比较基线下降超过 5 个百分点；恢复稳定 30 分钟后再评估。

这些数值在 E4/E7 前不得作为已验证 SLO，且 auto 不得在生产默认开启。

### D6: 通道一日池容量视图

通道一不占槽位。活跃身份下限按 `需求 D ÷ (daily_cap × 目标使用率 r)` 计算；D、r 与 daily_cap 的来源和口径在 E8 后校准。本 change 提供公式、输入展示与手动调整建议，不把它套到通道二的 slot_capacity 上。

### D7: API 与控制台

- `GET /admin/v1/capacity`：总览、压力、储备、登入、粘滞与缓存指标。
- `GET /admin/v1/capacity/recommendations`：当前建议与理由。
- `PATCH /admin/v1/capacity/config`：admin 修改模式、active_target 与限制。
- `POST /admin/v1/capacity/drain`：提交身份或 Pod 排空任务。
- `GET /admin/v1/capacity/events`：调整与排空历史。

ops 只读；所有写操作走 foundation 管理审计。

## Risks / Trade-offs

- 指标延迟可能导致建议滞后：展示数据截止时间，自动模式要求连续窗口与冷却，避免单采样抖动。
- active_target 提高不等于真实容量：受储备、登入与预热成功率约束，失败时停止扩容。
- 粘滞与缓存指标在 E7 前不完整：auto 保持关闭，manual 明确显示「基线未建立」。
- 与 scheduling 共用 seat-router：变更必须串行合并，避免状态模型和路由注册冲突。

## Open Questions

无阻塞实现的问题；自动阈值与日池参数由 E4/E7/E8 校准。
