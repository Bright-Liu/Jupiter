# 评审记录（2026-12-28）

## 评审方式与结论

- 评审方式：受用户委托代评（deploy 域组）；证据抽检十余处全部命中（network-policies.yaml 的 `allow-apps-to-postgres`/`allow-seat-router-to-redis` 放行范围、D6 十四条与 Virgo §12.3 逐条对照、seat-ledger metrics 源码与 METRIC_CATALOG 登记现状、D4 资源合计等）。
- 结论：四工件整体成立。2 条 P1、1 条 P2，全部已修；修订全部落在本目录四工件内。
- 本文档与 proposal/tasks 顶部的「立项评审通过（2026-12-28）」声明共同构成本次评审的放行记录。

## 结论与修复明细

- [P1][已修] tasks 2.3 与 design D3/D11：networkpolicy-scrape.yaml 增补三条 blackbox 探针 ingress 放行。源为 monitoring 命名空间 blackbox-exporter（及 Prometheus），源标签统一 `app.kubernetes.io/name`，值分别为 `blackbox-exporter` 与 `prometheus`；目标为 jupiter 命名空间 postgres-incluster:5432、redis-incluster:6379、seat-router:3000。理由：既有 `allow-apps-to-postgres`、`allow-seat-router-to-redis`、`allow-web-console-to-seat-router` 只放行业务调用方，不加这三条则探针被 default-deny 拦截，`probe_success` 恒 0、`JupiterDependencyProbeFailed` 永久误报，与验收 5.3 的 `probe_success=1` 矛盾。D3 表中三个 blackbox job 行同步标注入站放行依赖。
- [P1][已修] design D11 与 specs「抓取网络最小权限与 egress 协调」：监控命名空间闭环写成 MUST。本 change 交付 monitoring 命名空间 default-deny-ingress 加栈内互抓放行（Prometheus → Alertmanager:9093、Grafana:3000、kube-state-metrics:8080、node-exporter:9100、blackbox-exporter:9115）；规格正文补 MUST 措辞并新增场景「监控命名空间 ingress 闭环」，消除原「监控命名空间本期不设 default-deny」留下的不闭环缺口。tasks 2.3 第三部分同步替换原「若 1.4 未建 default-deny 则本期不需要」的括注。
- [P2][已修] design D5 指标名口径放宽为「METRIC_CATALOG 或 Prometheus 栈原生指标或已上线端点指标」，并注明 seat-ledger 的 6 个 `jupiter_ledger_*` 已在 `/metrics` 真实输出但未登记 `shared/contracts/src/metrics.ts`，属 `complete-ledger-pipeline` 的契约债。该修订与 spec「指标命名诚实边界」既有措辞（MUST 来自 METRIC_CATALOG 或已上线端点）对齐，消除 design 与 spec 的口径不一致。
- [闸门联动][已修] specs「部署形态与交付边界」场景「未批准前不实施」的 WHEN 行随闸门撤除同步改写：原「尚未经用户解除」措辞改为「立项尚未经用户评审批准（批准状态以 proposal 顶部声明为准）」，THEN 行为不变。

## 实施放行

- 闸门已撤：proposal 与 tasks 顶部声明替换为「立项评审通过（2026-12-28，受用户委托代评）」。
- 硬门不变：第 5 组真机部署与试通知、通知凭证（webhook/SMTP）、九江现场窗口均为 BLOCKED-ON-USER/BLOCKED-ON-现场，不得绕过；真实外部调用一律 mock。
- 合并顺序：`deploy/k8s/README.md` 与网络策略文件是多 change 热点，按 delivery-baseline → add-observability-stack → harden-egress-network 串行合并。本 change 的抓取放行段以独立文件 `deploy/k8s/monitoring/networkpolicy-scrape.yaml` 交付，与 egress 改 `deploy/k8s/network-policies.yaml` 物理错开；后合并方仍需 rebase 并复跑 `openspec validate add-observability-stack --strict`，核对前序改动仍在。
