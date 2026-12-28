# JupiterCallerRateLimitSustained

同一接入方持续触发限流（429），其配额或并发上限与真实负载不匹配。

对应 Virgo §12.3 第 3 条：通知 New API 管理员或调整该 caller 配额。

状态：ready 活动（429 分支；并发上限分支 blocked-on caller 配额指标化，规则文件保留注释模板）。

## 排查

按 caller 看 429 增量：

    sum by (caller_id) (increase(jupiter_request_rejections_total{reason="429"}[10m]))

看在途并发是否贴近上限：

    max by (caller_id) (jupiter_caller_concurrent_rounds)

看 router 日志确认 429 的限流维度（RPM 还是并发）。

## 处置

1. 定位触发 429 的 caller_id 与时间分布。
2. 通知 New API 管理员（渠道侧限流在其运维边界内，本栈不抓 New API）。
3. 需要时经管理面调大该 caller 的 RPM/并发配额，或让对方降速。
4. 若 429 伴随 503，转入 JupiterOverload503Surge 的处置。

## 阈值

阈值：10 分钟内 429 > 30 次且持续 5 分钟，为初始值·待校准（来源 E4）。
