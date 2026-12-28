# JupiterDailyPoolExhaustionAnomaly

通道一日池耗尽情况显著偏离历史同时段基线，或日池持续 429，需要区分均衡闸与上游硬限。

对应 Virgo §12.3 第 7 条：核对 daily_cap 口径与 E8，区分均衡闸与上游硬限。

状态：blocked，承接 add-seat-pool-scheduling policy 组（E8，daily_cap 状态与 pool 标签），指标上线后自动生效。

## 排查

身份 429 增量（提案表达式含 pool 标签，指标上线后粘贴）：

    sum(increase(jupiter_identity_rejections_total{reason="429",pool="daily"}[15m]))

看 adapter 日志里上游 429 的原始报文（区分日池 vs 硬限文案）：

    kubectl -n <NAMESPACE> logs deploy/assistant-adapter --tail=200

## 处置

1. 核对 daily_cap 口径与 E8 结论是否一致（按日重置时区、额度数值）。
2. 判断是均衡闸提前触发还是上游真的硬限：对比同时段历史与总量。
3. 均衡闸问题调调度配置；上游硬限按通道一降级预案处理。
4. 事件后把基线偏差记入长跑观察表，供阈值校准。

## 阈值

阈值：日耗尽占比对 7 日基线偏差 > 20pp（recording rule）或 15 分钟 429 > 10 次，均为初始值·待校准（来源 E8）。
