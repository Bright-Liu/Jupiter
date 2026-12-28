# JupiterActiveTargetNearIdentityLimit

活跃目标数已接近坐席号上限的 90%，继续扩容会顶到可用身份总数。

对应 Virgo §12.3 第 5 条：评估上限与单身份并发，不自动突破上限。

状态：blocked，承接 complete-capacity-runtime（`jupiter_active_target` 零构造、`jupiter_max_active_identities` 提案 gauge），指标上线后自动生效。

## 排查

看占比（提案表达式，指标上线后粘贴）：

    max(jupiter_active_target) / max(jupiter_max_active_identities)

看在途并发与排队（判断是负载涨还是身份不够用）：

    jupiter_caller_concurrent_rounds
    sum by (reason) (increase(jupiter_request_rejections_total{reason="503"}[5m]))

## 处置

1. 评估是否需要新增坐席号或调高单身份并发（后者需评审，不得擅自改）。
2. 核对是否有身份被长期占用（粘滞/冷却），转调度侧看板与 runbook。
3. 禁止自动突破上限；如需临时提高上限走管理面人工操作并记录。
4. 与容量 change 的 admin API 口径对齐后再做长期调整。

## 阈值

阈值：占比 > 90% 持续 5 分钟，为初始值·待校准（来源 E4/长跑）。
