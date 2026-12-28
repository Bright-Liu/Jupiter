# JupiterPodReadyFailing

业务命名空间有 Pod 就绪探针持续失败 10 分钟，通常意味着 PG/Redis 等依赖不可用或服务假死。

来源：design D7 补充基础设施规则（kube-state-metrics，与依赖探针告警互补）。

状态：ready 活动（规则已按 owner 过滤 Successful Job Pod）。

## 排查

看不就绪的 Pod 与探针报文：

    kube_pod_status_ready{namespace="<NAMESPACE>",condition="false"} == 1
    kubectl -n <NAMESPACE> get pods -o wide

看 /health/ready 的失败原因（router 的 ready 只做 PG SELECT 1 与 Redis PING）：

    kubectl -n <NAMESPACE> logs deploy/seat-router --tail=100
    kubectl -n <NAMESPACE> port-forward svc/seat-router 3000:3000 后 curl http://127.0.0.1:3000/health/ready

## 处置

1. 先查 PG/Redis 可达性（转 JupiterDependencyProbeFailed 的排查）。
2. 确认不是「库通了但迁移没跑」：迁移 Job 状态核对（README 第 3 步口径）。
3. 服务假死（依赖正常但不就绪）时查 goroutine/内存，必要时重启 Pod。
4. 恢复后核对 ready 探针转 1、副本数补齐。

## 阈值

阈值：condition=false 持续 10 分钟，为监控栈基线值。
