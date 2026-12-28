# JupiterTwoSideVolumeDrift

同窗口内 New API 渠道请求数与本项目接收数偏差超过 5%，存在丢请求或重复计数的可能。

对应 Virgo §12.3 第 12 条：查网络、超时、重试，不做员工账单调整。

状态：blocked，承接用户批准的 New API 只读源（New API 不在本仓运维，C8）；初期按 runbook 固化 E6 8.3 人工核对，指标来源落地后自动生效。

## 排查

本侧请求量（ready）：

    sum(increase(jupiter_model_requests_total[1h]))

人工核对（E6 8.3）：New API 渠道页取同窗口请求数，与本侧对比；
关联标识优先（New API request_id ↔ 日志 correlation_id），取不到只做聚合核对，
不宣称逐请求可还原。日志入口：

    kubectl -n <NAMESPACE> logs deploy/seat-router --tail=200

## 处置

1. 先查两侧统计窗口与时区是否一致（最常见假偏差）。
2. 查网络与超时：adapter attempt finished 行是否有失败尝试与重试。
3. 查重试是否造成两侧计数天然不等（本侧重试语义见台账 error_class）。
4. 严禁据本告警调整员工账单；结论只记入运维记录。

## 阈值

阈值：1h 偏差率 > 5% 持续 15 分钟，为初始值·待校准（来源 E6 8.3 与长跑）。
