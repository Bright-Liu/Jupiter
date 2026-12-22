## Why

槽位、激活身份数和 Pod 副本是三种不同容量。把它们混为一个数字会导致两种误判：有物理槽位却没有可派身份，或不断加 Pod 却受限于坐席号与登入速度。生产设计篇 ADR-009 要求扩容先填已有身份并发余量，再激活储备身份，最后才扩 Pod；缩容必须保护在途回合与未过期粘滞会话。

本 change 实现容量模型、人工调整、扩容建议、安全排空和审计。试点初期使用人工模式；自动模式的阈值依赖 E4/E7 校准，单独标 blocked-on-E4/E7。

## What Changes

- 建立 `slot_capacity`、`active_target`、`dispatchable_concurrency`、`queue_depth` 的容量模型与实时指标。
- 实现 `max_total_slots`、`max_active_identities`、`max_new_logins_per_hour`、`max_identity_turnover` 硬限制。
- 实现人工模式：管理员修改 active_target、提交 Pod 扩容事件、填写原因，所有变更记录审计。
- 实现容量建议：根据排队、dispatch_wait、利用率、TTFT、储备、登入失败、粘滞与缓存指标给出建议，不直接执行。
- 实现身份 draining 与 Pod 排空保护：只回收无在途回合且无未过期粘滞绑定的身份；超时不强杀。
- 自动模式实现评估循环、步长、冷却和停止条件，但默认关闭；E4/E7 完成前不得启用生产自动调整。
- 提供通道一日池活跃集合的容量计算视图；实际 daily_cap 口径仍受 E8 约束。
- 为控制台容量与弹性页、总览储备预测提供 live 数据。

不在本 change 内：

- Kubernetes/HPA 与基础设施即代码的实际部署（SRE 负责；本服务只产生扩容事件或建议）。
- 身份选择与回合调度（归 add-seat-pool-scheduling）。
- agy 进程管理（归 add-agy-runtime）。
- 员工侧额度与账单。

## Capabilities

### New Capabilities

- `capacity-control`: 槽位与激活身份容量模型、硬限制、人工调整与审计、容量建议、安全缩容排空、受限的自动扩缩容和通道一日池容量视图。

### Modified Capabilities

无。

## Impact

- 修改 `services/seat-router/`，与 add-seat-pool-scheduling 共用目录，两个 change MUST 串行合并。可在 scheduling core 的状态与指标接口稳定后开发，或在其合并后开工。
- 依赖 contracts 的指标与错误码、scheduling 的身份状态/粘滞数据、ledger 的用量与缓存指标、agy-runtime 的 Pod 进程/RSS 信息。依赖未就绪时可用快照夹具开发建议算法。
- 管理 API 与审计复用 foundation 的 admin/ops 权限和 `admin_audit`。
- 自动模式任务 blocked-on-E4/E7；E8 只影响通道一日池活跃集合公式参数，不阻塞人工槽位管理。
