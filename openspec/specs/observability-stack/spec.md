# observability-stack Specification

## Purpose
为九江试点集群建立最小可观测栈的行为契约：用 raw manifests 部署 Prometheus、Alertmanager、Grafana 与必要 exporter，完成指标采集、持久化、规则求值、看板可视化与通知通道；把 Virgo 生产设计 §12.3 的 14 条告警规则逐条落地为可校验的 Prometheus 规则，并对尚未由各服务 change 埋点的指标保持诚实的 blocked 边界；同时约束抓取安全、通知凭证红线、与控制台 AlertsPage 和既有日志栈的职责边界。

## Requirements

### Requirement: 部署形态与交付边界

观测栈 SHALL 以与 `deploy/k8s/` 一致的 raw manifests 交付在 `deploy/k8s/monitoring/`（独立 `monitoring` 命名空间），MUST NOT 在本 change 引入 Prometheus Operator/CRD 或修改 `services/`、`web/` 业务代码。全部镜像 MUST 钉 digest 并支持经公司 Harbor 代理缓存获取；真实地址、令牌、webhook MUST 以占位符或 Secret 交付，禁止入库。

#### Scenario: 批准后按清单部署

- **WHEN** 用户批准立项并提供九江窗口，实施者按 tasks 第 1、5 组替换占位符并 apply
- **THEN** monitoring 命名空间内 Prometheus、Alertmanager、Grafana、kube-state-metrics、node-exporter、blackbox-exporter 全部运行，且业务服务镜像与代码不发生本 change 引起的变更

#### Scenario: 未批准前不实施

- **WHEN** 立项尚未经用户评审批准（批准状态以 proposal 顶部声明为准）
- **THEN** 任何会话或自动化不得创建 worktree/分支、不得 apply 清单、不得操作集群或凭据，评审修订只发生在 `openspec/changes/add-observability-stack/` 内

### Requirement: 持久化、保留期与资源初值

Prometheus SHALL 使用独立 PVC 持久化 TSDB 并配置保留时间初始 15 天；Grafana SHALL 使用 PVC 保存运行态；Alertmanager SHALL 使用小 PVC 持久化 silences/nflog。各组件 requests/limits MUST 采用保守初值并在文档标注「待真机压测校准」，MUST NOT 宣称已完成容量验证。

#### Scenario: 重启后数据与静默保留

- **WHEN** Prometheus 或 Alertmanager Pod 被删除并由 StatefulSet 重建
- **THEN** TSDB 历史样本与 Alertmanager 静默/通知日志从同一 PVC 恢复，保留期配置仍为 15 天，Grafana 用户与数据源运行态不丢失

#### Scenario: 磁盘与资源可观测

- **WHEN** 栈运行满 24 小时
- **THEN** 实施者记录 TSDB 大小、`prometheus_tsdb_head_series` 与各容器 CPU/内存峰值并回填验收报告；节点可用空间低于 15% 时 `JupiterMonitoringStorageNearFull` 规则进入告警条件

### Requirement: 指标采集完整性与服务发现

Prometheus SHALL 以 30 秒抓取间隔覆盖已暴露端点：seat-router:3000、seat-ledger:3100、assistant-adapter:3000 的 `/metrics`，以及端点落地后的 seat-agent:8790 `/metrics`；并 SHALL 抓取本栈 kube-state-metrics、node-exporter、blackbox-exporter 与组件自监控。服务发现 MUST 用 kubernetes_sd endpoints 覆盖多副本。agy-shell 仅监听 127.0.0.1 的 `/internal/metrics` MUST NOT 被直接抓取，只能经 seat-agent 聚合；web-console 无指标端点时 MUST NOT 伪造抓取目标。

#### Scenario: 多副本服务每个 Pod 都被采集

- **WHEN** seat-router 或 assistant-adapter 运行 2 个副本且 Service endpoints 含两个 Pod 地址
- **THEN** Prometheus targets 中对应 job 出现两个 up 实例，`jupiter_*` 序列带各自 pod 标签，不存在经 Service 轮询只抓到单副本的情况

#### Scenario: 回环指标不直抓

- **WHEN** 审查 prometheus.yml 与 NetworkPolicy
- **THEN** 不存在指向 agy-shell 回环端口或 127.0.0.1 的 scrape job；agy-shell 指标仅通过 seat-agent `/metrics` 聚合面进入 Prometheus，该端点缺失时对应 job 无 target 而非伪造数据

### Requirement: 抓取鉴权与 RBAC 最小权限

seat-ledger `/metrics` 的 admin/ops Bearer 鉴权 SHALL 保持不变，Prometheus MUST 通过 Secret 挂载的 `credentials_file` 提供令牌，禁止把令牌写入 ConfigMap 或规则文件。匿名 `/metrics` 端点 MUST 由 NetworkPolicy 限制仅 monitoring 命名空间的 Prometheus 可达。Prometheus 与 kube-state-metrics 的 RBAC MUST 为只读 get/list/watch 最小集，MUST NOT 授予 secrets 列举或写权限。

#### Scenario: ledger 抓取携带令牌

- **WHEN** Prometheus 抓取 seat-ledger:3100/metrics
- **THEN** 请求带 `Authorization: Bearer <OPS token>` 且 target up；未携带令牌的普通 Pod 访问该端点收到 401，且仓库内 prometheus.yml 不含明文令牌

#### Scenario: 抓取来源被网络策略限制

- **WHEN** 无标签临时 Pod 从业务命名空间尝试连接 seat-router:3000/metrics
- **THEN** 连接被 default-deny 或对应 NetworkPolicy 拒绝；来自 monitoring 命名空间带 prometheus 标签的抓取 Pod 被放行

### Requirement: 指标命名诚实边界

告警规则与看板引用的 `jupiter_*` 指标 MUST 来自 shared/contracts METRIC_CATALOG 或已上线端点；栈原生指标限 `up`、`kube_*`、`node_*`、`probe_*`、`prometheus_*`、`alertmanager_*`。未登记的提案指标名 MUST 在 design/tasks 标注提案名与承接 change，由承接 change 完成契约登记。任何规则或看板 MUST NOT 用其他指标冒充缺失语义，MUST NOT 构造假样本或 mock 曲线。

#### Scenario: 缺失指标不被冒充

- **WHEN** 审查粘滞率、PAYG、GE 令牌等尚无指标的面板与规则
- **THEN** 看板对应位置是「待埋点（承接 change）」文本面板，规则表达式使用标注 blocked 的提案名，不存在用近似指标顶替的 PromQL 或静态假数据

### Requirement: Virgo 十四条告警规则全覆盖

系统 SHALL 把 Virgo 生产设计 §12.3 的 14 条告警逐条落地为 Prometheus 告警规则，MUST NOT 减条；每条 MUST 具备稳定 PascalCase 告警名（`Jupiter<域><条件>`）、表达式意图、`for` 持续时间、`severity` 标签（critical/warning/info 并保留 `virgo_level`）、中文 summary/description 注解与 runbook 路径。条款类 403、容量不足、粘滞/缓存恶化、PAYG 开启、agy 版本漂移等点名场景 MUST 可在规则文件与 design 对照表中逐条追溯到 Virgo 原文。

#### Scenario: 十四条逐条可追溯

- **WHEN** 对照 design 的 14 行映射表与 `jupiter-virgo-alerts.yml`
- **THEN** Virgo 每一条规则至少对应一个活动 alert（#8 允许拆为粘滞、缓存两条），每个 alert 含完整标签与注解，`promtool check rules` 对文件返回成功

#### Scenario: 条款类 403 不误用裸 403

- **WHEN** 条款分类标签 `error_class="terms_clause"` 尚未由调度 change 提供
- **THEN** `JupiterTermsClause403Frozen` 规则保持空序列不触发，系统不使用裸 `reason="403"` 表达式把配额类 403 误报为条款冻结

### Requirement: 阈值初始值与待校准标识

Virgo 未给定数值的阈值（鉴权失败次数、限流次数、不均衡比值、零使用身份数、日池偏差、重启次数、5xx 错误率、磁盘水位等）SHALL 以保守初始值落地，并在规则 description、design 与看板阈值线标注「初始值·待校准」及校准来源（E4/E7/E8 或试点长跑）。99.5% 粘滞目标、5 个百分点缓存下降、5 秒 dispatch_wait 等 Virgo 已给值 MUST 原样采用并同样标注基线校准条件。

#### Scenario: 评审可识别未校准阈值

- **WHEN** 运维或评审查看任一含初始数值的规则注解
- **THEN** 注解显式说明该值是初始值及后续校准事件，不会被误认为经过生产验证的 SLO 阈值

### Requirement: 缺失指标规则的惰性生效与求值健康

引用当前缺失指标的 blocked 规则 SHALL 与 ready 规则一同加载而非注释隔离，使承接 change 指标上线后无需改监控栈即自动生效。规则 MUST NOT 使用 `absent()` 把「指标尚未埋点」本身作为告警条件。部署验收时每条规则 MUST 在 Prometheus `/api/v1/rules` 中处于加载成功状态且无 `evaluation_error`，blocked 状态 MUST 在 design/tasks/验收报告中保持一致标记。

#### Scenario: 指标上线后规则自动生效

- **WHEN** 某承接 change 部署后 `jupiter_identity_rejections_total` 等序列开始出现且满足告警条件
- **THEN** 对应已加载规则在下一评估周期进入 pending/firing 并经 Alertmanager 通知，期间不需要重新部署或修改 Prometheus 配置

#### Scenario: 规则文件无求值错误收尾

- **WHEN** 真机验收导出规则状态
- **THEN** 不存在因表达式或标签错误导致的 evaluation_error；若某 blocked 表达式在真实数据上报错，实施者必须修复或移出加载集并在验收报告记录，不得带错收尾

### Requirement: 基础设施与依赖告警

系统 SHALL 提供栈自监控与集群基础告警：抓取目标 down、Prometheus/Alertmanager reload 失败、Pod 重启激增、Deployment 副本不足、Pod 长时间就绪失败、PG/Redis TCP 与 router readiness 黑盒探测失败、节点存储水位、adapter 通道一 5xx 错误率与 503 拒绝激增。GE 令牌刷新/到期与 TLS 证书到期规则 SHALL 预置表达式并分别标 blocked-on 凭据刷新 change 与 TLS/Ingress change；备份告警在试点无备份机制时 MUST 以 runbook 风险登记代替，MUST NOT 伪造备份指标。

#### Scenario: PG 不可达被黑盒探测捕获

- **WHEN** PG 或 Redis 进程/网络不可达持续 2 分钟，或 seat-router `/health/ready` 因依赖故障返回 503
- **THEN** `JupiterDependencyProbeFailed` 触发 critical 告警，runbook 指引区分网络、凭据与数据库进程问题

#### Scenario: 无 TLS 目标时证书规则不误报

- **WHEN** 集群尚未部署 Ingress/TLS，blackbox 无 HTTPS 探针序列
- **THEN** `JupiterCertificateExpiringSoon` 保持空转，不产生证书即将到期的误报告警

### Requirement: Alertmanager 路由、通知与凭证红线

Alertmanager SHALL 按 severity 与 alertname/namespace 分组路由，配置保守的 group_wait/group_interval/repeat_interval、依赖故障抑制规则与基于 matcher 的静默流程。在用户提供飞书/企业微信 webhook 或 SMTP 凭证前，系统 MUST 使用无外部集成的 default receiver，告警仅在 Alertmanager UI、Prometheus Alerts 页与日志可见；MUST NOT 编造 webhook URL、密钥或发送成功记录。凭证 MUST 存于 Secret 并以文件引用，用户提供后通知端到端延迟 SHALL 以 Virgo 小于 3 分钟为验收目标。

#### Scenario: 无凭证时栈仍可验收告警链路

- **WHEN** 用户尚未提供任何通知接收器
- **THEN** `JupiterWatchdog` 与试告警出现在 Alertmanager UI 并完成分组/抑制验证，tasks 4.1/5.5 保持 BLOCKED-ON-USER，验收报告明确「外部触达 SLO 未验收」而非标记通过

#### Scenario: 凭证不入库

- **WHEN** 用户提供真实 webhook 或 SMTP 密码
- **THEN** 该值只写入集群 Secret，Git 变更中仅出现占位符与 `*_file`/SecretKeyRef 引用，仓库历史与验收报告不记录明文

### Requirement: Grafana 看板与缺失指标占位

Grafana SHALL 经 provisioning 交付平台总览、坐席池与调度、容量与排空、通道一 adapter/GE、通道二 agy/seat-agent、PG/Redis 与集群基础六类看板，数据源固定指向集群内 Prometheus，匿名访问与自助注册 MUST 关闭、管理员密码 MUST 来自 Secret。看板 JSON MUST 合法且只查询已存在或栈原生指标；无数据的面板 MUST 显式标注「待埋点」与承接 change，MUST NOT 用 mock 数据冒充线上曲线。

#### Scenario: 打开未埋点看板看到诚实占位

- **WHEN** 用户在调度与容量指标上线前打开坐席池或容量看板
- **THEN** 每个缺失面板位置显示待埋点说明与对应 change 名称，已就绪面板（如平台总览的拒绝计数、基础设施探针）正常展示真实数据

#### Scenario: 看板 JSON 可加载

- **WHEN** 实施者用 JSON 解析器校验全部看板并在 Grafana 加载
- **THEN** 校验退出码为 0，Grafana 无 dashboard 加载错误，数据源 uid 解析为内置 Prometheus

### Requirement: 抓取网络最小权限与 egress 协调

本 change SHALL 给出监控命名空间 Prometheus 到业务指标端口（3000/3100/8790）的 NetworkPolicy 增量草案并优先以独立清单文件交付，只放行抓取方向必需端口。本 change SHALL 同时交付 monitoring 命名空间 default-deny-ingress 与栈内互抓放行，不留无 ingress 管控的监控命名空间。blackbox 探针到业务 PG 5432、Redis 6379 与 seat-router 3000 的 ingress 放行 MUST 一并交付，防止探针被既有业务 default-deny 拦截致 `JupiterDependencyProbeFailed` 永久误报。Prometheus/Alertmanager 的 egress 目标清单 SHALL 作为 `harden-egress-network` 成套 egress 设计的输入，两 change 合并 MUST 串行 rebase，本 change 不提前实现 egress 白名单或修改其他数据流。

#### Scenario: 抓取策略合并不破坏既有隔离

- **WHEN** 监控抓取 NetworkPolicy  apply 且 harden-egress-network 后续合入
- **THEN** 既有 default-deny ingress 与 New API 跨命名空间放行保持有效，Prometheus 抓取正常，其他新增跨 ns 流量仍按 egress change 评审放行

#### Scenario: 监控命名空间 ingress 闭环

- **WHEN** monitoring 命名空间 default-deny-ingress 与栈内互抓放行应用后验收抓取与探针
- **THEN** Prometheus 到 Alertmanager、Grafana、kube-state-metrics、node-exporter、blackbox-exporter 的 target 全部 up；PG 5432、Redis 6379 与 seat-router 3000 的 blackbox 探针 `probe_success=1`，`JupiterDependencyProbeFailed` 不因网络拦截产生误报

### Requirement: 控制台与日志追踪边界

AlertsPage 的 live 数据 SHALL 继续归 `complete-console-operations` 读调度事件与熔断 API；本 change MUST NOT 在本期实现 Alertmanager/Prometheus 直连 BFF 或控制台告警写入/静默操作，未来集成 MUST 另立 change 设计鉴权与审计。本 change MUST NOT 新建 Loki/Promtail 日志栈或链路追踪；集群既有 Loki/Promtail 仅允许在实施前只读核查确认后，作为 Grafana 数据源另立接入任务。

#### Scenario: AlertsPage 不依赖本栈 API

- **WHEN** 控制台在监控栈部署后运行 live 模式
- **THEN** AlertsPage 仍只使用调度事件/熔断恢复端点，规则与 SLO 区按 complete-console-operations 既有规格显示占位或后续契约，不因 Prometheus 上线而产生未评审的前端直连

#### Scenario: 发现既有 Loki 不重复建设

- **WHEN** 预检发现其他命名空间已有可复用 Loki/Promtail
- **THEN** 本 change 只记录其服务地址与接入条件，不部署第二套日志栈；跨命名空间数据源凭据与网络放行作为独立任务评审

### Requirement: 验收闸门与校准闭环

本 change 的真机验收 SHALL 包含 `promtool check config/rules`、看板 JSON 合法性、`kubeconform` 或服务端 dry-run、部署后 targets 全部 up、规则全部加载无求值错误、一次试告警穿过 Alertmanager，以及 24 小时资源/保留观察。真机部署与试通知 MUST 同时满足用户书面批准与九江现场窗口；未执行项 MUST 在验收报告标 BLOCKED/DEFERRED 并说明解除条件，MUST NOT 在立项阶段声称真机验收通过。

#### Scenario: 离线工件先过校验

- **WHEN** 批准前在仓库根执行 `openspec validate add-observability-stack --strict` 与规则/JSON 离线检查
- **THEN** OpenSpec 校验输出 change valid 且退出码 0，promtool 与 JSON 解析检查在 apply 前完成并记录结果

#### Scenario: 真机窗口受限

- **WHEN** 用户尚未批准或九江窗口不可用
- **THEN** 第 5 组真机任务保持未勾选，验收报告只包含工件级与离线证据，集群状态、targets up 与通知触达均标记 BLOCKED-ON-用户/九江窗口
