# JupiterScaleDownBlockedByStickyBindings

大量候选身份存在未过期会话绑定，active_target 无法降到期望值，缩容被粘滞阻塞。

对应 Virgo §12.3 第 9 条：延长等待或调会话 TTL，不强制迁移活跃会话。

状态：blocked，承接 add-seat-pool-scheduling 6.2 与 complete-capacity-runtime（绑定数/缩容目标 gauge 提案名），指标上线后自动生效。

## 排查

阻塞候选数（提案表达式，指标上线后粘贴）：

    max(jupiter_scale_down_blocked_candidates)

看在途会话与并发（确认不是真实负载高）：

    jupiter_caller_concurrent_rounds

## 处置

1. 确认当前无排队/503 压力（有则本告警是正常保护，不动）。
2. 延长缩容等待窗口，让绑定自然过期。
3. 需要时调大会话 TTL 的上限口径（走配置评审，不改代码）。
4. 禁止强制迁移活跃会话；持续阻塞转容量 change 评估。

## 阈值

阈值：阻塞候选数 > 10 且 active_target 高于期望值持续 15 分钟，为初始值·待校准（来源长跑）。
