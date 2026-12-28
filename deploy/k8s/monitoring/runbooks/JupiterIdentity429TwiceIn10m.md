# JupiterIdentity429TwiceIn10m

单个身份 10 分钟内被上游 429 两次，按规则应进入冷却。

对应 Virgo §12.3 第 10 条：该身份进冷却（由调度熔断执行，告警负责通知与确认）。

状态：blocked，承接 add-seat-pool-scheduling 6.2（`jupiter_identity_rejections_total` counter 零构造），指标上线后自动生效。

## 排查

按身份看 429 增量（提案表达式，指标上线后粘贴）：

    sum by (identity_id) (increase(jupiter_identity_rejections_total{reason="429"}[10m]))

看 seat-agent 日志里该身份的限流记录与冷却状态：

    kubectl -n <NAMESPACE> logs deploy/seat-agent --tail=200

## 处置

1. 确认该身份已由熔断进入冷却态（看调度侧身份状态）。
2. 核对 429 是上游限流还是配置错误（打错渠道/模型）。
3. 冷却到期后观察是否复发；复发则延长冷却或禁用该身份。
4. 多身份同时触发时升级为日池/上游硬限排查（见 JupiterDailyPoolExhaustionAnomaly）。

## 阈值

阈值：10 分钟内 >= 2 次，为 Virgo 原始要求，无待校准项。
