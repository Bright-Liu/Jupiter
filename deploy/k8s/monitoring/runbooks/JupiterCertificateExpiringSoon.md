# JupiterCertificateExpiringSoon

HTTPS 证书剩余有效期不足 14 天（warning）或 3 天（critical）。当前集群无 HTTPS 探针目标，本规则暂无序列。

来源：design D7 补充基础设施规则（blocked-on Ingress/TLS change）。

状态：blocked，承接 Ingress/TLS change（未立项，design D7 标注；当前无 HTTPS 探针目标，不做假证书监控），指标上线后自动生效。

## 排查

证书剩余秒数（提案表达式，指标上线后粘贴）：

    probe_ssl_earliest_cert_expiry - time()

TLS/Ingress change 落地前的过渡期人工检查：对集群 Ingress/LB 证书
用 openssl s_client 手工查看 notAfter，并核对证书轮换流水。

## 处置

1. warning（<14 天）：安排证书轮换窗口并通知相关方。
2. critical（<3 天）：立即轮换，避免线上 TLS 失效。
3. 轮换后确认探针目标恢复与告警 resolve。
4. 把续期流程固化到 TLS change 的部署文档。

## 阈值

阈值：14 天 warning / 3 天 critical，为常规运维基线，标初始值·待校准。
