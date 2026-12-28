# JupiterAgyVersionDrift

seat-agent 容器镜像分叉（过渡口径）或 agy 版本与基线不一致（主口径），通道二需要暂停回归。

对应 Virgo §12.3 第 13 条：暂停通道二，跑回归。

状态：partial（过渡规则 ready：kube_pod_container_info 镜像计数；主表达式 jupiter_agy_version_info 承接 harden-agy-runtime 契约登记后自动生效）。

## 排查

看当前镜像分布（过渡口径，ready）：

    count by (image) (kube_pod_container_info{namespace="<NAMESPACE>",container="seat-agent"})

看 seat-agent Pod 与滚动状态：

    kubectl -n <NAMESPACE> get pods -l app.kubernetes.io/name=seat-agent -o wide
    kubectl -n <NAMESPACE> rollout history deploy/seat-agent

## 处置

1. 确认分叉是正常滚动窗口（30 分钟 for 已覆盖）还是长尾滞留。
2. 长尾分叉时暂停通道二派发（管理面操作），不再进新回合。
3. 跑 48h 回归（§13.2）；期间在跑回合按既有超时自然结束。
4. 回归通过后统一镜像版本，恢复通道二，并把版本记入基线。

## 阈值

阈值：镜像计数 > 1 持续 30 分钟（过渡）；主口径版本不一致持续 10 分钟。均为初始值·待校准（来源长跑）。
