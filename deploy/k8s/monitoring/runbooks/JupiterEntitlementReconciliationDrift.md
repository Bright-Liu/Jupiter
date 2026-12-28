# JupiterEntitlementReconciliationDrift

台账与官方用量出现对账差异事件，额度口径可能有问题。

对应 Virgo §12.3 第 11 条：人工核对用量口径与折算系数。

状态：ready 活动（partial：`jupiter_ledger_reconciliation_diffs_total` 已由 seat-ledger /metrics 暴露，Bearer 抓取；自动偏差量分支 blocked-on 额度核对自动化）。

## 排查

看对账差异事件计数：

    increase(jupiter_ledger_reconciliation_diffs_total[24h])

看 ledger 日志里差异明细（哪个身份/哪个窗口）：

    kubectl -n <NAMESPACE> logs deploy/seat-ledger --tail=200

查台账原始尝试记录（OPS 令牌，经 /ledger/v1/attempts）。

## 处置

1. 定位差异发生的身份与时间窗（日志 + 台账记录）。
2. 人工核对官方 /usage 或推理日志（§12.2 第 2 层流程）。
3. 核对折算系数与 query_count 口径（GE 不返回 usage，按次计 1）。
4. 确认是口径问题修配置；是真实偏差登记并上报，不做自动调账。

## 阈值

阈值：24h 内出现差异事件即报（increase > 0），为初始口径，偏差量阈值待长跑改为偏差率/偏差量。
