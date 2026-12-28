# JupiterCapacityShortage

派发排队或等待时长超阈值持续 3 分钟，容量不足以消化当前请求量。

对应 Virgo §12.3 第 4 条：按 §8.3 扩容；无储备或登入失败时停止扩容并查登入。

状态：blocked，承接 complete-capacity-runtime 第 3 组与 add-seat-pool-scheduling 6.2（`jupiter_queue_depth` 零构造、`jupiter_dispatch_wait_ms` 无构造点），指标上线后自动生效。

## 排查

排队深度与等待 p95（提案表达式，指标上线后粘贴）：

    max(jupiter_queue_depth)
    histogram_quantile(0.95, sum by (le) (rate(jupiter_dispatch_wait_ms_bucket[5m])))

看 router 派发日志与 503 拒绝是否同步上涨：

    kubectl -n <NAMESPACE> logs deploy/seat-router --tail=200
    sum by (reason) (increase(jupiter_request_rejections_total{reason="503"}[5m]))

## 处置

1. 按 §8.3 扩容顺序：先填并发余量，再提 active_target，最后扩 Pod。
2. 扩容前核对身份池储备；无储备或登入失败时停止扩容。
3. 查登入失败原因（授权态/凭证/网络），转 seat-agent 日志排查。
4. 恢复后观察 queue_depth 归零，再逐步回调容量。

## 阈值

阈值：queue_depth > 0 或 dispatch_wait p95 > 5s 持续 3 分钟，出自 §12.1/§8.3，为初始值·待校准（来源 E4）。
