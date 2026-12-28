# JupiterTermsClause403Frozen

任一池身份命中条款类 403（上游以条款原因拒绝），属冻结级事件，通道需立即停用该身份路径。

对应 Virgo §12.3 第 1 条：任一身份出现一次即报，最高级，动作要求为冻结通道并呼叫值班。

状态：blocked，承接 add-seat-pool-scheduling 6.2（`jupiter_identity_rejections_total` counter 零构造、`error_class` 分类标签待登记），指标上线后自动生效。

## 排查

看身份拒绝计数（当前无序列，提案表达式，仅供指标上线后粘贴）：

    increase(jupiter_identity_rejections_total{reason="403",error_class="terms_clause"}[1m])

看 seat-agent 与 adapter 日志里的上游拒绝记录：

    kubectl -n <NAMESPACE> logs deploy/seat-agent --tail=200
    kubectl -n <NAMESPACE> logs deploy/assistant-adapter --tail=200

## 处置

1. 确认条款类冻结已由既有熔断执行（告警只通知，冻结动作在调度侧）。
2. 呼叫值班，向用户同步事件。
3. 保留该身份现场（不要重启 Pod 或清授权态），供后续核对条款原文。
4. 按 C7 停止通道二派发，避免其他身份继续触碰同类条款。

## 阈值

阈值：出现 1 次即触发（increase 1m 窗口 > 0），为 Virgo 原始要求，无待校准项。
