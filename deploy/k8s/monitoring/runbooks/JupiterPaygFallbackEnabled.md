# JupiterPaygFallbackEnabled

超额按量付费（PAYG）兜底开关被打开，违反「任何异常都不静默切到按量付费」的约束。

对应 Virgo §12.3 第 14 条：关闭并排查。

状态：blocked，承接 add-payg-fallback-guard（该 change 仅脚手架，指标名与开关语义以其为准），指标上线后自动生效。

## 排查

看开关状态（提案表达式，指标上线后粘贴）：

    max(jupiter_payg_fallback_enabled)

看配置来源与最近变更（谁在什么条件下打开了兜底）：

    kubectl -n <NAMESPACE> get deploy seat-router -o yaml | grep -A2 PAYG

## 处置

1. 立即关闭 PAYG 兜底（管理面或配置回滚）。
2. 排查打开原因：配置变更、上游故障降级逻辑误触发等。
3. 核对兜底开启期间产生的按量消费并记录（不自动调账）。
4. 修复触发条件后，把该开关纳入配置基线与变更审批。

## 阈值

阈值：gauge == 1 持续 1 分钟即报，为 Virgo 原始要求，无待校准项。
