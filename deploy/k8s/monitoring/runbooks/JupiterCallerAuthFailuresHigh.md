# JupiterCallerAuthFailuresHigh

同一接入方（caller）5 分钟内 401/403 拒绝超过阈值，疑似密钥泄露、轮换遗漏或授权变更。

对应 Virgo §12.3 第 2 条：查密钥泄露、轮换遗漏、授权变更，必要时只停该 caller。

状态：ready 活动（`jupiter_request_rejections_total` 已上线，router /metrics 输出）。

## 排查

按 caller 看鉴权失败增量：

    sum by (caller_id) (increase(jupiter_request_rejections_total{reason=~"401|403"}[5m]))

看 router 日志里被拒请求的 caller_id 与来源 IP：

    kubectl -n <NAMESPACE> logs deploy/seat-router --tail=200

看 caller 清单与令牌状态（admin API，经 web-console 反代或 port-forward）。

## 处置

1. 用上一条 PromQL 定位 caller_id 与失败增速。
2. 核对该 caller 最近是否有密钥轮换/授权变更记录。
3. 疑似泄露时在管理面只停用该 caller（revoke），保留其 key 记录备查。
4. 轮换遗漏则重发密钥并通知接入方；确认是扫描器时按需收紧准入。

## 阈值

阈值：5 分钟内 401+403 > 20 次，为初始值·待校准（来源 E4/长跑）。
