# JupiterWorkloadUnavailable

业务命名空间某 Deployment 的可用副本数低于期望副本数，服务容量已降。

来源：design D7 补充基础设施规则（kube-state-metrics，非 Virgo §12.3 条款）。

状态：ready 活动。

## 排查

看哪个 Deployment 缺副本：

    kube_deployment_status_replicas_available{namespace="<NAMESPACE>"} < kube_deployment_spec_replicas{namespace="<NAMESPACE>"}

看副本状态与事件：

    kubectl -n <NAMESPACE> get deploy,pod -o wide
    kubectl -n <NAMESPACE> describe deploy <DEPLOY> | tail -30

## 处置

1. 看缺副本的 Pod 是 Pending（资源/调度）、ImagePullBackOff（镜像）还是 Running 未 Ready。
2. 未 Ready 转 JupiterPodReadyFailing 的排查（多为 PG/Redis 依赖）。
3. 镜像问题核对 digest 与仓库可达性，必要时回滚上一版镜像。
4. 恢复后确认 available == spec，并记录根因。

## 阈值

阈值：available < spec 持续 5 分钟，为监控栈基线值。
