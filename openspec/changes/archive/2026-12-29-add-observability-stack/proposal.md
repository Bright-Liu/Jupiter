# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/真机 apply 与用户凭证项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

九江试点集群当前没有监控栈。`deploy/k8s/README.md` 第 420 行明确写着现有部署「不含 HPA、Ingress、TLS、监控栈」；集群内 Pod 重启、就绪失败、依赖不可达与上游告警目前只能靠人工登节点和翻日志发现。

权威需求来自 Virgo 生产设计 `seat_pool_production_design.md`（2026-12-21 L2 v1.0）：

- §12.1 质量属性目标给出 99.5% 可用、粘滞保持不低于 99.5%、缓存基线下降不超过 5 个百分点、条款类 403 一分钟内冻结、告警触达小于 3 分钟等 SLO。
- §12.2 指标台账列出效果、性能、成本、稳定、身份、均衡、容量、连续性八类指标。
- §12.3 给出 **14 条告警规则**，从「条款类 403 任一身份一次」到「PAYG 开关被打开」，逐条规定条件、级别与处置动作。本 change 必须逐条落地，不得自行减条。

代码侧指标基础参差不齐，2026-12-28 核对事实如下：

- 已暴露且可立即抓取：seat-router 的 `jupiter_request_rejections_total`、`jupiter_model_requests_total`、`jupiter_caller_concurrent_rounds`（`services/seat-router/src/observability/metrics.ts`，`server.ts:141` 构造）；seat-ledger 的 6 个 `jupiter_ledger_*` 指标（`services/seat-ledger/src/metrics.ts`，`GET /metrics` 经 admin/ops Bearer 守卫，见 `src/routes/health.ts:42`）；assistant-adapter 的 `jupiter_model_requests_total`、`jupiter_request_duration_ms`、`jupiter_request_first_chunk_ms`（`services/assistant-adapter/src/server/metrics.ts`，匿名 `/metrics`）。
- 类已写但零构造：`CapacityMetrics`（`services/seat-router/src/capacity/capacity-metrics.ts`，4 个容量 gauge）与 `SchedulingMetrics`（`services/seat-router/src/scheduling/scheduling-metrics.ts`，身份七态 gauge 与身份 403/429 counter）在非测试源码中没有 `new` 点；`add-seat-pool-scheduling` 任务 6.2 未勾选，`complete-capacity-runtime` 第 3 组任务未完成。
- 端点尚不存在：seat-agent 进程内指标注册表已有但无 HTTP 面，`GET /metrics` 归 `harden-agy-runtime` 任务 2.1；agy-shell 只有监听 `127.0.0.1` 的 JSON 快照 `/internal/metrics`（`services/agy-shell/src/server.ts:485`、`:549`），集群无法直接抓取，必须经 seat-agent 聚合。
- 尚无指标来源：GE 令牌到期/刷新失败（`add-ge-credential-refresh` 仅有提案与规格草案）、PAYG 兜底开关（`add-payg-fallback-guard` 仅脚手架）、粘滞率/缓存占比/使用均衡/日池耗尽/绑定阻塞等（`add-seat-pool-scheduling` policy 组，阈值待 E3/E7/E8 校准）、New API 渠道侧请求量（New API 不在本仓库运维边界，约束 C8）。

因此本 change 的定位是：**只交付采集、存储、求值、可视化、通知通道这套栈，以及与 Virgo §12.3 对齐的规则草案**。栈可以先部署并采集已存在的指标；引用缺失指标的规则随对应 change 上线自动生效，本 change 在设计中逐条标 `blocked-by`，不造任何假数据、假端点或假 webhook。

## What Changes

- 新增 raw manifests 目录 `deploy/k8s/monitoring/`（apply 阶段创建，本立项不写该目录）：独立 `monitoring` 命名空间，最小持久化部署 Prometheus（TSDB PVC，保留期初始 15d）、Alertmanager（小 PVC 存 silences/nflog）、Grafana（PVC + provisioning 看板）、kube-state-metrics、node-exporter（DaemonSet）、blackbox-exporter（PG/Redis TCP 与 HTTP 探针）。全部镜像钉 digest，支持走公司 Harbor 代理缓存。
- 抓取配置 `prometheus.yml`：`kubernetes_sd` endpoints 发现 seat-router:3000、seat-ledger:3100、assistant-adapter:3000、seat-agent:8790（未来）；ledger 的 Bearer 令牌经 Secret 文件挂载，不写入 ConfigMap；blackbox 探 PG/Redis 与 seat-router `/health/ready`；不直接抓取 agy-shell 回环端口。
- 告警规则文件（Prometheus 规则格式，ConfigMap 挂载）：Virgo §12.3 的 14 条全部给出 alert 名、expr 意图、`for`、`severity` 标签与 summary/runbook 注解；另补本提案点名的基础设施规则（Target down、Pod 重启/不可用/就绪失败、PG/Redis 不可达、证书到期、GE 令牌刷新、渠道 5xx 错误率、存储容量、503 激增）。缺失指标的规则同样加载，序列缺失时自然不触发，指标上线后自动生效；设计表逐条标 `ready`/`partial`/`blocked` 与承接 change。所有 E4/E7/长跑相关阈值标「初始值·待校准」。
- Alertmanager：路由分组（按 severity/alertname/namespace）、分组等待与重复间隔、抑制规则、静默操作说明。通知接收器（飞书/企业微信 webhook 或邮件 SMTP）的 URL/密钥全部 BLOCKED-ON-用户提供；未提供前只配无外部集成的 `default` receiver，告警在 Alertmanager UI 与日志可见，MUST NOT 编造 URL 或密钥入库。
- Grafana 看板：provisioning ConfigMap 交付至少六块看板（平台总览、坐席池与调度、容量与排空、通道一 adapter/GE、通道二 agy/seat-agent、PG/Redis 与集群基础）。面板只引用已登记进 `shared/contracts` METRIC_CATALOG 的 `jupiter_*` 指标与 Prometheus 栈原生指标（`up`、`kube_*`、`node_*`、`probe_*`）；缺指标的面板放显式「待埋点（承接 change X）」文本面板，不放假曲线。
- 网络策略增量草案：在 `deploy/k8s/network-policies.yaml` 增加 `monitoring` 命名空间 Prometheus → 各业务 Pod 指标端口的 ingress 放行；与 `harden-egress-network` 的 egress 矩阵合并串行，本 change 只给抓取方向（Prometheus → 目标端口）增量，不提前实现 egress 成套设计。
- 验收：`promtool check config/rules`、看板 JSON 合法、`kubeconform` 或 `kubectl apply --dry-run=server`（实施窗口内）、真机 targets 全 up、一次试告警走通 Alertmanager；真机动作 BLOCKED-ON-九江窗口与用户明确批准。

### 指标依赖与本 change 边界表

| 能力或指标 | 2026-12-28 状态 | 承接 change | 对告警/看板的影响 |
| :--- | :--- | :--- | :--- |
| router 拒绝计数、模型请求、caller 并发 | 已上线可抓 | 无（已归档能力） | Virgo #2、#3 与总览看板 `ready` |
| adapter 请求量/延迟/首分片 | 已上线可抓 | 无 | 渠道错误率、TTFT 面板 `ready`（通道一） |
| ledger 6 个 `jupiter_ledger_*` | 已上线，`/metrics` 需 Bearer | 无 | Virgo #11 `partial`（仅有差异事件计数，无偏差量） |
| 容量 4 gauge、`jupiter_drain_excluded_total` | 类存在、零构造 | `complete-capacity-runtime` 第 3 组（未完成） | Virgo #4、#5、#9 与容量看板 `blocked` |
| 七态计数、身份 403/429 | 类存在、零构造；任务 6.2 未勾 | `add-seat-pool-scheduling` | Virgo #1、#7、#10 与调度看板 `blocked` |
| 粘滞率、重绑定、缓存占比、均衡、日池、绑定阻塞 | 无指标 | `add-seat-pool-scheduling` policy 组 + E7/E8 | Virgo #6、#8、#9 `blocked`，阈值待 E7 |
| seat-agent `/metrics` 与 agy-shell 聚合 | 端点不存在 | `harden-agy-runtime` 2.1（未完成） | 通道二看板与 agy 类规则 `blocked` |
| GE 令牌剩余有效期、刷新失败 | 无指标；提案/规格已立 | `add-ge-credential-refresh`（尚无 tasks/design） | 令牌到期规则 `blocked` |
| PAYG 兜底开关状态 | 无代码无指标 | `add-payg-fallback-guard`（仅脚手架） | Virgo #14 `blocked` |
| New API 渠道侧请求数/错误率 | 外部系统，Jupiter 不运维 | 需用户提供只读源或人工对账（E6 8.3） | Virgo #12 `blocked`，渠道错误率暂用 adapter 侧 5xx |
| PG/Redis 内部指标 | 无 exporter | 本 change 仅部署 blackbox TCP 探针；exporter 另议 | 不可达告警 `ready`，内部连接数等面板不做 |
| 日志栈 Loki/Promtail | 据称集群其他命名空间已有，仓库内无引用 | 实施前 `kubectl` 只读核查 | 若可复用，仅在 Grafana 加只读数据源；本 change 不新建日志栈 |

## Non-goals

- 不实现任何服务内埋点：容量、调度、粘滞、缓存、PAYG、GE 令牌、agy 版本等指标的构造与契约登记归上表对应 change；本 change 不改 `services/`、`shared/`、`web/` 代码。
- 不做 Web AlertsPage 前端与 Alertmanager/Prometheus 直连 BFF：AlertsPage live 归 `complete-console-operations`，读调度事件与熔断恢复 API；该 change 已规定规则区/SLO 卡在本栈就绪前显示「数据源未提供」占位。未来若要在控制台直接展示 Alertmanager 告警，需新立 change 设计管理面 BFF、鉴权与审计，本期列为 Non-goal。
- 不制定告警值班/on-call 制度、升级路径与响应 SLA 考核：归 Virgo 长跑阶段与用户运维组织；本 change 只提供技术通道与 runbook 占位。
- 不新建日志栈（Loki/Promtail/ELK）与链路追踪（Tempo/Jaeger）：先核查集群既有 Loki/Promtail，可复用则另立只读数据源接入任务。
- 不选 kube-prometheus-stack Helm 形态：本期采用与 `deploy/k8s` 一致的 raw manifests；Helm 仅作为实施前核查项记录，不引入 Operator/CRD 依赖。
- 不部署 Ingress、TLS 证书管理与公网暴露：Grafana/Alertmanager UI 仅经 `kubectl port-forward` 或集群内访问；证书到期规则只预置表达式，待未来 TLS/Ingress change 产生序列。
- 不在用户批准与九江窗口前执行任何真机动作：不 apply、不建 worktree/分支、不操作集群与凭据。

## Capabilities

### New Capabilities

- `observability-stack`: 九江试点集群可观测栈的行为契约——指标采集完整性与抓取安全、Virgo §12.3 十四条告警规则的全覆盖与待校准标识、缺口指标的诚实 `blocked` 边界、Alertmanager 通知路由与「无凭证不伪造」红线、Grafana 看板对缺失指标的显式占位、TSDB/Grafana 持久化与保留期、抓取网络最小权限、以及真机验收闸门。

## Impact

- 新增目录（批准后的 apply 阶段）：`deploy/k8s/monitoring/`，含 namespace、Prometheus/Alertmanager/Grafana/kube-state-metrics/node-exporter/blackbox 清单、`prometheus.yml`、告警规则文件、Grafana provisioning 与看板 JSON、监控栈 README；`deploy/k8s/network-policies.yaml` 追加抓取放行段（与 `harden-egress-network` 串行合并）。
- 本立项只新增 `openspec/changes/add-observability-stack/` 内四个工件，不修改仓库其他文件。
- 资源影响：新增六个工作负载（Prometheus、Alertmanager 为 StatefulSet，Grafana、kube-state-metrics、blackbox-exporter 为 Deployment，node-exporter 为每节点 DaemonSet）；单份 requests 合计 425m CPU/544Mi 内存、limits 合计 2.2 CPU/约 1.94Gi，DaemonSet 按节点数累加；另加 Prometheus 20Gi、Grafana 2Gi、Alertmanager 1Gi PVC。全部为待压测初值。
- 外部依赖：Harbor 代理缓存需能取到 Prometheus、Alertmanager、Grafana、kube-state-metrics、node-exporter、blackbox-exporter 镜像；通知 webhook/SMTP 与（如复用）Loki 数据源需用户提供信息。
- 合并协调：`deploy/k8s/network-policies.yaml` 与空脚手架 change `harden-egress-network` 存在同文件相交，apply 时串行、后合并方 rebase；告警规则引用的指标名以 `shared/contracts` METRIC_CATALOG 为准，新增指标名由承接 change 先走契约登记，本 change 不私造 `jupiter_*` 指标。
