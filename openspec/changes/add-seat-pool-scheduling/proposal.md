## Why

foundation 只完成了 New API 接入方层面的鉴权与限流，还不能选择坐席身份。通道二需要会话粘滞、七态状态机、跨副本共享状态、429/403 分类与熔断；通道一需要日池轮换；两个通道还需要共享储备与均衡出票，避免少数身份被两本账同时打满。

本 change 把这些调度能力加入 seat-router。按 2026-12-22 决定，core 与 policy 留在同一个 change：身份状态、粘滞、熔断骨架不依赖实验，可以先做；轮换、`daily_cap`、均衡出票等额度策略任务标 blocked-on-E3/E8，避免把未实测的重置口径写成生产结论。

## What Changes

- 新增池身份登记、凭据卷引用、模型可用性、并发上限与状态持久化。
- 在 Redis/PostgreSQL 外置会话粘滞、身份状态、并发计数、429 计数、条款标记、冷却与熔断标志，保证两个 seat-router 副本一致。
- 实现候选过滤、粘滞优先、按身份派发到 seat-agent、回合生命周期与释放。
- 实现七态状态机与 403 四分类、两类 429 区分、整池/通道熔断与恢复审计。
- 实现轮换与常驻两套打分框架；具体启用策略与权重在 E3 结论后定案。
- 实现三叠加用完判据：官方 usage 主判据、平台自算预算只预警、配额类 429 一次判用完；冷却截止优先取 reset_time，兜底退出加 7 天，恢复前预热。
- 实现通道一日池选择端口与 `daily_cap` 配置：耗尽停派新会话、在途跑完、窗口重置恢复；具体口径等 E8。
- 实现两通道共享储备与近 7 天跨账使用率百分位均衡出票。
- 接入台账聚合、身份与均衡指标，并为控制台坐席池、调度策略、告警与熔断页提供 live 数据。

不在本 change 内：

- Pod 副本与物理槽位扩缩容、`active_target` 调整、自动扩缩容控制器（归 add-capacity-control）。
- agy 进程拉起、目录隔离与 ACP 协议（归 add-agy-runtime）。
- 通道一协议翻译（归 add-assistant-adapter）。
- 员工侧额度、价格与账单。

## Capabilities

### New Capabilities

- `seat-scheduling`: 池身份状态与跨副本外置、会话粘滞和派发、错误分类与熔断、轮换/常驻策略、用完判据与冷却、通道一日池轮换、两通道均衡出票及调度可观测。

### Modified Capabilities

无。

## Impact

- 主要修改 `services/seat-router/` 并新增身份表与调度模块。与 add-capacity-control 共用目录，两个 change MUST 串行合并，不得在同一文件区域并行修改。
- 依赖 foundation 的准入链、correlation、错误与审计；依赖 contracts 的七态、缓存键、台账事件、指标和 draft 错误码。
- 依赖 add-seat-ledger 的聚合数据做均衡出票；依赖 add-agy-runtime 的内部 agent 接口做真实派发。core 阶段可用 fake agent 与聚合夹具并行开发。
- policy 组的生产默认值与启用条件受 E3/E8 外部实验阻塞；blocked 不等于删除需求，验证报告必须逐项记录未验证状态。
