# JupiterWatchdog

恒真看门狗告警（表达式 vector(1)），用于验证规则求值到 Alertmanager UI 的链路存活；它消失才是故障。

来源：design D7 补充基础设施规则（链路自检，非 Virgo §12.3 条款）。

状态：ready 活动，severity=info，持续 firing 属正常态。

## 排查

确认规则在求值且告警到 Alertmanager：

    curl -s http://localhost:9090/api/v1/rules | jq '.data.groups[].rules[] | select(.name=="JupiterWatchdog") | {state,health}'

看 Alertmanager 侧分组（port-forward 9093 后开 UI）：

    kubectl -n monitoring port-forward svc/alertmanager 9093:9093

## 处置

1. 平时不需要处置；它出现在 UI 即代表「规则→Alertmanager→路由」链路通。
2. 维护窗口要静默它时，在 Alertmanager UI 或 amtool 按 matcher alertname=JupiterWatchdog 建静默（PVC 持久化，到期自动解除）。
3. 若它从 UI 消失，按 JupiterScrapeTargetDown / reload failed 排查链路。

## 阈值

阈值：无（vector(1) 恒触发）；仅作链路自检。
