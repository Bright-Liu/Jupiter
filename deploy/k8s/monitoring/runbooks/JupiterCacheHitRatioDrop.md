# JupiterCacheHitRatioDrop

缓存命中率较 E7 基线下降超过 5pp，缓存链路可能失效或流量形态变化。

对应 Virgo §12.3 第 8 条后半：停止缩容，排查会话键、重绑定、身份回收（与粘滞共用处置）。

状态：blocked，承接 add-seat-pool-scheduling 6.2/E7（基线）与 complete-ledger-pipeline（缓存 token 聚合），指标上线后自动生效。

## 排查

命中率（提案表达式，baseline 由 E7 落地后替换）：

    min(jupiter_cache_hit_ratio) - max(jupiter_cache_hit_ratio_baseline_e7)

看台账缓存字段（§12.2）与调度日志确认是命中率掉还是口径变化：

    kubectl -n <NAMESPACE> logs deploy/seat-agent --tail=200

## 处置

1. 先停止缩容（与 JupiterStickinessBelowTarget 同一处置族）。
2. 确认 E7 基线是否仍然有效（版本/流量形态变化会让基线漂移）。
3. 排查缓存键与会话键的失效原因（TTL、清理任务、重启）。
4. 确认是流量形态变化时更新基线并记录，不改告警规则本身。

## 阈值

阈值：较基线降超 5pp 持续 15 分钟，5pp 为 Virgo 原值，基线待 E7 校准。
