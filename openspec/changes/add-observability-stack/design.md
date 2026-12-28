# Design

## Context（现状锚点，行号以 2026-12-28 master 为准，可能漂移，实施时以符号为准）

### 需求权威

- Virgo `02_wiki/06_projects/202612_reverse_antigravity/02_architecture/seat_pool_production_design.md` §12.1（约 1372-1384 行）给 SLO 目标；§12.2（约 1386-1415 行）给八类指标台账；§12.3（约 1417-1434 行）给 **14 条告警规则**，是本 change 规则覆盖的唯一权威基线，不得减条。
- §8.3（约 1038-1039 行）给容量初始阈值：连续 3 分钟 `queue_depth > 0` 或 `dispatch_wait_p95 > 5s` 触发扩容建议；`active_target == slot_capacity` 持续 5 分钟触发 Pod 扩容建议。阈值在 E4/E7 后校准（§8.3 末与 O7，约 1271、1086-1089 行）。
- GE access token 有效期约 1 小时、参考脚本每 50 分钟刷新（同文件约 1819 行）；自动刷新实现归 `add-ge-credential-refresh`。

### 部署现状

- `deploy/k8s/` 全部为 raw manifests + `<占位符>` 替换清单 + 单文件 README（424 行）；README:420 明确「不含 HPA、Ingress、TLS、监控栈」。
- 目标环境：九江内网，单机或 3 control-plane + 2 worker，linux/amd64，local-path 类 RWO 存储；in-cluster PG/Redis 的 PVC 模板为 10Gi/5Gi，`storageClassName` 留空走默认 StorageClass（`postgres-redis-incluster.yaml:129-135,244-248`）。
- 镜像占位形如 `<REGISTRY>/<PROJECT>/seat-router:<GIT_SHA>`（`seat-router.yaml:89`），README 替换清单含 `<STORAGE_CLASS_NAME>`、Squid 代理凭据等；内网有公司 Harbor（代理缓存能力在实施前核查）。
- 网络策略现状：`deploy/k8s/network-policies.yaml` 只做 ingress，`default-deny-ingress` 为底，来源限同命名空间 + podSelector；Calico 执行已由 2026-12-28 真实流量实证（README:406-409、e6-verification.md）。egress 成套设计归空脚手架 change `harden-egress-network`。
- 集群据称已有 loki/promtail 跑在其他命名空间，但仓库 `docs/`、`deploy/`、`openspec/` 全量 grep 无任何引用，本 design 不把它当已核实事实。

### 指标端点现状（2026-12-28 读码核对）

| 服务 | 端口 | 端点与鉴权 | 已有指标 |
| :--- | :--- | :--- | :--- |
| seat-router | 3000 | `GET /metrics` 匿名，网络策略限内网（`server.ts:47-48,141`） | `jupiter_request_rejections_total{caller_id,reason=401/403/429/503}`、`jupiter_model_requests_total`、`jupiter_caller_concurrent_rounds` |
| seat-ledger | 3100 | `GET /metrics` 需 admin/ops Bearer（`routes/health.ts:42`，`requireAnyAdmin`，令牌取 `ADMIN_TOKENS/OPS_TOKENS`） | `jupiter_ledger_write_success_total`、`write_failures_total`、`write_dropped_total`、`hung_attempts`、`query_duration_ms`、`reconciliation_diffs_total` |
| assistant-adapter | 3000 | `GET /metrics` 匿名（`server/observability.ts:120`） | `jupiter_model_requests_total{caller_id,model,channel,status}`、`jupiter_request_duration_ms`、`jupiter_request_first_chunk_ms` |
| seat-agent | 8790 | 只有 `/healthz` 与 `/v1/*`（`server.ts`）；无 `/metrics` | 进程内注册表 `src/metrics.ts` 未暴露；端点归 `harden-agy-runtime` 任务 2.1 |
| agy-shell | 回环随机端口 | 仅 `127.0.0.1` 监听（`server.ts:549`）；`GET /internal/metrics` 输出 JSON 快照（`server.ts:485-488`） | 启动失败/健康失败/回合/取消/MCP 超时/用量/RSS 等进程内计数，不能被集群直抓 |
| web-console | 8080 | nginx 静态站，无 `stub_status`/`/metrics`（`web-console.yaml:22`） | 无 |

- `CapacityMetrics`（`capacity-metrics.ts`：`jupiter_slot_capacity`、`jupiter_active_target`、`jupiter_queue_depth`、`jupiter_slot_utilization`）与 `SchedulingMetrics`（`scheduling-metrics.ts`：`jupiter_identity_state_count{state}`、`jupiter_identity_rejections_total{identity_id,reason}`）在非测试源码中无 `new` 点，当前 `/metrics` 不输出这些序列。
- 契约红线：`shared/contracts/src/metrics.ts` 的 METRIC_CATALOG 是唯一已登记指标名来源；新指标名必须由承接 change 先登记，本 change 不私造 `jupiter_*` 名。本文件出现的未登记名一律标「提案名」。

## Decisions

### D1. 部署形态：raw manifests，不选 kube-prometheus-stack Helm

**决定**：用与 `deploy/k8s/` 一致的 raw Kubernetes manifests 自建最小栈，目录 `deploy/k8s/monitoring/`，不部署 Prometheus Operator，不引入 `ServiceMonitor`/`PrometheusRule` CRD。

理由：

1. 现有六个业务清单、网络策略、README 替换清单全部是 raw 形态，没有 Helm release/Chart 目录；引入 Helm 与 CRD 会形成第二套部署纪律。
2. 内网试点的 Helm chart 仓库可达性、集群是否装过 Helm release 均未核实；raw 清单只依赖镜像仓库，且镜像可经 Harbor 代理缓存。
3. 规模小（约 5 个抓取目标、个位数副本），Operator 的多租户分片、自动规则渲染能力用不上；`prometheus.yml` + 规则 ConfigMap 可直接 code review。
4. 规则文件就是 Prometheus 原生 YAML，`promtool check rules` 可在无集群环境离线校验。

**实施前核查任务保留 Helm 选项信息**：任务 1.1 要求只读执行 `helm list -A` 与 `kubectl get crd` 记录现状；若用户在评审时明确改选 kube-prometheus-stack，本 design 的规则表、阈值、通知边界与验收项仍然成立，只需把 D2/D3/D4 的载体换成 CRD，返工面限于部署载体。

### D2. 拓扑：独立 `monitoring` 命名空间，单实例最小高可用

```
[monitoring 命名空间]
  Grafana Deployment(1) ──query──► Prometheus:9090
  Prometheus StatefulSet(1, PVC 20Gi)
     ├── scrape ──► kube-state-metrics:8080/metrics（同 ns，Deployment 1）
     ├── scrape ──► node-exporter:9100（DaemonSet，每节点）
     ├── scrape ──► blackbox-exporter:9115（同 ns）
     │                ├─ tcp connect ► <PG_HOST>:5432、<REDIS_HOST>:6379
     │                └─ http GET   ► seat-router /health/ready
     ├── scrape（跨 ns，经 jupiter 侧 ingress NetworkPolicy 放行）
     │      ├─ seat-router:3000      /metrics（匿名）
     │      ├─ seat-ledger:3100      /metrics（Bearer，credentials_file 挂 Secret）
     │      ├─ assistant-adapter:3000 /metrics（匿名）
     │      └─ seat-agent:8790       /metrics（harden-agy-runtime 2.1 落地后；聚合回环 agy-shell）
     └── rule eval ──► Alertmanager:9093（StatefulSet 1，PVC 1Gi）
                              └─ receiver ──BLOCKED-ON-用户提供──► 飞书/企业微信/邮件
  运维访问：kubectl port-forward svc/grafana 3000、svc/alertmanager 9093（不建 Ingress/TLS）
```

- 独立命名空间理由：监控栈的 Secret（Grafana 密码、ledger OPS token、未来 webhook）、集群级只读 RBAC（kube-state-metrics）、PVC 生命周期与业务负载隔离；卸载监控栈不碰 `jupiter` 命名空间。
- 单实例理由：试点规模与单机存储不支持双副本 TSDB；Prometheus/Alertmanager 短暂中断只影响告警与看板刷新，不影响业务流量。Alertmanager 用 1Gi PVC 持久化 silence/nflog，重启不丢静默。
- 若现场强烈要求全部组件留在 `<NAMESPACE>`：把清单里的 `MONITORING_NAMESPACE` 占位替换为 `<NAMESPACE>`，并删除跨 namespaceSelector 段即可；规则与抓取配置不变。该备选不在本期任务中展开。

### D3. 抓取配置（prometheus.yml）

全局 `scrape_interval: 30s`、`evaluation_interval: 30s`、`scrape_timeout: 10s`。业务目标用 `kubernetes_sd_configs` role `endpoints` 按 Service 名 relabel 保留，自动覆盖多副本（seat-router/adapter 各 2 副本），无需改业务模板加注解。

| Job 名 | 发现方式 | 目标/路径 | 鉴权 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| `prometheus` | static | `localhost:9090/metrics` | 无 | ready |
| `alertmanager` | kubernetes_sd endpoints | `alertmanager:9093/metrics` | 无 | ready |
| `grafana` | kubernetes_sd endpoints | `grafana:3000/metrics` | 无 | ready |
| `kube-state-metrics` | endpoints | `kube-state-metrics:8080/metrics` | 无（RBAC 在 SA） | ready |
| `node-exporter` | kubernetes_sd role pod，匹配 `app.kubernetes.io/name=node-exporter` | `:9100/metrics` | 无 | ready |
| `blackbox-exporter` | endpoints | `blackbox-exporter:9115/metrics` | 无 | ready |
| `seat-router` | endpoints 保 Service `seat-router` | `:3000/metrics` | 无，NetworkPolicy 限源 | ready |
| `seat-ledger` | endpoints 保 Service `seat-ledger` | `:3100/metrics` | `authorization.credentials_file: /etc/prometheus/secrets/ledger-ops-token`（Secret 挂载，禁写进 ConfigMap） | ready（需建 Secret） |
| `assistant-adapter` | endpoints 保 Service `assistant-adapter` | `:3000/metrics` | 无，NetworkPolicy 限源 | ready |
| `seat-agent` | endpoints 保 Service `seat-agent` | `:8790/metrics` | 按 harden-agy-runtime 2.1 与 `/healthz` 同级无 Bearer；若实施时改为有鉴权，同步改 credentials_file | blocked-on harden-agy-runtime 2.1；Service 无 endpoints 时无序列，不产生 down 告警 |
| `blackbox-pg-tcp` | static module `tcp_connect` | `<PG_HOST>:5432` | 无（只做 TCP 可达） | ready（占位符替换后；入站依赖 tasks 2.3/D11 的 blackbox → postgres-incluster 5432 放行） |
| `blackbox-redis-tcp` | static module `tcp_connect` | `<REDIS_HOST>:6379` | 无（TCP 握手不需要 Redis 密码；只证进程/网络可达） | ready（入站依赖 tasks 2.3/D11 的 blackbox → redis-incluster 6379 放行） |
| `blackbox-router-ready` | static module `http_2xx` | `http://seat-router.<NAMESPACE>.svc.cluster.local:3000/health/ready` | 无 | ready（入站依赖 tasks 2.3/D11 的 blackbox → seat-router 3000 放行）；503 时 `probe_success=0`，间接覆盖 PG/Redis 依赖故障 |
| `kubelet-cadvisor`（可选） | role node，`https://<node>:10250/metrics/cadvisor`、`/metrics` | SA token + CA | 实施时按 kubelet 认证实测；不通则只保留 node-exporter 节点级指标，不阻塞主验收 |
| `web-console` | 不抓 | nginx 无指标端点 | — | 未来需要时由 web 变更加 `stub_status` 与 `/metrics` |
| `agy-shell` | 不直接抓 | 仅 `127.0.0.1` 回环 | — | 经 seat-agent `/metrics` 聚合，边界归 harden-agy-runtime |

抓取纪律：

1. 任何 job MUST NOT 在 `prometheus.yml` 内联令牌；ledger token 走 Secret 卷。
2. 标签保持服务端既有低基数口径（caller_id 为登记 ID、model 为授权 pattern、identity_id 有上界）；Prometheus 侧不做 label 扩张。
3. 不抓 New API 命名空间（跨 ns 抓取与 New API 运维边界 C8 冲突）；其请求量核对走人工/未来只读源（见规则 #12）。

### D4. 持久化、保留期与资源初值（全部待压测）

| 组件 | 副本 | 存储 | requests | limits | 说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Prometheus | 1 | PVC 20Gi RWO，`--storage.tsdb.retention.time=15d` | 200m / 256Mi | 1000m / 1Gi | 试点指标量小（约 6 个服务、千级身份序列上限）；15d 覆盖双周观察与 E4 短窗，长跑后按 cardinality 与磁盘实测调 |
| Alertmanager | 1 | PVC 1Gi RWO（silences、nflog） | 50m / 64Mi | 200m / 256Mi | 无状态也可运行，PVC 防重启丢静默 |
| Grafana | 1 | PVC 2Gi RWO（sqlite、用户、插件） | 50m / 64Mi | 500m / 256Mi | 看板主体走 provisioning ConfigMap，PVC 只存运行态 |
| kube-state-metrics | 1 | 无 | 50m / 64Mi | 200m / 256Mi | 集群级只读 List/Watch RBAC |
| node-exporter | DaemonSet | 无（挂 `/proc`、`/sys`、根盘只读） | 50m / 64Mi | 200m / 128Mi | 每节点一份，含 control-plane |
| blackbox-exporter | 1 | 无 | 25m / 32Mi | 100m / 64Mi | 仅 TCP/HTTP 探针 |

单份合计（含一个 node-exporter 实例）requests 425m CPU / 544Mi 内存，limits 2200m（2.2 CPU）/ 1984Mi（约 1.94Gi）；node-exporter 是 DaemonSet，每增加一个节点再累加 50m/64Mi–200m/128Mi。与 `deploy/k8s/README.md:402` 既有纪律一致：全部是保守初值，真机运行 24h 后记录实际占用，压测/长跑后由本 change 或容量 change 调整。本地盘容量告警见 S11。

### D5. 告警命名、标签与注解约定

- Alert 名采用 PascalCase：`Jupiter<域><条件>`，例如 `JupiterIdentity429TwiceIn10m`；不改写 Prometheus 告警名 snake 惯例的可接受性——本 change 统一 PascalCase，与 Alertmanager/看板展示解耦。
- 必带标签：`severity` 取值 `critical`（对应 Virgo 最高/高，通知并呼叫）、`warning`（中）、`info`（低/看门狗）；附加 `virgo_level: highest|high|medium|low` 保留原文级别；`domain` 取 `caller|capacity|continuity|identity|channel1|channel2|infra|entitlement`。
- 每条规则必带注解：`summary`（中文一句话）、`description`（中文写清条件、阈值、「初始值·待校准」标记与 blocked-by 承接 change）、`runbook`（`runbooks/<AlertName>.md` 相对路径，apply 时随清单建占位文件，写处置步骤与 Virgo §12.3 对应行）。
- 规则表达式中的指标名 MUST 来自 METRIC_CATALOG、Prometheus 栈原生指标（`up`、`kube_*`、`node_*`、`probe_*`、`prometheus_*`、`alertmanager_*`）或已上线端点指标。已上线端点指标指服务 `/metrics` 真实输出但尚未登记 METRIC_CATALOG 的名字：已知一例是 seat-ledger 的 6 个 `jupiter_ledger_*`（`services/seat-ledger/src/metrics.ts`），未在 `shared/contracts/src/metrics.ts` 登记，属 `complete-ledger-pipeline` 的契约债，由该 change 补登记；本 change 规则（如 Virgo #11）直接引用现网真实序列，不等待登记。引用既未登记也未上线的提案名仍按 D8 标 blocked，不改名冒充已存在指标。

### D6. Virgo §12.3 十四条规则对照表（权威覆盖，不得减条）

状态含义：`ready` = 所需序列今天已在 `/metrics` 输出；`partial` = 仅部分意图有数据；`blocked` = 依赖未构造/未暴露/未立项指标，规则随指标上线自动生效。阈值凡 Virgo 未给数值者均为初始值·待 E4/E7/E8/长跑校准。

| # | Virgo 规则（条件 / 级别 / 动作） | Alert 名 | expr 意图（实施时对照真实指标名与标签） | for | severity | 依赖与状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | 条款类 403：任一身份出现一次 / 最高 / 冻结通道，呼叫值班 | `JupiterTermsClause403Frozen` | `increase(jupiter_identity_rejections_total{reason="403",error_class="terms_clause"}[1m]) > 0`。`error_class` 是必需的条款/配额/认证分类标签（提案），缺该标签时序列不匹配、规则不触发；不得用裸 `reason="403"` 冒充条款类（配额 403 是预期行为，会误报） | 0m | critical / highest | blocked：counter 类已写但零构造（`SchedulingMetrics`），分类标签与冻结指标归 `add-seat-pool-scheduling` 6.2/熔断指标；冻结动作由既有熔断执行，告警只通知 |
| 2 | 接入方鉴权失败：同一 caller 5 分钟内 401 或 403 超阈值 / 高 / 查密钥泄露、轮换遗漏、授权变更，必要时只停该 caller | `JupiterCallerAuthFailuresHigh` | `sum by(caller_id)(increase(jupiter_request_rejections_total{reason=~"401|403"}[5m])) > 20`（初始阈值 20·待校准；`__anonymous__` 保留，覆盖未鉴权扫描） | 0m（窗口已含 5m） | critical / high | ready：router 三指标已上线；阈值与「只停用 caller」处置的 runbook 引用 admin API |
| 3 | 接入方限流：某 caller 持续触发 RPM 或并发上限 / 中 / 通知 New API 管理员或调配额 | `JupiterCallerRateLimitSustained` | `sum by(caller_id)(increase(jupiter_request_rejections_total{reason="429"}[10m])) > 30`（初始 30·待 E4）且持续；并发维度补 `max by(caller_id)(jupiter_caller_concurrent_rounds) / <caller 并发上限指标> > 0.9`（上限指标为提案，未登记前只用 429 分支） | 5m | warning / medium | partial：429 与并发 gauge ready；caller RPM/并发上限值无指标，blocked-on 配额指标化 |
| 4 | 容量不足：排队或 `dispatch_wait` 超阈值持续 3 分钟 / 高 / 按 §8.3 扩容；无储备或登入失败时停止扩容并查登入 | `JupiterCapacityShortage` | 任一：`max(jupiter_queue_depth) > 0`；`histogram_quantile(0.95, sum(rate(jupiter_dispatch_wait_ms_bucket[5m])) by(le)) > 5000`。5000ms 出自 §12.1/§8.3，初始值·待 E4 | 3m | critical / high | blocked：`jupiter_queue_depth` 属零构造的 `CapacityMetrics`；`jupiter_dispatch_wait_ms` 已登记 catalog 但无构造点；归 `complete-capacity-runtime` 第 3 组与 `add-seat-pool-scheduling` 6.2 |
| 5 | 接近坐席号上限：`active_target` 达 `max_active_identities` 90% / 中 / 评估上限与单身份并发，不自动突破 | `JupiterActiveTargetNearIdentityLimit` | `max(jupiter_active_target) / max(jupiter_max_active_identities) > 0.90`（`jupiter_max_active_identities` 为提案配置 gauge，需 capacity change 登记并暴露） | 5m | warning / medium | blocked：分子零构造，分母无指标；归 `complete-capacity-runtime`（上限配置与 admin API 同源） |
| 6 | 使用不均衡：P90/P50 比值超阈值，或近 7 天零使用身份数超阈值 / 中 / 查出票顺序与储备分组，必要时调权重 | `JupiterIdentityUsageSkew` | 意图 A：`quantile(0.90, jupiter_identity_usage_tokens) / quantile(0.50, jupiter_identity_usage_tokens) > 3`（初始比值 3·待 E8）；意图 B：`count((max_over_time(jupiter_identity_usage_tokens[7d]) or vector(0)) == 0) > 50`（初始 50 个·待 E8）。身份用量序列为提案，优先由台账聚合 recording rule 产生 | 15m | warning / medium | blocked：无 per-identity 用量指标；归 `add-seat-pool-scheduling` policy 组（E3/E8）与 `complete-ledger-pipeline` 聚合 |
| 7 | 日池耗尽异常：通道一当日耗尽占比显著高于历史同时段，或日池持续 429 / 中 / 核对 `daily_cap` 口径与 E8，区分均衡闸与上游硬限 | `JupiterDailyPoolExhaustionAnomaly` | 意图 A：当日 `daily_exhausted_ratio` 对比 7 日同时段基线偏差 > 0.20（20pp 初始·待 E8），用 recording rule 实现；意图 B：`sum(increase(jupiter_identity_rejections_total{reason="429",pool="daily"}[15m])) > 10`（初始 10·待校准；`pool` 标签为提案） | 10m | warning / medium | blocked：`daily_cap`/日池状态与 pool 标签归 `add-seat-pool-scheduling` policy 组（E8）；身份 429 counter 同时依赖 #10 的构造 |
| 8 | 缓存或粘滞恶化：缓存占比较基线降超 5pp，或粘滞保持率低于 99.5% 持续 15 分钟 / 高 / 停止缩容，排查会话键、重绑定、身份回收 | `JupiterStickinessBelowTarget` 与 `JupiterCacheHitRatioDrop` 两条（同一 Virgo 行拆两 alert，共用 runbook） | 粘滞：`min(jupiter_stickiness_ratio) < 0.995`（提案名，初始目标值即 Virgo 值，阈值待 E7 校准）。缓存：`min(jupiter_cache_hit_ratio) < max(jupiter_cache_hit_ratio_baseline_e7) - 0.05`；baseline 由 E7 测得后以 recording rule 或配置常量落地，E7 前不设拍脑袋绝对值 | 15m | critical / high | blocked：粘滞率、缓存占比、E7 基线均无指标；归 `add-seat-pool-scheduling` 6.2 与 E7 验收；缓存 token 原始字段在台账侧（§12.2），聚合归 `complete-ledger-pipeline` |
| 9 | 缩容被粘滞阻塞：大量候选身份存在未过期绑定，`active_target` 无法降到目标值 / 低 / 延长等待或调会话 TTL，不强制迁移活跃会话 | `JupiterScaleDownBlockedByStickyBindings` | 意图：`max(jupiter_scale_down_blocked_candidates) > 10`（提案名，初始 10·待长跑）且 `jupiter_active_target > jupiter_active_target_desired` 持续；两个 gauge 均待登记 | 15m | info / low | blocked：绑定数/缩容目标 gauge 归 `add-seat-pool-scheduling` 6.2 与 `complete-capacity-runtime` 排空/缩容观测 |
| 10 | 429 频率：单身份 10 分钟内两次 / 高 / 该身份进冷却 | `JupiterIdentity429TwiceIn10m` | `sum by(identity_id)(increase(jupiter_identity_rejections_total{reason="429"}[10m])) >= 2` | 0m | critical / high | blocked：同 #1，counter 零构造；冷却动作由调度熔断执行，告警负责通知与 runbook |
| 11 | 坐席额度核对偏差：台账与官方 usage 或推理日志差超阈值 / 中 / 人工核对用量口径与折算系数 | `JupiterEntitlementReconciliationDrift` | 现阶段 ready 分支：`increase(jupiter_ledger_reconciliation_diffs_total[24h]) > 0`（出现对账差异事件即报，初始口径，待长跑改为偏差率/偏差量阈值）。偏差量分支：`abs(jupiter_entitlement_usage_diff) > <阈值>`（提案名，待 `/usage` 自动核对或 E8） | 0m（事件分支） | warning / medium | partial：ledger 差异 counter 已暴露（Bearer 抓取）；官方 usage 核对当前是人工/脚本流程（§12.2 第 2 层），自动偏差量 blocked-on 额度核对自动化 |
| 12 | 两侧请求量偏差：同窗口 New API 渠道请求数与本项目接收数差超阈值 / 中 / 查网络、超时、重试，不做员工账单调整 | `JupiterTwoSideVolumeDrift` | 意图：`abs(sum(increase(newapi_channel_requests_total[1h])) - sum(increase(jupiter_model_requests_total[1h]))) / sum(increase(newapi_channel_requests_total[1h])) > 0.05`（5% 初始·待 E6 8.3 与长跑；`newapi_*` 为提案名） | 15m | warning / medium | blocked：New API 不在本仓运维（C8），无 Prometheus 源；初期在 runbook 固化 E6 8.3 人工逐请求/聚合核对（`add-platform-foundation/e6-verification.md`），未来经用户批准的只读 API/DB 源再实现 |
| 13 | agy 版本变化：金丝雀版本与基线不一致 / 中 / 暂停通道二，跑回归 | `JupiterAgyVersionDrift` | 主表达式（提案）：`count by(version)(jupiter_agy_version_info{track="canary"}) ...` 与基线标签比较，不一致持续 10m。过渡表达式（本栈可直接用）：`count by(image)(kube_pod_container_info{namespace="<NAMESPACE>",container="seat-agent"}) > 1` 持续 30m（覆盖正常滚动窗口，仅金丝雀长跑分叉时触发） | 10m（主）/30m（过渡） | warning / medium | partial：过渡规则 ready（kube-state-metrics）但镜像 tag 不等于 agy 内嵌版本；精确版本 gauge 归 `harden-agy-runtime`（其任务 2.1 七信号未含版本，需在该 change 追加并登记契约） |
| 14 | PAYG 开关：超额按量付费被打开 / 高 / 关闭并排查 | `JupiterPaygFallbackEnabled` | `max(jupiter_payg_fallback_enabled) == 1`（提案名，gauge 1=开启） | 1m | critical / high | blocked：`add-payg-fallback-guard` 仅脚手架（无 proposal/tasks/代码），指标名与开关实现以该 change 为准；规则先加载，序列缺失时不触发 |

**覆盖自检**：Virgo §12.3 表共 14 行，上表 #1-#14 一一对应；#8 拆为两个 alert 名，落地规则总数在该组为 15 条，不减条。

### D7. 补充基础设施与点名规则（非 Virgo 14 条，来自任务点名与集群运维基线）

这些规则与 Virgo 规则分在不同 rule group（`jupiter-infra.rules`），避免声称它们出自 §12.3。

| Alert 名 | expr 意图 | for | severity | 状态/依赖 |
| :--- | :--- | :--- | :--- | :--- |
| `JupiterScrapeTargetDown` | `up{job!~"prometheus"} == 0` | 5m | critical | ready：本栈自监控；无 endpoints 的未部署 job 无 `up` 序列，不会误报 |
| `JupiterWatchdog` | `vector(1)` | 1m | info | ready：恒触发看门狗，用于验证规则求值→Alertmanager→UI 链路；路由到无外部集成的 default receiver |
| `JupiterMonitoringReloadFailed` | `prometheus_config_last_reload_successful == 0` 或 `alertmanager_config_last_reload_successful == 0` | 5m | critical | ready |
| `JupiterPodRestartSpike` | `increase(kube_pod_container_status_restarts_total{namespace="<NAMESPACE>"}[15m]) > 3`（初始 3 次·待校准） | 0m | warning | ready：kube-state-metrics |
| `JupiterWorkloadUnavailable` | `kube_deployment_status_replicas_available{namespace="<NAMESPACE>"} < kube_deployment_spec_replicas{namespace="<NAMESPACE>"}` | 5m | critical | ready |
| `JupiterPodReadyFailing` | `kube_pod_status_ready{namespace="<NAMESPACE>",condition="false"} == 1`（排除 Successful Job Pod，实施时按 `job`/owner 标签过滤） | 10m | critical | ready：router/adapter 不就绪常由 PG/Redis 依赖引起，与 S6 互补 |
| `JupiterDependencyProbeFailed` | `probe_success{job=~"blackbox-pg-tcp|blackbox-redis-tcp|blackbox-router-ready"} == 0` | 2m | critical | ready：blackbox；PG/Redis 不可达与 router readiness 503 均覆盖；TCP 探针不验证密码与查询能力，深度探测待未来 exporter |
| `JupiterOverload503Surge` | `sum(increase(jupiter_request_rejections_total{reason="503"}[5m])) > 10`（初始 10·待 E4/长跑） | 2m | warning | ready：router 已暴露 reason=503 计数；覆盖租约/并发耗尽的对外症状；租约数本身无指标，提案 `jupiter_dispatch_active_leases` 归调度/capacity change，届时补 `JupiterLeaseAnomaly` |
| `JupiterChannel1ErrorRateHigh` | `sum(rate(jupiter_model_requests_total{channel="channel1",status=~"5.."}[5m])) / sum(rate(jupiter_model_requests_total{channel="channel1"}[5m])) > 0.05`（5% 初始·待 E6/长跑校准；无流量时不触发） | 10m | warning | ready：adapter 指标含 channel/status 标签；New API 侧渠道错误率仍归 #12 |
| `JupiterGeTokenRefreshFailing` | 分支一：`increase(jupiter_ge_token_refresh_failures_total[15m]) > 0`；分支二：`jupiter_ge_token_expires_in_seconds < 600`（1h 有效期、50 分钟刷新点，剩余 10 分钟为初始阈值） | 0m / 5m | critical | blocked：指标名以 `add-ge-credential-refresh` 契约登记为准，本规则先按提案名加载 |
| `JupiterCertificateExpiringSoon` | `probe_ssl_earliest_cert_expiry - time() < 14*86400`（warning）与 `< 3*86400`（critical）两条 | 10m | warning/critical | blocked-on Ingress/TLS change：当前集群无 HTTPS 探针目标，规则无序列；不做假证书监控 |
| `JupiterMonitoringStorageNearFull` | `min(node_filesystem_avail_bytes{mountpoint=~"/|/data"} / node_filesystem_size_bytes{mountpoint=~"/|/data"}) < 0.15`（15% 初始·待压测） | 10m | warning | ready：node-exporter；local-path PVC 落在节点文件系统，覆盖 TSDB 与业务 PVC 所在盘 |
| `JupiterPgBackupMissing` | 意图：`time() - max(jupiter_pg_backup_last_success_timestamp_seconds) > 86400` | 1h | warning | 本期不落地（blocked/waived）：试点 in-cluster PG/Redis 无备份（README 明示），也无备份指标；runbook 登记「试点无备份、生产前必须由部署 change 引入备份与指标」，不造假序列 |

### D8. 规则文件组织与 blocked 规则的惰性生效

apply 阶段在 `deploy/k8s/monitoring/prometheus/rules/` 交付两个文件，由 `prometheus-rule-files` ConfigMap 挂载到 `/etc/prometheus/rules/`，`rule_files: [/etc/prometheus/rules/*.yml]`：

- `jupiter-virgo-alerts.yml`：D6 的 15 条 alert（#8 拆两条），分 group `jupiter-virgo`。
- `jupiter-infra-alerts.yml`：D7 的补充规则，分 group `jupiter-infra`。

blocked 规则与 ready 规则一起加载，不做注释隔离。理由：Prometheus 对引用当前不存在指标的规则正常加载（`promtool check rules` 只校验语法与标签），序列缺失时表达式结果为空、告警不触发；承接 change 让指标上线后，同一规则无需改监控栈即自动生效，满足「缺口指标上线后规则自动生效」。纪律：

1. blocked 规则 MUST 在本 design 表与规则文件的 `annotations.blocked_by`（或文件头注释）写明承接 change 与提案指标名。
2. 禁止用 `absent(<missing_metric>) == 1` 一类表达式把「指标还没做」变成告警噪声；指标缺失是已知立项状态，不是运行故障。
3. 真机验收时通过 Prometheus `/api/v1/rules` 逐条记录状态：ready 规则应为 inactive/pending 正常态，blocked 规则允许健康空转；若某 blocked 规则因标签拼写错误产生 `evaluation_error`，必须在 apply 阶段修正表达式或临时移出加载集并在 tasks 记录，不允许带求值错误收尾。

### D9. Alertmanager 路由、分组、抑制、静默与通知占位

apply 阶段交付 `alertmanager.yml`  ConfigMap，初始版本**不包含任何真实 webhook URL、SMTP 密码或密钥**：

```yaml
route:
  receiver: default-log-only
  group_by: ["alertname", "severity", "namespace"]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers: ["severity=critical"]
      receiver: default-log-only   # 用户提供接收器后切到 critical-notify
      group_wait: 10s
      repeat_interval: 1h
    - matchers: ["severity=info"]
      receiver: default-log-only
      repeat_interval: 12h
receivers:
  - name: default-log-only         # 无任何 *_configs：告警只进 Alertmanager UI 与日志
inhibit_rules:
  - source_matchers: ["alertname=JupiterDependencyProbeFailed", "severity=critical"]
    target_matchers: ["severity=warning"]
    equal: ["namespace"]
  - source_matchers: ["alertname=JupiterScrapeTargetDown"]
    target_matchers:
      - 'alertname=~"JupiterPodReadyFailing|JupiterWorkloadUnavailable"'
    equal: ["namespace"]   # 实施时按规则实际携带的 namespace/job 标签对齐 equal
```

通知通道选型（BLOCKED-ON-用户提供，任务 4.1）：

| 选项 | Alertmanager 支持方式 | 需要用户提供 | 备注 |
| :--- | :--- | :--- | :--- |
| 飞书群机器人 | 原生 webhook 报文不兼容，需轻量转接器（apply 时选开源镜像并钉 digest，或集群内极简转换服务，另立评审） | 机器人 webhook URL、签名密钥（若启用） | 用户环境有 lark-cli 技能，但集群告警 webhook 与 lark-cli 凭证不是一回事，不能复用 |
| 企业微信群机器人 | 同上需转接器；或用原生 `wechat_configs`（企业应用） | webhook URL 或 corp_id/agent_id/secret | 二选一由用户定 |
| 邮件 | 原生 `email_configs` | SMTP host/port、发件账号、密码 Secret、收件人列表 | 内网 SMTP 可达性需现场核查 |
| 暂不接外部通道 | `default-log-only` | 无 | 告警在 Alertmanager UI（port-forward 9093）、Prometheus Alerts 页与组件日志可见；满足立项与试告警验收，不满足 Virgo「触达 <3 分钟」，该 SLO 待接收器就绪后才算达成 |

其他纪律：

- 静默：变更/维护窗口用 Alertmanager UI 或 `amtool silence add` 按 matcher 设置，PVC 持久化；禁止改规则文件做临时静默。
- 分组抑制只做上表两条保守规则，避免上游故障时抑制掉条款 403 这类独立关键告警（`JupiterTermsClause403Frozen` 不被依赖类告警抑制）。
- webhook/SMTP 凭据放 Secret（`alertmanager-notification-secret`），`alertmanager.yml` 用 `*_file` 引用或由 init 渲染；仓库只留 `<WEBHOOK_URL_PLACEHOLDER>`。
- 与 AlertsPage 边界：控制台 AlertsPage 不查询 Alertmanager/Prometheus（见 proposal Non-goals 与 `complete-console-operations/specs/admin-console/spec.md:101`）；本栈不提供面向浏览器的查询 BFF。Alertmanager/Prometheus UI 仅经 port-forward 给运维。

### D10. Grafana 看板与「待埋点」诚实占位

Grafana 用 provisioning：ConfigMap `grafana-dashboards` 挂 JSON 到 `/var/lib/grafana/dashboards`，`grafana-dashboard-provider` ConfigMap 指向该目录；数据源 Prometheus 经 provisioning 指向 `http://prometheus:9090`。关闭匿名访问与自助注册，admin 密码来自 Secret（D12）。

交付六块看板（JSON 文件名 apply 时定，下列为内容契约）：

| 看板 | 就绪面板（今天有数据） | 显式「待埋点」面板（文本面板，注明承接 change） |
| :--- | :--- | :--- |
| 平台总览 `jupiter-overview` | 各 caller 请求速率、401/403/429/503 拒绝速率与占比、caller 在途并发、adapter 端到端/首分片 p50/p95（`jupiter_request_duration_ms`、`jupiter_request_first_chunk_ms`） | router 侧延迟直方图（catalog 有 `jupiter_request_duration_ms` 但仅 adapter 构造；router 埋点归后续 change） |
| 坐席池与调度 `jupiter-pool-scheduling` | 无（仅看板框架与变量） | 七态身份数、身份 403/429、粘滞率、重绑定、会话重建、冷却、租约/活跃会话：全部标 add-seat-pool-scheduling 6.2 / harden-agy-runtime |
| 容量与排空 `jupiter-capacity-drain` | 无 | `slot_capacity/active_target/queue_depth/slot_utilization`、dispatch_wait p95、drain_excluded、排空任务态：标 complete-capacity-runtime 第 3 组 |
| 通道一 adapter/GE `jupiter-channel1-ge` | adapter 请求量、状态码、错误率（S8 同源）、TTFT/端到端延迟、caller/model 下钻 | GE 令牌剩余有效期/刷新失败（add-ge-credential-refresh）、Squid 出口成功率（无指标，harden-egress-network 后议；当前仅在文本面板给 Squid 日志核查入口） |
| 通道二 agy/seat-agent `jupiter-channel2-agy` | 无（seat-agent 未部署且无 /metrics） | agy 回合耗时/取消/MCP 超时/健康失败/RSS/进程启动失败、版本漂移：标 harden-agy-runtime 2.1 与 #13 版本指标 |
| PG/Redis 与集群基础 `jupiter-infra` | blackbox 探针成功/延迟、节点 CPU/内存/磁盘（node-exporter）、Pod 重启/副本/就绪（kube-state-metrics）、Prometheus TSDB 目标数与抓取耗时 | PG 连接数/慢查询、Redis 内存/命中（需 exporter，本期不部署）、备份状态（S13） |

看板纪律：

1. 每个面板的 PromQL MUST 只引用已登记指标或栈原生指标；缺指标的位置用 text 面板写「待埋点：<语义>（承接 <change>）」，MUST NOT 用其他指标曲线顶替或写 mock 数据。
2. 看板 JSON MUST 为合法 JSON（任务 4.4 用解析器校验），并含 `__inputs` 为空、数据源用固定 uid `prometheus`，避免导入时手工选源。
3. 阈值线（如 99.5%、5s、5pp）在面板上标注「初始值·待校准」，与告警表一致。

### D11. NetworkPolicy 增量草案（抓取方向最小放行）

在 `deploy/k8s/network-policies.yaml` 文末新增「监控抓取放行」段（apply 阶段写入；本设计只给草案，不在本 change 目录外改文件）。方向是 `monitoring` 命名空间标签 `app.kubernetes.io/name=prometheus` 的 Pod 主动连业务 Pod 的指标端口；业务侧 ingress 策略放行来源。代表性草案（ledger，端口 3100）：

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-monitoring-prometheus-to-seat-ledger-metrics
  namespace: <NAMESPACE>
  labels:
    app.kubernetes.io/part-of: jupiter
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: seat-ledger
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
          podSelector:
            matchLabels:
              app.kubernetes.io/name: prometheus
      ports:
        - port: 3100
          protocol: TCP
```

同构策略共七条：前四条是 Prometheus（源标签 `app.kubernetes.io/name: prometheus`）→ seat-router 3000、assistant-adapter 3000、seat-ledger 3100、seat-agent 8790（目标缺失时策略空转无副作用）；后三条是 blackbox 探针放行，源为 monitoring 命名空间的 blackbox-exporter（`app.kubernetes.io/name: blackbox-exporter`）与 Prometheus 两类 podSelector 并列，目标为 jupiter 命名空间 postgres-incluster 5432、redis-incluster 6379、seat-router 3000，覆盖 `blackbox-pg-tcp`、`blackbox-redis-tcp`、`blackbox-router-ready` 三个探针 job 的入站。缺这三条时，既有 `allow-apps-to-postgres`、`allow-seat-router-to-redis`、`allow-web-console-to-seat-router` 只放行业务调用方，blackbox 探针会被 default-deny-ingress 拦截，`probe_success` 恒 0、`JupiterDependencyProbeFailed` 永久误报，与验收 5.3 矛盾。

监控命名空间本 change MUST 同时交付闭环：`default-deny-ingress`（空 podSelector）加栈内互抓放行（Prometheus → Alertmanager 9093、Grafana 3000、kube-state-metrics 8080、node-exporter 9100、blackbox-exporter 9115）。全栈组件由本 change 交付，策略随清单一并 apply，不留「监控命名空间无 ingress 管控」的缺口；spec「抓取网络最小权限与 egress 协调」按此口径写成 MUST。

egress 协调：现有网络策略只有 ingress，业务命名空间无 egress 限制；Prometheus 跨节点抓 kubelet/node-exporter、blackbox 连 PG/Redis 与未来 Alertmanager 出公网 webhook 在 egress 成套设计（`harden-egress-network`）落地前不受阻。该 change 开工时，本 change 提供的事实清单为：Prometheus egress 目标 = 同 ns 9090/9100/8080/9115、jupiter ns 3000/3100/8790、PG 5432、Redis 6379、节点 kubelet 10250；Alertmanager egress = 飞书/企微/SMTP 端点（可能经 Squid `proxy_url`）。两份清单合并串行，后合并方 rebase `network-policies.yaml`。

### D12. 安全设计

- Grafana：Secret `grafana-admin-secret` 存 `admin-user`/`admin-password`（密码 apply 时生成或用户提供，禁止入库）；清单设 `GF_AUTH_ANONYMOUS_ENABLED=false`、`GF_USERS_ALLOW_SIGN_UP=false`；仅 port-forward/集群内访问，不建 Ingress。
- seat-ledger 抓取令牌：建议现场新建一枚专用 OPS token 放入 `seat-ledger-secret` 的 `OPS_TOKENS`（或复用现有 OPS token），再写入 `prometheus-scrape-secret` 的 `ledger-ops-token` 键；Prometheus 以 `authorization.credentials_file` 读取；令牌轮换按 runbook 同步两处并 `rollout restart prometheus`（或用 subPath 挂载自动更新后 reload）。
- 通知凭据：webhook URL/SMTP 密码只进 `alertmanager-notification-secret`，Git 中只允许占位符；若用户提供的飞书 URL 本身含签名密钥，按密钥对待，不写入 design/tasks 完成记录。
- 镜像：全部镜像在 apply 时取 digest（`docker buildx imagetools inspect` 或 Harbor 界面），清单用 `image: ...@sha256:<digest>` 并保留 tag 注释；Harbor 代理缓存项目覆盖 docker.io（prom、grafana）、quay.io（node-exporter）、registry.k8s.io（kube-state-metrics）；无法走代理时由用户提供离线镜像 tar 与 digest。
- RBAC：Prometheus SA 仅授 nodes/services/endpoints/pods 的 get/list/watch 与 `/metrics` 抓取所需；kube-state-metrics 用官方只读 ClusterRole；不授 secrets 列举（ledger token 用直接挂载的 Secret 卷，不经过 list）。
- 数据红线：指标标签不含 APIKey、令牌、提示词、员工身份（既有契约已约束）；本栈不采集日志正文与请求体。

### D13. 验收设计（命令与预期）

1. 离线（批准后 apply 前，可在构建机执行）：`promtool check config prometheus.yml` 预期 `SUCCESS: ... is valid prometheus config file`；`promtool check rules rules/*.yml` 预期每条文件 `SUCCESS: N rules found`；六个看板 JSON 经 `node -e "JSON.parse(require('fs').readFileSync(...))"` 或 `python3 -m json.tool` 校验退出码 0；`kubeconform -strict`（若现场可装）或 `yamllint` 对全部清单无 error。
2. 集群预检（任务 1.1，只读）：`kubectl config current-context` 确认为九江上下文；`kubectl get nodes -o wide` 核对节点数/arch；`kubectl get storageclass` 确认默认或 local-path；`kubectl get ns` 确认无同名 `monitoring` 与既有 Prometheus；`kubectl get pods -A | grep -Ei 'prom|grafana|loki|promtail'` 记录可复用日志栈；`helm list -A` 与 `kubectl get crd | grep -i monitor` 记录 Helm/Operator 现状。
3. 服务端预检：`kubectl apply --dry-run=server -f deploy/k8s/monitoring/` 预期全部 `created (dry run)`/`configured (dry run)` 无 schema 错误（需连集群，归入九江窗口）。
4. 部署后：`kubectl -n monitoring get pods` 全部 Running/Ready；`kubectl -n monitoring port-forward svc/prometheus 9090` 后 `curl -s localhost:9090/api/v1/targets | jq '.data.activeTargets[] | {job,health}'`，预期所有已部署服务 job `health=up`；seat-agent 在其部署前无 target 属预期。
5. 规则：`curl -s localhost:9090/api/v1/rules | jq '.data.groups[].rules[] | select(.type=="alerting") | .name'` 输出包含 D6/D7 全部 alert 名；blocked 规则 `health` 为 `ok` 且无求值错误。
6. 试告警：`JupiterWatchdog` 持续 firing 并出现在 Alertmanager UI；或 `amtool alert add jupiter_test_alert severity=info` 后在 UI 看到分组；接收器就绪后用一条 severity=critical 测试规则/`amtool` 验证飞书/邮件触达，记录端到端耗时（Virgo 目标 <3 分钟）。
7. 资源与保留：运行 24h 后记录 Prometheus 内存/CPU、TSDB 大小与 target 基数（`prometheus_tsdb_head_series`）；核对 retention 配置为 15d；满 15 天的实际删除在长跑阶段确认，本期只验证配置与文件滚动。

## Dependency Graph（与其他 change 的依赖图和合并顺序）

```
已归档：platform-contracts(METRIC_CATALOG)、k8s-deployment、admin-console
   │
   ├─ complete-capacity-runtime ──► 容量 4 gauge + drain 指标（任务 3.x，未完成）─┐
   ├─ add-seat-pool-scheduling ───► 七态/身份拒绝/粘滞/均衡/日池指标（6.2 未勾）──┤
   ├─ harden-agy-runtime ─────────► seat-agent /metrics + agy-shell 聚合（2.1）──┤
   ├─ add-ge-credential-refresh ──► GE 令牌指标（提案/规格已立，tasks 未写）──────┤
   ├─ add-payg-fallback-guard ────► PAYG gauge（仅脚手架）──────────────────────┤
   ├─ complete-ledger-pipeline ───► 台账聚合/缓存 token 指标（潜在）─────────────┤
   │                                                                             ▼
   │                                              add-observability-stack（本 change）
   │                                                栈 + 抓取 + 14 规则 + 看板 + 通知
   │                                                                             │
   ├─ harden-egress-network ◄─ egress 事实清单合并串行（network-policies.yaml）──┘
   └─ complete-console-operations ► AlertsPage 保持 MissingDataSource 占位；
                                    未来 Alertmanager BFF 需新 change（非本期）
```

合并纪律：

- 本 change 可在所有埋点 change 之前独立 apply：ready 指标先采，blocked 规则空转。
- 指标契约合并顺序：承接 change 先在 `shared/contracts/src/metrics.ts` 登记新名并通过契约测试，本 change 规则文件若需把提案名换成正式名，在该承接 change 的联调轮或本 change 后续修订中 rebase；不允许本 change 先私造 `jupiter_*` 名。
- `deploy/k8s/network-policies.yaml` 与 `harden-egress-network` 同文件相交，apply 串行：建议本 change 的抓取放行段先以独立文件 `deploy/k8s/monitoring/networkpolicy-scrape.yaml` 交付（用独立 `kind: NetworkPolicy` 资源，不编辑现有文件），从物理上避开冲突；是否合并进主文件由评审决定。

## Risks（风险与缓解）

1. **覆盖错觉**：14 条规则中多数 blocked，评审可能误以为告警已全覆盖。缓解：proposal 依赖表、本 design 状态列、spec 的 blocked 边界需求、tasks 3.x 逐条状态回填、验收 5 条规则清单五处一致；看板缺指标一律文本占位。
2. **阈值噪声**：#2/#3/S3/S7/S8 初始阈值无现场分布依据，可能误报或漏报。缓解：全部注解标「初始值·待校准」，接收器未就绪前不呼叫值班；E4/E7/长跑后用真实 `increase` 分布调参，调参记录回写本目录。
3. **ledger 令牌轮换导致抓取中断**：缓解：专用 OPS token + `JupiterScrapeTargetDown` 5 分钟告警；runbook 写同步 Secret 与 reload 步骤。
4. **单机磁盘增长**：缓解：15d 保留 + 20Gi PVC + S11 15% 磁盘告警 + 24h 基数复核；必要时缩短保留或扩 PVC（local-path 节点盘）。
5. **内网镜像不可达**：缓解：任务 1.2 预检 Harbor 代理与 digest；退路为离线镜像 tar 导入，不修改清单结构。
6. **通知渠道凭证缺失或泄露**：缓解：无凭证 default receiver 合法运行；密钥只走 Secret；仓库扫描不允许真实 webhook/密码。
7. **kube-state-metrics RBAC 过宽争议**：缓解：官方只读 ClusterRole，评审留痕；若安全评审拒绝集群级 RBAC，退路是只用 node-exporter + blackbox + 服务自身指标，Pod 类规则（S3-S5）降级为 blocked 并在 design 修订。
8. **并行会话/change 冲突**：`network-policies.yaml`、契约指标文件、`deploy/k8s/README.md` 都是多 change 热点；本立项只写 change 目录，apply 阶段按全局 worktree 纪律与串行合并执行。

## Rollback（回滚）

- 监控栈独立命名空间：`kubectl delete namespace monitoring` 即移除全部栈组件与 PVC（PVC 删除前确认 Grafana 看板 JSON 已在 Git/change 目录留存）；业务服务零改动、零重启。
- 网络增量：删除 `allow-monitoring-*` NetworkPolicy（或独立的 `networkpolicy-scrape.yaml`），业务侧恢复 default-deny 原状态。
- 规则热回滚：规则 ConfigMap 随 Git 回退后 `kubectl rollout restart statefulset/prometheus -n monitoring`（或 POST `/-/reload`）；错误规则不影响业务，只影响告警求值。
- 通知回滚：Alertmanager 配置回退到 `default-log-only` 并 reload，即停止全部外发；Secret 删除不影响业务。
- 本 change 不涉及数据库 schema、业务配置与流量路径，无数据回滚负担。
