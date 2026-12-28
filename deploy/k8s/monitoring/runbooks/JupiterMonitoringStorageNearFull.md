# JupiterMonitoringStorageNearFull

节点文件系统可用空间低于 15%（local-path PVC 与 TSDB 都落在节点盘），有写满风险。

来源：design D7 补充基础设施规则（node-exporter；local-path 类存储直接落节点文件系统）。

状态：ready 活动。

## 排查

看各节点各挂载点可用率：

    node_filesystem_avail_bytes{mountpoint=~"/|/data"} / node_filesystem_size_bytes{mountpoint=~"/|/data"} * 100

看 TSDB 占用与序列基数：

    prometheus_tsdb_head_series
    kubectl -n monitoring exec sts/prometheus -- df -h /prometheus

## 处置

1. 先看是谁在吃盘：TSDB（20Gi/15d retention）还是其他 PVC/镜像缓存。
2. TSDB 过大时核对 retention=15d 是否生效，必要时清理废弃序列与规则。
3. 节点盘整体紧张时扩盘或迁移 PVC（扩容步骤见 monitoring/README.md）。
4. 处置后观察可用率回升到 15% 以上并记录增速供容量规划。

## 阈值

阈值：可用空间 < 15% 持续 10 分钟，为初始值·待校准（来源压测/S11）。
