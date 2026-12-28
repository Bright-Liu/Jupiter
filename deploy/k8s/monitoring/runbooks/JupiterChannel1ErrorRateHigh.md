# JupiterChannel1ErrorRateHigh

通道一（adapter→GE）5xx 错误率超过 5% 持续 10 分钟，上游或出口链路异常。

来源：design D7 补充基础设施规则（adapter 指标含 channel/status 标签；New API 侧渠道错误率仍归 Virgo #12）。

状态：ready 活动（无流量时表达式为空、不触发）。

## 排查

看错误率与状态码分布：

    sum(rate(jupiter_model_requests_total{channel="channel1",status=~"5.."}[5m])) / sum(rate(jupiter_model_requests_total{channel="channel1"}[5m]))
    sum by (status) (rate(jupiter_model_requests_total{channel="channel1"}[5m]))

看 adapter 失败尝试日志（attempt finished 行，request_id 即 correlationId）：

    kubectl -n <NAMESPACE> logs deploy/assistant-adapter --tail=200

## 处置

1. 按 status 细分：401/403 多为 GE 令牌过期（转 JupiterGeTokenRefreshFailing），5xx 多为上游故障。
2. 令牌过期按 README 手工续期：apply assistant-adapter.yaml 后 rollout restart。
3. 出口链路问题查 Squid 日志（CONNECT 记录 TCP_TUNNEL/200 占比）。
4. 上游故障时切降级/限流口径并通报接入方，恢复后核对错误率回落。

## 阈值

阈值：5xx 错误率 > 5% 持续 10 分钟，为初始值·待校准（来源 E6/长跑）。
