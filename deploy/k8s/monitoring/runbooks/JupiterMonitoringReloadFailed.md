# JupiterMonitoringReloadFailed

Prometheus 或 Alertmanager 配置热加载失败，最新配置未生效（多为配置语法或挂载内容错误）。

来源：design D7 补充基础设施规则（配置面自监控，非 Virgo §12.3 条款）。

状态：ready 活动。

## 排查

看哪个组件加载失败：

    prometheus_config_last_reload_successful == 0
    alertmanager_config_last_reload_successful == 0

看启动/重载日志中的具体报错行：

    kubectl -n monitoring logs sts/prometheus --tail=100
    kubectl -n monitoring logs sts/alertmanager --tail=100

## 处置

1. 从日志报错定位到配置文件与行号（多为 rule_files 或 alertmanager.yml 语法）。
2. 修正 deploy/k8s/monitoring/ 下对应文件；注意 raw 与 ConfigMap 双侧同步。
3. apply 后触发 reload（--web.enable-lifecycle 已开）：kubectl -n monitoring exec sts/prometheus -- curl -X POST http://localhost:9090/-/reload。
4. 确认 reload_successful 回到 1，且规则/targets 状态符合预期。

## 阈值

阈值：successful == 0 持续 5 分钟，为监控栈基线值。
