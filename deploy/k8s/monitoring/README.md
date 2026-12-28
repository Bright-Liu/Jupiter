# Jupiter 监控栈部署模板（add-observability-stack）

本目录是观测栈在九江内网 k8s 的部署模板：Prometheus（抓取与规则求值）、
Alertmanager（告警路由与静默）、Grafana（看板）与三个 exporter。形态为
raw manifests，与上级目录 `deploy/k8s/` 一致；本仓库不保存任何真实凭证、
令牌、webhook 或内网地址。设计依据
`openspec/changes/add-observability-stack/design.md`（下文按 design D1-D13
引用其决策编号）。

| 文件 | 内容 |
| :--- | :--- |
| `00-namespace.yaml` | 监控命名空间（design D2） |
| `prometheus.yaml` | ServiceAccount + 只读 ClusterRole/Binding + StatefulSet(1 副本, PVC 20Gi) + ClusterIP/headless 双 Service |
| `alertmanager.yaml` | StatefulSet(1 副本, PVC 1Gi) + ClusterIP/headless 双 Service |
| `grafana.yaml` | 管理员 Secret + 独立 PVC(2Gi) + Deployment(1 副本) + Service |
| `kube-state-metrics.yaml` | ServiceAccount + 裁剪版只读 ClusterRole/Binding + Deployment(1 副本) + Service |
| `node-exporter.yaml` | DaemonSet（每节点一份，含 control-plane，不建 Service） |
| `blackbox-exporter.yaml` | 探针模块 ConfigMap + Deployment(1 副本) + Service |

配套清单由同 change 交付、不在上表：`prometheus.yml` 与告警规则文件
（制成 ConfigMap `prometheus-config` / `prometheus-rule-files`）、
`alertmanager.yml`（ConfigMap `alertmanager-config`）、Grafana provisioning
（ConfigMap `grafana-datasources` / `grafana-dashboard-provider` /
`grafana-dashboards`）、抓取令牌 Secret `prometheus-scrape-secret`、
抓取放行策略 `networkpolicy-scrape.yaml`。apply 前确认这些文件都在本目录。

## 组件拓扑（design D2）

```
[monitoring 命名空间]
  Grafana:3000 ──query──► Prometheus:9090
  Prometheus StatefulSet(1, PVC 20Gi, retention 15d)
     ├── scrape ──► kube-state-metrics:8080（同 ns，kube_* 序列）
     ├── scrape ──► node-exporter:9100（DaemonSet，每节点，Pod IP 直抓）
     ├── scrape ──► blackbox-exporter:9115（同 ns）
     │                ├─ tcp ► <PG_HOST>:5432、<REDIS_HOST>:6379
     │                └─ http ► seat-router /health/ready
     ├── scrape（跨 ns，经 networkpolicy-scrape.yaml 放行）
     │      ├─ seat-router:3000 /metrics（匿名）
     │      ├─ seat-ledger:3100 /metrics（Bearer，令牌走 Secret 卷）
     │      ├─ assistant-adapter:3000 /metrics（匿名）
     │      └─ seat-agent:8790 /metrics（harden-agy-runtime 2.1 落地后）
     └── rule eval ──► Alertmanager:9093（StatefulSet 1，PVC 1Gi）
                              └─ receiver default-log-only（外部通知 BLOCKED-ON-用户）
  运维访问：kubectl port-forward svc/grafana 3000、svc/prometheus 9090、
            svc/alertmanager 9093（不建 Ingress/TLS）
```

单副本理由：试点规模与单机存储不支持双副本 TSDB；Prometheus/Alertmanager
短暂中断只影响告警与看板刷新，不影响业务流量。

## 镜像与 digest

六个镜像全部钉 digest（约束：禁止 `latest` 或仅浮动 tag）。tag 写在清单
注释行，`image:` 字段只出现 digest，防同名 tag 被覆盖后部署漂移。

| 上游镜像:tag | sha256 digest（摘要前缀） | 清单内写法 |
| :--- | :--- | :--- |
| prom/prometheus:v3.17.0（docker.io） | `a6f2ddb4d32d78318cb4b13444db5bc15121785be19b74599ae1067a9a20761c` | `<REGISTRY>/<PROJECT>/prom/prometheus@sha256:a6f2…`（prometheus.yaml） |
| prom/alertmanager:v0.35.1（docker.io） | `4e3d029e69c7f61dd53a2b31a3dc427a2b81736cffca185c0854075e07969e36` | `<REGISTRY>/<PROJECT>/prom/alertmanager@sha256:4e3d…`（alertmanager.yaml） |
| grafana/grafana:12.4.18（docker.io） | `89a5cff883122647a8e6bedd628d747264cc657c0bdedc04e9e281388bff8dcc` | `<REGISTRY>/<PROJECT>/grafana/grafana@sha256:89a5…`（grafana.yaml） |
| registry.k8s.io/kube-state-metrics/kube-state-metrics:v2.18.0 | `1545919b72e3ae035454fc054131e8d0f14b42ef6fc5b2ad5c751cafa6b2130e` | `<REGISTRY>/<PROJECT>/kube-state-metrics/kube-state-metrics@sha256:1545…`（kube-state-metrics.yaml） |
| quay.io/prometheus/node-exporter:v1.13.1 | `011e2d12c5bff759b90804bda642664775d7b4b127bf5148539bb82d3f590bb7` | `<REGISTRY>/<PROJECT>/prometheus/node-exporter@sha256:011e…`（node-exporter.yaml） |
| prom/blackbox-exporter:v0.30.0（docker.io） | `a4b19cef2800d1ab47dd77f7feb9cd9295d45419b0354339f45c912358b5286e` | `<REGISTRY>/<PROJECT>/prom/blackbox-exporter@sha256:a4b1…`（blackbox-exporter.yaml） |

digest 核实方式（tasks 1.2，只取不推）：

```bash
docker buildx imagetools inspect prom/prometheus:v3.17.0
# 期望末尾输出 Digest: sha256:a6f2ddb4d32d78318cb4b13444db5bc15121785be19b74599ae1067a9a20761c
# 其余五个镜像同理，Digest 行逐个与上表比对
```

### Harbor 代理缓存路径

`<REGISTRY>/<PROJECT>` 须由现场按 Harbor 代理缓存项目替换。三个上游
registry（docker.io、quay.io、registry.k8s.io）可能需要不同的 Harbor 代理
项目路径：docker.io 的镜像（prom/prometheus 等）走一个代理项目，quay.io 的
node-exporter 与 registry.k8s.io 的 kube-state-metrics 可能各走各的项目。
tasks 1.2 预检时逐个确认代理路径，再按上表第三列把六个 image 行替换到位。
清单里的写法以「上游路径直接拼在 `<REGISTRY>/<PROJECT>/` 之后」为基准，
现场按实际代理项目调整前缀即可，digest 段不动。

离线退路：某上游镜像无法经 Harbor 代理时，由用户提供离线镜像 tar
（构建机 `docker save` 导出，连同 digest 记录一并交接），导入现场
registry 后把对应 image 行换成现场坐标；digest 与上表一致即同一镜像。

## 占位符替换清单

每个占位符都要清零，残留 `<` 的模板不应提交回仓库。

| 占位符 | 出现文件 | 取什么值、来源 |
| :--- | :--- | :--- |
| `<MONITORING_NAMESPACE>` | 本目录全部文件 | 监控命名空间名，缺省 `monitoring`；networkpolicy-scrape.yaml 的 namespaceSelector（`kubernetes.io/metadata.name`）须用同一个值 |
| `<NAMESPACE>` | prometheus.yml（blackbox-router-ready 静态目标） | 业务命名空间名，与上级 `deploy/k8s/README.md` 的同名占位符同值 |
| `<REGISTRY>/<PROJECT>` | 本目录六个 workload 文件 | Harbor 代理缓存项目路径；三个上游 registry 可能各不相同，见「Harbor 代理缓存路径」节 |
| `<LEDGER_OPS_TOKEN>` | prometheus-scrape-secret 清单（key `ledger-ops-token`） | 现场为监控抓取新建的专用 OPS token，须同时登记进 seat-ledger Secret 的 `OPS_TOKENS` 逗号列表（design D12）；轮换步骤见下文专节 |
| `<GRAFANA_ADMIN_USER>` / `<GRAFANA_ADMIN_PASSWORD>` | grafana.yaml | Grafana 管理员账号与密码；密码 apply 时生成（如 `openssl rand -hex 16`）或由用户提供；禁止提交真实值 |
| `<PG_HOST>` / `<REDIS_HOST>` | prometheus.yml（blackbox 静态目标） | 现场 PG 与 Redis 地址；端口 5432/6379 是字面量，不是占位符。in-cluster 试点时分别取 `postgres.<NAMESPACE>.svc.cluster.local` 与 `redis.<NAMESPACE>.svc.cluster.local` |
| `<STORAGE_CLASS_NAME>` | prometheus.yaml、alertmanager.yaml、grafana.yaml（注释内） | 集群存储类；用默认 StorageClass 则不填（保持注释态），见资源与保留期节 |

## 部署顺序

前置：上级目录 `deploy/k8s/` 的业务栈已部署且健康；占位符全部替换。
Prometheus 的抓取目标在业务侧未就绪时表现为 target down，属部署窗口内
预期，不据此调整规则。

```bash
# 1. 命名空间。期望输出：namespace/monitoring created
kubectl apply -f 00-namespace.yaml

# 2. 抓取令牌 Secret（ledger-ops-token，占位符替换后）。期望：secret/prometheus-scrape-secret created
kubectl apply -f <prometheus-scrape-secret 清单文件>

# 3. 七个 ConfigMap：prometheus-config、prometheus-rule-files、
#    alertmanager-config、blackbox-exporter-config、grafana-datasources、
#    grafana-dashboard-provider、grafana-dashboards。
#    blackbox-exporter-config 在本目录 blackbox-exporter.yaml 内。
#    期望：每个 configmap/... created
kubectl apply -f <各 ConfigMap 清单文件>

# 4. Grafana 管理员 Secret。期望：secret/grafana-admin-secret created
kubectl apply -f grafana.yaml（先只生效 Secret/PVC 层时见下注）

# 5. exporter 三件套。期望：各 deployment/daemonset/service created
kubectl apply -f kube-state-metrics.yaml node-exporter.yaml blackbox-exporter.yaml

# 6. Prometheus。期望：serviceaccount/clusterrole/clusterrolebinding/service x2/statefulset created
kubectl apply -f prometheus.yaml

# 7. Alertmanager。期望：service x2/statefulset created
kubectl apply -f alertmanager.yaml

# 8. Grafana。期望：deployment/service created
kubectl apply -f grafana.yaml

# 9. 抓取放行策略（monitoring ns 内 default-deny + 栈内互抓 + 跨 ns 放行）。
#    期望：各 networkpolicy.networking.k8s.io/... created
kubectl apply -f networkpolicy-scrape.yaml
```

第 4 步说明：grafana.yaml 是多资源单文件，整体 apply 会同时起 Deployment；
若想严格按 Secret → ConfigMap → 工作负载分层，可先
`kubectl apply -f grafana.yaml` 一次（Pod 因缺 provisioning ConfigMap 会
CreateContainerConfigError，属于第 3 步未完成时的预期），ConfigMap 就位后
Pod 自动恢复，无需重 apply。

第 6 步说明：Prometheus 先于 Alertmanager 启动，alertmanager target 会有
几分钟 down，Alertmanager 就绪后自动恢复；不据此调整 `JupiterScrapeTargetDown`
的阈值。

就绪确认：

```bash
kubectl -n <MONITORING_NAMESPACE> rollout status statefulset/prometheus statefulset/alertmanager deploy/grafana deploy/kube-state-metrics deploy/blackbox-exporter
# 期望：五条全部 successfully rolled out
kubectl -n <MONITORING_NAMESPACE> get pvc,pods,svc
# 期望：三个 PVC Bound（prometheus tsdb / alertmanager data / grafana-data），
#       node-exporter 每 job 一条 Pod 且 Running
```

抓取与探针验收（targets 全 up、`probe_success=1`、规则加载状态）见
tasks 5.3/5.4，命令与预期写在本 change 的验收任务里。

## 资源与保留期

与 design D4 逐行一致：

| 组件 | 副本 | 存储 | requests | limits | 说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Prometheus | 1 | PVC 20Gi RWO，`--storage.tsdb.retention.time=15d` | 200m / 256Mi | 1000m / 1Gi | 试点指标量小（约 6 个服务、千级身份序列上限）；15d 覆盖双周观察与 E4 短窗 |
| Alertmanager | 1 | PVC 1Gi RWO（silences、nflog） | 50m / 64Mi | 200m / 256Mi | 无状态也可运行，PVC 防重启丢静默 |
| Grafana | 1 | PVC 2Gi RWO（sqlite、用户、插件） | 50m / 64Mi | 500m / 256Mi | 看板主体走 provisioning ConfigMap，PVC 只存运行态 |
| kube-state-metrics | 1 | 无 | 50m / 64Mi | 200m / 256Mi | 集群级只读 List/Watch RBAC |
| node-exporter | DaemonSet | 无（/proc、/sys、根盘只读挂载） | 50m / 64Mi | 200m / 128Mi | 每节点一份，含 control-plane |
| blackbox-exporter | 1 | 无 | 25m / 32Mi | 100m / 64Mi | 仅 TCP/HTTP 探针 |

单份合计（含一个 node-exporter 实例）：requests 425m CPU / 544Mi 内存，
limits 2200m（2.2 CPU）/ 1984Mi（约 1.94Gi）；node-exporter 是 DaemonSet，
每增加一个节点再累加 50m/64Mi–200m/128Mi。

**全部为保守初值，待真机 24h 实测与压测校准，不存在已验证容量足够的结论。**
运行 24h 后按 tasks 5.6 记录 `prometheus_tsdb_head_series`、TSDB 磁盘占用与
各容器 CPU/内存峰值，回填 verification-report 后再谈调整。

### 扩 PVC

StatefulSet 的 `volumeClaimTemplates` 字段不可变更，`kubectl apply` 改存储
大小不生效。两条路，先查 StorageClass 是否支持在线扩容：

```bash
kubectl get storageclass <名> -o jsonpath='{.allowVolumeExpansion}'
# 期望输出 true；空或 false 走重建路
```

支持扩容（true）时，直接 patch PVC，不动 StatefulSet：

```bash
kubectl -n <MONITORING_NAMESPACE> patch pvc tsdb-prometheus-0 \
  -p '{"spec":{"resources":{"requests":{"storage":"40Gi"}}}}'
# 期望输出：persistentvolumeclaim/tsdb-prometheus-0 patched
# PVC 名规则 = volumeClaimTemplates 名-STS 名-序号；扩 alertmanager data 卷同理
kubectl -n <MONITORING_NAMESPACE> get pvc
# 期望：目标 PVC 的 CAPACITY 变为新值（local-path 类存储需 Pod 重挂后生效）
```

不支持扩容时只能删卷重建：先 `kubectl -n <MONITORING_NAMESPACE> exec
prometheus-0 -- promtool tsdb snapshot /prometheus` 导出快照并拷出集群另存，
再删 StatefulSet 与 PVC、改清单 storage 字段、重新 apply；历史样本从快照
恢复或接受从零重新积累（规则、看板、Grafana 账号不受影响）。Alertmanager
同法，但其静默（silences）没有导出命令，重建即丢，需按静默操作节重打。

### 调 retention

`--storage.tsdb.retention.time` 是启动参数，`POST /-/reload` 只重载
prometheus.yml 与规则文件、不重载启动参数，所以：

1. 改 prometheus.yaml args 里的 retention 值（如 `15d` → `7d`）。
2. `kubectl -n <MONITORING_NAMESPACE> rollout restart statefulset/prometheus`，
   期望输出 `statefulset.apps/prometheus restarted`。
3. 重启复用同一 PVC，TSDB 历史不丢；超出新保留期的旧样本由 TSDB 压缩时清除。

## 现场预检（BLOCKED-ON-用户批准与九江窗口）

tasks 1.1 的只读命令清单，逐条执行并按下方格式回填本节。只执行
get/list，不 apply 不变更。

```bash
kubectl config current-context
# 期望：输出九江集群上下文名；不是则停下核对 kubeconfig，不做后续命令
kubectl get nodes -o wide
# 期望：记录节点数与 arch；设计假设 3 control-plane + 2 worker，单机形态同样记录
kubectl get storageclass
# 期望：记录默认 StorageClass（NAME 带 (default) 标记）或 local-path 类名称
kubectl get ns
# 期望：确认是否已存在 monitoring 或同名命名空间
kubectl get pods -A | grep -Ei 'prom|grafana|loki|promtail'
# 期望：记录既有监控/日志组件及其命名空间；无输出 = 无既有栈
helm list -A
# 期望：记录全部 Helm release；重点看是否有 monitoring 类 release
kubectl get crd | grep -i monitor
# 期望：记录是否有 Prometheus Operator 类 CRD（servicemonitors/prometheuses 等）
kubectl get networkpolicy -A
# 期望：记录业务命名空间既有策略数量，确认 Calico 执行 NetworkPolicy（上级目录 README 已实证，现场复核）
kubectl api-resources | grep -i monitor
# 期望：记录监控相关 API 资源全集，作为 D1（raw manifests，不用 Operator）的最终确认
```

回填格式（逐条命令一段）：

```
### <日期> <执行人>
- current-context: <输出>
- nodes: <数量与 arch>
- storageclass: <名称，是否默认>
- 既有 monitoring 命名空间/组件: <有则写命名空间与服务名，无则写「无」>
- helm release / CRD: <有则写名称，无则写「无」>
- networkpolicy: <策略数与 CNI 结论>
- api-resources: <监控类资源列表或「无」>
```

**若已存在监控栈，停止重复部署并回到 change 评审修订 D1/D2**，不新建第二套
（tasks 1.1 硬规则）。预检若发现其他命名空间有可复用 Loki/Promtail，只记录
其服务地址与接入条件，不接入、不部署（见边界声明节）。

## ledger 抓取令牌轮换

seat-ledger `/metrics` 有 Bearer 鉴权，Prometheus 用挂载的
`prometheus-scrape-secret`（key `ledger-ops-token`）作 credentials_file。
令牌有两处登记，必须同步换，漏一处即抓取 401（target down，5 分钟后
`JupiterScrapeTargetDown` 告警）：

1. 现场生成新 token，更新 seat-ledger Secret 的 `OPS_TOKENS`
   （逗号列表，可新旧并存过渡）。
2. 同步更新 `prometheus-scrape-secret` 的 `ledger-ops-token`：

```bash
kubectl -n <MONITORING_NAMESPACE> create secret generic prometheus-scrape-secret \
  --from-file=ledger-ops-token=<新令牌文件> --dry-run=client -o yaml | \
  kubectl apply -f -
# 期望输出：secret/prometheus-scrape-secret configured
```

3. 让 Prometheus 重新读令牌文件：

```bash
kubectl -n <MONITORING_NAMESPACE> rollout restart statefulset/prometheus
# 期望输出：statefulset.apps/prometheus restarted
```

   或热加载：`kubectl -n <MONITORING_NAMESPACE> port-forward svc/prometheus 9090`
   后 `curl -X POST localhost:9090/-/reload`。Prometheus 每次抓取都重读
   credentials_file，Secret 卷内容更新后 reload 即可，不必重启。
4. 验证：`curl -s localhost:9090/api/v1/targets | jq '.data.activeTargets[] | select(.labels.job=="seat-ledger") | .health'`
   期望输出 `"up"`；确认无误后把 seat-ledger `OPS_TOKENS` 里的旧 token 移除。

## 抓取边界

- agy-shell 只监听 `127.0.0.1`（回环），集群侧不可达，**不直抓**；其进程内
  指标经 seat-agent `/metrics` 聚合暴露，依赖 harden-agy-runtime 任务 2.1。
  该端点落地前，prometheus.yml 的 seat-agent job 无 endpoint、无 target，
  不会误报 down（design D3）。
- web-console 是 nginx 静态站，无 `/metrics` 端点，**不抓**；未来需要时由
  web 变更加 `stub_status` 后再议。
- New API 所在命名空间**不抓**（约束 C8：New API 不在本仓运维边界内）；
  两侧请求量核对走人工流程（design D6 #12）。

## kubelet/cAdvisor 可选抓取（tasks 2.5，不阻塞）

节点内容器粒度指标（cAdvisor）可选经 kubelet 10250 抓取，默认不配。
本目录 prometheus.yaml 的 ClusterRole 已预置 `nodes/metrics` 子资源
get/list/watch（prometheus.yaml 注释有说明），实测通过后只需在
prometheus.yml 追加 role node 抓取配置并 reload，无需再改 RBAC。

实施步骤：apply 后先用 `kubectl -n <MONITORING_NAMESPACE> get secret` 取
prometheus SA token 试连节点 10250 的 `/metrics`（认证方式现场实测：token
方式、匿名均可能，视 kubelet 配置）。成功才在 prometheus.yml 加 role node
配置（`https://<node>:10250/metrics/cadvisor` 与 `/metrics`）并
`POST /-/reload`；失败记录错误摘要（401/403/超时）跳过，节点级资源面板改用
node-exporter。**禁止**为抓 kubelet 放宽节点安全组或停用 kubelet 鉴权。

## 网络策略与 harden-egress-network 交接

本目录网络放行全部在 `networkpolicy-scrape.yaml`（独立文件，与
harden-egress-network 改 `deploy/k8s/network-policies.yaml` 物理错开）：
monitoring ns 内 default-deny ingress + 栈内互抓放行；跨 ns 方向只放行
monitoring → 业务指标端口。design D11 的 egress 事实清单（该 change 做
egress 成套设计时的输入）：

- Prometheus egress 目标 = 同 ns 9090（Alertmanager）/ 9100（node-exporter）
  / 8080（kube-state-metrics）/ 9115（blackbox-exporter）、jupiter ns
  3000（router/adapter）/ 3100（ledger）/ 8790（seat-agent）、PG 5432、
  Redis 6379（后两者经 blackbox-exporter 发起）、节点 kubelet 10250（可选），
  以及集群 DNS 53。
- Alertmanager egress = 通知端点（飞书/企微 webhook、SMTP；可能经 Squid
  `proxy_url` 出网）；当前 default-log-only 无外部 egress。

两 change 同文件（network-policies.yaml）合并必须串行，后合并方 rebase；
本 change 的抓取放行在独立文件，正常情况无冲突面。

## 静默与告警操作

维护窗口静默用 Alertmanager UI（port-forward 9093）或 amtool；**禁止**改
规则文件做临时静默。静默存 Alertmanager PVC，重启不丢。

```bash
kubectl -n <MONITORING_NAMESPACE> port-forward svc/alertmanager 9093
# 本机装 amtool 时（或用镜像内 amtool：kubectl -n <MONITORING_NAMESPACE> exec alertmanager-0 -- amtool ...）
amtool --alertmanager.url=http://127.0.0.1:9093 silence add \
  alertname=JupiterWatchdog -d 2h -c "维护窗口验证"
# 期望输出：一段以 silence ID 开头的 UUID
amtool --alertmanager.url=http://127.0.0.1:9093 silence query alertname=JupiterWatchdog
# 期望输出一行：ID UUID、matchers [alertname="JupiterWatchdog"]、
# endsAt 为 2h 后的时间点、creator 与 comment 为上述值
```

到期自动解除。本 change 不交付 on-call 排班与升级制度；runbook 目录覆盖
单条告警的处置步骤，升级流程由现场制度另行约定。

## 通知接收器（BLOCKED-ON-用户提供）

当前 `alertmanager.yml` 只有 `default-log-only` 接收器（无任何
webhook/SMTP 配置）：告警仅 Alertmanager UI（port-forward 9093）、
Prometheus Alerts 页（port-forward 9090）与组件日志可见。外部通知通道等
用户提供凭据后接入（design D9，tasks 4.1）：

| 选项 | Alertmanager 支持方式 | 需要用户提供 |
| :--- | :--- | :--- |
| 飞书群机器人 | 原生 webhook 报文不兼容，需轻量转接器（另立评审） | 机器人 webhook URL、签名密钥（若启用） |
| 企业微信群机器人 | 转接器，或原生 `wechat_configs`（企业应用） | webhook URL 或 corp_id/agent_id/secret |
| 邮件 | 原生 `email_configs` | SMTP host/port、发件账号、密码 Secret、收件人 |
| 暂不接外部通道 | 维持 `default-log-only` | 无 |

凭据只进集群 Secret（`alertmanager-notification-secret`），仓库只留
占位符。Virgo「触达 <3 分钟」SLO 在接收器就绪后才验收；未接入前验收报告
如实标注「外部触达 SLO 未验收」，不以 UI 可见冒充通知已触达。

## 离线校验记录

主会话在 apply 前跑完下列命令后回填本节（结果栏现在留「待回填」）。

```bash
yamllint -d "{extends: default, rules: {line-length: disable}}" deploy/k8s/monitoring/*.yaml
# 期望：无 error；warning 逐条说明或修复
kubeconform -strict -skip Namespace -summary deploy/k8s/monitoring/*.yaml
# 期望：0 error（部分资源缺 schema 时加 -ignore-missing-schemas 并在此记录）
promtool check config <prometheus.yml> && promtool check rules deploy/k8s/monitoring/prometheus/rules/*.yml
# 期望：SUCCESS 且 rule_files 路径与挂载点一致；每个规则文件 SUCCESS: N rules found
```

| 检查项 | 命令 | 结果 | 备注 |
| :--- | :--- | :--- | :--- |
| YAML 语法 | yamllint | ✅ 通过（2026-12-28） | exit 0 无 error；仅各文件 1 条 document-start warning，对齐仓内「注释开头无 ---」既有风格 |
| 资源 schema | kubeconform | ✅ 通过（2026-12-28） | `-strict -ignore-missing-schemas -summary`：44 resources Valid / Invalid 0 / Errors 0（本机无 kubeconfig，kubectl client dry-run 不可用，以 kubeconform 替代） |
| Prometheus 配置 | promtool check config | ✅ 通过（2026-12-28） | 离线副本执行：rule_files 重写为本仓相对路径、credentials_file 指向桩文件（两条路径字符串本身已单独核对与挂载点一致）；结果 SUCCESS: 2 rule files found；promtool 3.17.0 与 Prometheus 镜像 v3.17.0 同版 |
| 告警规则 | promtool check rules | ✅ 通过（2026-12-28） | Virgo 组 SUCCESS: 15 rules found；infra 组 SUCCESS: 12 rules found；无 duplicate alertname |
| 看板 JSON | `python3 -m json.tool` 逐个 | ✅ 通过（2026-12-28） | 六个看板 jq empty 全过；ConfigMap 内嵌与文件逐字节一致断言过 |
| Alertmanager 配置 | amtool check-config | ✅ 通过（2026-12-28） | amtool 0.35.1 SUCCESS；`amtool config routes test` critical/info 均路由 default-log-only |
| 凭证扫描 | grep 全目录 | ✅ 通过（2026-12-28） | 无真实 webhook/SMTP/令牌，仅 `<WEBHOOK_URL_PLACEHOLDER>`、`<LEDGER_OPS_TOKEN>` 等占位符 |
| OpenSpec | `openspec validate add-observability-stack --strict` | ✅ 通过（2026-12-28） | Change 'add-observability-stack' is valid |

## 回滚

- 整栈下线：`kubectl delete namespace <MONITORING_NAMESPACE>` 即移除全部
  栈组件与 PVC；业务命名空间零改动、零重启。删 PVC 前确认 Grafana 看板
  JSON 与告警规则都已在 Git 留存（provisioning ConfigMap 的源文件都在仓库，
  正常情况无需导出；人工在 UI 里改过看板则先导出）。
- 网络增量：删除 networkpolicy-scrape.yaml 建的策略（monitoring ns 的
  default-deny 与栈内互抓条目、业务 ns 的 allow-monitoring-* 抓取放行），
  业务侧恢复 default-deny 原状态。业务 ns 的 7 条策略带 `part-of: jupiter`
  标签（对齐既有 network-policies.yaml，该标签不能用作删除选择器——会把
  业务既有策略一并删掉），按名称逐条删；monitoring ns 的 7 条带
  `app.kubernetes.io/part-of: jupiter-observability` 标签，整组删除：

```bash
kubectl -n <NAMESPACE> delete networkpolicy \
  allow-monitoring-prometheus-to-seat-router-metrics \
  allow-monitoring-prometheus-to-assistant-adapter-metrics \
  allow-monitoring-prometheus-to-seat-ledger-metrics \
  allow-monitoring-prometheus-to-seat-agent-metrics \
  allow-monitoring-probes-to-postgres-incluster \
  allow-monitoring-probes-to-redis-incluster \
  allow-monitoring-probes-to-seat-router
kubectl -n <MONITORING_NAMESPACE> delete networkpolicy -l app.kubernetes.io/part-of=jupiter-observability
# 期望：每条输出 networkpolicy.networking.k8s.io/... deleted
# 若现场策略名/标签有调整，先 kubectl get networkpolicy -n <ns> 列出再删
```

- 规则热回滚：规则 ConfigMap 随 Git 回退后
  `kubectl apply -f <规则 ConfigMap 清单>`，再 `kubectl -n
  <MONITORING_NAMESPACE> rollout restart statefulset/prometheus` 或
  `POST /-/reload`；错误规则不影响业务，只影响告警求值。
- 通知回滚：alertmanager.yml 回退到 `default-log-only` 并 reload，即停止
  全部外发；通知 Secret 删除不影响业务。

## 边界声明

- 不建日志栈：本 change 不部署 Loki/Promtail；预检发现集群已有可复用实例
  时只记录其服务地址与接入条件（见现场预检节回填格式），接入作独立任务
  评审（design/spec 约束）。
- 控制台 AlertsPage 不直连本栈：live 数据继续归 complete-console-operations
  的调度事件/熔断 API，Alertmanager/Prometheus UI 仅经 port-forward 给运维，
  不建面向浏览器的查询 BFF（design D9）。
- 不建 Ingress/TLS、不做双副本高可用、不做长周期存储分层；转长跑的容量与
  演进项按 design D4 与验收报告的 24h 数据再议。
