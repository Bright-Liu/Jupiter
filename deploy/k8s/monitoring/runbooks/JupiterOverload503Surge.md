# JupiterOverload503Surge

5 分钟内 503 拒绝激增，租约/并发容量耗尽的对外症状（排队、无可用身份或上游全挂）。

来源：design D7 补充基础设施规则（router 已暴露 reason=503 计数；租约数本身无指标）。

状态：ready 活动。

## 排查

看 503 增量与按 caller 分布：

    sum(increase(jupiter_request_rejections_total{reason="503"}[5m]))
    sum by (caller_id) (increase(jupiter_request_rejections_total{reason="503"}[5m]))

看在途并发与身份侧症状：

    jupiter_caller_concurrent_rounds
    kubectl -n <NAMESPACE> logs deploy/seat-router --tail=200

## 处置

1. 判断是负载突增还是身份池不可用（并发满 vs 身份全冷却/离线）。
2. 负载突增：按 §8.3 扩容顺序处理（见 JupiterCapacityShortage）。
3. 身份不可用：转 seat-agent 日志与冷却/健康排查。
4. 与接入方沟通限流预期；恢复后核对 503 归零。

## 阈值

阈值：5 分钟内 503 > 10 次，为初始值·待校准（来源 E4/长跑）。
