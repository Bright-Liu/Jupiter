# JupiterDependencyProbeFailed

blackbox 探针失败：PG/Redis TCP 不可达，或 seat-router /health/ready 返回非 2xx（间接覆盖 PG/Redis 故障）。

来源：design D7 补充基础设施规则（blackbox-exporter，非 Virgo §12.3 条款）。

状态：ready 活动（critical；会抑制同命名空间 warning，见 alertmanager 抑制规则）。

## 排查

看三个探针 job 的状态与耗时：

    probe_success{job=~"blackbox-pg-tcp|blackbox-redis-tcp|blackbox-router-ready"} == 0
    probe_duration_seconds{job=~"blackbox-pg-tcp|blackbox-redis-tcp|blackbox-router-ready"}

看 blackbox-exporter 日志与探针详情：

    kubectl -n monitoring logs deploy/blackbox-exporter --tail=100
    kubectl -n monitoring port-forward svc/blackbox-exporter 9115:9115 后开 /probe 调试页

## 处置

1. 区分三个 job 哪个失败：pg-tcp / redis-tcp / router-ready。
2. TCP 失败查进程存活与 NetworkPolicy（缺 blackbox 入站放行会让 probe_success 恒 0，见 design D11）。
3. router-ready 失败但 TCP 探针正常时，查 PG/Redis 查询能力（密码、连接数上限）。
4. 恢复后确认 probe_success 回 1；注意 TCP 探针不验证密码与查询能力。

## 阈值

阈值：probe_success == 0 持续 2 分钟，为监控栈基线值。
