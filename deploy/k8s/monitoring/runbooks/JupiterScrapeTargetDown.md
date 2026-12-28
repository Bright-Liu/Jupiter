# JupiterScrapeTargetDown

某个抓取目标连续 5 分钟 up==0，Prometheus 抓不到该组件指标（组件故障或网络/策略问题）。

来源：design D7 补充基础设施规则（监控栈自监控，非 Virgo §12.3 条款）。

状态：ready 活动（无 endpoints 的未部署 job 不产生 up 序列，不会误报）。

## 排查

看全部目标健康与错误：

    curl -s http://localhost:9090/api/v1/targets | jq '.data.activeTargets[] | {job,health,lastError}'
    up{job!~"prometheus"} == 0

port-forward 入口：kubectl -n monitoring port-forward svc/prometheus 9090:9090
看对应组件日志，例如：kubectl -n <NAMESPACE> logs deploy/seat-router --tail=100

## 处置

1. 从 targets API 拿 job 与 lastError，先区分组件挂了还是抓取面问题。
2. 组件挂了转对应组件日志排查；抓取面查 NetworkPolicy 与端口。
3. ledger 目标 401 时优先核对 OPS token（prometheus-scrape-secret 与 OPS_TOKENS 两处一致）。
4. 修复后确认目标回到 up，不得通过关闭规则掩盖。

## 阈值

阈值：up == 0 持续 5 分钟，为监控栈基线值，标初始值·待校准（来源长跑）。
