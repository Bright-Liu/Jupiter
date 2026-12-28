# JupiterPodRestartSpike

业务命名空间内某 Pod 容器 15 分钟内重启超过阈值，可能是崩溃、OOM 或探针误杀。

来源：design D7 补充基础设施规则（kube-state-metrics，非 Virgo §12.3 条款）。

状态：ready 活动。

## 排查

按 Pod 看重启增量：

    sum by (namespace, pod) (increase(kube_pod_container_status_restarts_total{namespace="<NAMESPACE>"}[15m]))

看重启原因（OOMKilled/Error/Probe 失败）与最近日志：

    kubectl -n <NAMESPACE> get pods -o wide
    kubectl -n <NAMESPACE> describe pod <POD> | tail -30
    kubectl -n <NAMESPACE> logs <POD> --previous --tail=100

## 处置

1. describe 确认退出原因：OOMKilled 调大资源或查泄漏；探针失败查依赖。
2. CrashLoopBackOff 时先看 --previous 日志，再决定回滚镜像或修配置。
3. 单副本工作负载（ledger/agent）重启会直接断服务，优先处理。
4. 处置后在告警分组里 resolve 确认，不静默掩盖反复重启。

## 阈值

阈值：15 分钟内重启 > 3 次，为初始值·待校准（来源长跑）。
