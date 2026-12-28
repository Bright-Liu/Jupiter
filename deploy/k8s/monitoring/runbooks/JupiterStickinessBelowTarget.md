# JupiterStickinessBelowTarget

会话粘滞保持率低于 99.5% 目标并持续 15 分钟，粘滞机制可能失效。

对应 Virgo §12.3 第 8 条前半：停止缩容，排查会话键、重绑定、身份回收。

状态：blocked，承接 add-seat-pool-scheduling 6.2 与 E7 验收（`jupiter_stickiness_ratio` 提案名），指标上线后自动生效。

## 排查

粘滞率（提案表达式，指标上线后粘贴）：

    min(jupiter_stickiness_ratio)

看调度侧重绑定与会话重建日志（承接面板见 jupiter-pool-scheduling 看板）：

    kubectl -n <NAMESPACE> logs deploy/seat-agent --tail=200

## 处置

1. 先停止缩容与排空操作，避免在粘滞失效时回收身份。
2. 排查会话键：Redis 里的绑定键是否有异常过期/清除。
3. 排查重绑定：是否有调度变更导致会话被重建。
4. 排查身份回收逻辑是否误回收了有绑定的身份。

## 阈值

阈值：粘滞率 < 99.5% 持续 15 分钟，99.5% 为 Virgo 原值，标初始值·待校准（来源 E7）。
