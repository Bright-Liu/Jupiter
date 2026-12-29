# k8s-deployment Specification

## Purpose
为九江内网 k8s（linux/amd64）提供 Jupiter 坐席池化平台五个组件（seat-router、seat-ledger、seat-agent、agy-shell、web-console）的可复现镜像构建与部署交付物：交叉构建发布脚本、Deployment/Service/ConfigMap/Secret 模板、凭证占位注入方案与部署顺序文档，且未验证项不得冒充已验证。

## Requirements

### Requirement: 交叉构建发布脚本

系统 SHALL 提供一个发布脚本，从仓库根为五个组件构建 linux/amd64 镜像。镜像 tag MUST 为 `<registry>/<project>/<service>:<git-sha>`，其中 registry 与 project 来自环境变量；脚本 MUST 拒绝在 registry 或 project 缺失时执行，且 MUST NOT 产生 latest 标签。构建上下文 MUST 是仓库根（各服务 Dockerfile 依赖 `file:` 相对路径的 shared 包）。

#### Scenario: 正常构建 seat-ledger

- **WHEN** 在设置 `JUPITER_REGISTRY` 与 `JUPITER_PROJECT` 后执行 `deploy/scripts/buildx-push.sh seat-ledger`
- **THEN** 脚本以仓库根为上下文调用 `docker buildx build --platform linux/amd64`，产物 tag 为 `<registry>/<project>/seat-ledger:<git-sha>`，退出码 0

#### Scenario: 缺少必填环境变量

- **WHEN** 未设置 `JUPITER_REGISTRY` 或 `JUPITER_PROJECT` 就执行脚本
- **THEN** 脚本打印缺失变量名并以非零退出码结束，不调用 docker

#### Scenario: 不支持的服务名与 latest 标签

- **WHEN** 以不在支持清单内的服务名调用脚本，或尝试通过任何参数让脚本产出 latest 标签
- **THEN** 脚本拒绝执行并以非零退出码结束

### Requirement: seat-ledger 生产镜像

seat-ledger SHALL 拥有多阶段 Dockerfile，产出以非 root 用户运行的生产镜像。镜像 MUST 携带编译产物、migrations 目录与生产依赖，MUST 包含一个从进程环境加载配置并启动服务的入口（`loadConfig` + `startLedgerServer`），MUST NOT 包含开发依赖与任何源码外的机密。服务启动 MUST 自动执行台账迁移（沿用 `startLedgerServer` 现有行为）。

#### Scenario: 镜像构建成功

- **WHEN** 在仓库根执行 seat-ledger 镜像构建
- **THEN** 构建成功，运行层不含 typescript、vitest 等开发依赖

#### Scenario: 容器探活冒烟

- **WHEN** 以合法的 `DATABASE_URL` 与 `ADMIN_TOKENS` 环境变量启动容器，并从容器内探测 `/health/live`
- **THEN** 探测返回 200；健康检查指令使用 `/health/ready`，数据库不可用时该端点返回 503

#### Scenario: 配置缺失快速失败

- **WHEN** 不带任何环境变量启动容器
- **THEN** 进程以非零退出码退出，错误信息只含缺失变量名，不含任何变量值

### Requirement: k8s 部署模板

仓库 SHALL 在 `deploy/k8s/` 提供 seat-router、seat-ledger、seat-agent、web-console 的 Deployment 与 Service 模板，及各自的 ConfigMap；seat-agent 模板 MUST 通过 initContainer 以 agy-shell 镜像向 Pod 内灌入 agy-shell 运行树。探针 MUST 对齐各服务真实健康端点（seat-router 与 seat-ledger 用 `/health/live` 与 `/health/ready`，seat-agent 用 `/healthz`，web-console 用 TCP 探测 nginx 端口）。副本与资源初值 MUST 按保守值给出并标注待压测校准（seat-router 2 副本、seat-ledger 1 副本起步、seat-agent 按池节点部署）。模板 MUST 另含 seat-router 数据库迁移的一次性 Job 与可选的 in-cluster PostgreSQL/Redis 模板，后者 MUST 标注「仅试点」。

#### Scenario: 探针端点与代码一致

- **WHEN** 核对模板中的 liveness/readiness 探针路径与各服务源码健康路由
- **THEN** 每个探针路径都能在对应服务源码中找到对应的 GET 路由，不存在虚构端点

#### Scenario: agy-shell 运行树灌入

- **WHEN** seat-agent Pod 启动
- **THEN** initContainer 先把 agy-shell 镜像内的运行树复制到 Pod 内共享目录，seat-agent 容器随后挂载该目录，使 `AGY_AGENT_SHELL_ENTRY` 缺省解析落在挂载点

#### Scenario: in-cluster 数据库仅试点

- **WHEN** 阅读可选 in-cluster PostgreSQL/Redis 模板
- **THEN** 文件内注释与 README 都标明「仅试点」，且 README 说明生产优先使用九江现场提供的 PG/Redis

### Requirement: 凭证占位注入

所有 Secret 模板 SHALL 只含占位符。GE/ADC 凭证 MUST 采用 Secret 静态文件挂载（`GOOGLE_APPLICATION_CREDENTIALS` 指向挂载文件路径），令牌类变量（数据库连接串、ADMIN/OPS 令牌、服务令牌）MUST 经 Secret 注入环境变量。仓库 MUST NOT 提交任何真实凭证、令牌或内网地址。

#### Scenario: Secret 模板全占位

- **WHEN** 检查 `deploy/k8s/` 全部 Secret 模板
- **THEN** 每个值都是占位符或空骨架，注释说明九江现场需要替换的字段

#### Scenario: ADC 凭证文件挂载

- **WHEN** seat-agent Pod 声明 GE 凭证
- **THEN** Secret 以只读文件方式挂载到固定路径，环境变量 `GOOGLE_APPLICATION_CREDENTIALS` 指向该路径下的占位文件名，不把凭证内容写进环境变量值

### Requirement: 部署顺序与字段替换文档

`deploy/k8s/README.md` SHALL 说明部署顺序（命名空间与 Secret → 数据库可达性确认 → 迁移 Job → 各 Deployment → 冒烟探活）与逐文件字段替换清单。每个需要九江现场填写的占位符 MUST 在清单中出现，并注明取值来源（现场提供、密钥管理或由脚本生成）。

#### Scenario: 占位符可对照替换

- **WHEN** 按 README 清单逐项检查模板文件
- **THEN** 模板中每个 `<...>` 占位符都能在清单中找到对应的文件、字段与填写说明

### Requirement: 验证状态如实标注

部署交付物 SHALL 区分已实测项与未实测项。未经端到端实测的方案（seat-agent 的 agy-shell 运行树共享卷灌入、真实 agy 二进制链路、E1 外部验收清单）MUST 在 README 与验证报告中标注「未经端到端实测」，不得标为已验证。

#### Scenario: 状态声明不越界

- **WHEN** 阅读 README 与验证报告
- **THEN** 每条已实测结论都可对应到一次本机执行记录，未执行项列在「未实测」清单且注明归属（E1/E2 或后续轮次）

### Requirement: 多副本工作负载中断预算

仓库 MUST 为每个 replicas 大于等于 2 的工作负载提供 `policy/v1` 的 PodDisruptionBudget，其选择器 MUST 与 Deployment 的 Pod 标签一致。本 change 立项时双副本工作负载为 seat-router、assistant-adapter、web-console，三者 MUST 统一配置 `minAvailable: 1`，使节点 drain 等自愿中断一次最多驱逐一个 Pod，维护期间至少保留一个可用副本；PDB MUST 与对应 Deployment 模板在同一 yaml 文件交付。单副本且以 Recreate 策略启动迁移的 seat-ledger MUST NOT 配置阻断驱逐的 PDB，其中断取舍与维护窗口操作步骤 MUST 在 `deploy/k8s/README.md` 说明。

#### Scenario: 三个 PDB 随模板交付并被集群接受

- **WHEN** 检查 `deploy/k8s/` 清单并在有集群条件时执行 `kubectl apply --dry-run=server`
- **THEN** seat-router、assistant-adapter、web-console 各有一个 `minAvailable: 1` 的 PDB，selector 与各自 Deployment 的 `app.kubernetes.io/name` 标签一致，server dry-run 接受为真机验证项

#### Scenario: 单副本 seat-ledger 不被套阻断式 PDB

- **WHEN** 检查 `deploy/k8s/seat-ledger.yaml` 与 `deploy/k8s/README.md`
- **THEN** 该文件不含 PodDisruptionBudget，README 说明节点 drain 时单副本会经历 Recreate 中断、启动重跑幂等迁移，以及维护窗口内先确认无在途台账写入的操作顺序

### Requirement: seat-ledger 慢启动探针

seat-ledger Deployment MUST 配置 startupProbe，以 `httpGet` 探测源码中真实存在的 `GET /health/live`（恒返回 200、不触库），配置 `periodSeconds: 10` 与 `failureThreshold: 30`，给出至少 300 秒启动预算以覆盖启动时自动执行的数据库迁移窗口。startupProbe 成功前 kubelet MUST NOT 并发执行 liveness 与 readiness 探针；startupProbe 成功后既有 `/health/live` liveness 与 `/health/ready` readiness 接管。超过预算进程仍未监听时 startupProbe 失败并触发容器重启。

#### Scenario: 迁移期间容器不被 liveness 误杀

- **WHEN** `runMigrations` 执行超过原 liveness 约 30-40 秒的杀容器宽限，但在 300 秒内完成并开始监听
- **THEN** startupProbe 成功前 liveness 不产生失败计数，容器不被重启；startupProbe 成功后 readiness 依据 `/health/ready` 的 SELECT 1 与迁移状态决定是否接收流量

#### Scenario: 探针路径与 schema 真实有效

- **WHEN** 对照 `services/seat-ledger/src/routes/health.ts` 核对路径，并对清单执行 kubectl dry-run
- **THEN** `/health/live` 是存在的 GET 路由，startupProbe 字段通过 `kubectl apply --dry-run=client` 校验；`--dry-run=server` 与真实迁移抽验标注为九江真机项

### Requirement: 基础镜像摘要固定与来源可追溯

全部 Dockerfile 引用上游镜像的 `FROM` 行 MUST 以 `<name>:<tag>@sha256:<digest>` 钉住多架构清单摘要，覆盖 `node:22-bookworm-slim`、`node:22-slim`、`debian:bookworm-slim`、`nginxinc/nginx-unprivileged:stable-alpine` 的全部上游引用；阶段别名 FROM（如 `FROM deps AS build`）保持不钉。digest MUST 在实施时以 `docker buildx imagetools inspect <name>:<tag>` 输出顶部 Digest（sha256 加 64 位十六进制）取值，并记录日期与上游 tag；同一 tag 在多阶段、多文件 MUST 复用同一 digest。digest 更新方式（人工或未来 robot 定期重跑取值命令）MUST 在 design 留痕，且 MUST NOT 引入新运行时依赖。

#### Scenario: 所有上游 FROM 行携带摘要

- **WHEN** 对六个 Dockerfile 执行 `grep -hE '^FROM (node:|debian:|nginxinc/)'`
- **THEN** 每个上游引用行都包含 `@sha256:` 与 64 位十六进制摘要，不存在遗漏摘要的浮动 tag；阶段别名 FROM 不被误钉

#### Scenario: 摘要可追溯到上游 tag

- **WHEN** 按记录的四个上游引用与 digest 执行 `docker buildx imagetools inspect <ref>@sha256:<digest>`
- **THEN** 摘要解析成功且 Name 与记录的上游 tag 一致，验证报告包含四个 digest 与取值日期；联网取值与实际构建为用户批准后的实施项

### Requirement: 出口默认拒绝与显式白名单

`deploy/k8s/network-policies.yaml` SHALL 新增选中命名空间全部 Pod 的 `default-deny-egress` NetworkPolicy（空 podSelector、policyTypes 含 Egress、无 egress 规则），使所有 Pod 出站转为白名单制。全部放行 MUST 由按工作负载拆分的显式 egress 策略表达，并 MUST 与既有 9 条 ingress 策略叠加共存、不修改其语义。默认拒绝对象 MUST 在全部 allow 规则与 egress-tunnel 验证就位后最后 apply；apply 前 MUST 完成 server dry-run 与依赖核对，禁止只 apply 单条 DNS 规则。

#### Scenario: 默认拒绝与白名单同时生效

- **WHEN** CNI 启用 NetworkPolicy 执行且整套 egress 策略应用完成，从无任何 egress 授权的临时 Pod 发起任意外连
- **THEN** 外连被拒绝或超时；同一时刻白名单内工作负载的 DNS、PostgreSQL、Redis、egress-proxy 连接全部正常

#### Scenario: 既有 ingress 链路不回归

- **WHEN** egress 策略与既有 ingress 策略同时存在后执行 README 冒烟
- **THEN** web-console 三个反代、New API 到 adapter/router 的跨命名空间入口、各服务 `/health/ready` 行为与 apply 前一致，已建立入站连接的回包不被 egress 默认拒绝阻断

### Requirement: DNS 最小放行

egress 白名单 SHALL 为需要名称解析的工作负载放行到集群 DNS 的 UDP 与 TCP 53，放行形态 MUST 按现场 DNS 架构二选一：常规形态用 namespaceSelector 选 `kube-system` 中 `k8s-app=kube-dns` Pod；若 Pod 的 `/etc/resolv.conf` 指向 NodeLocal DNSCache 链路本地地址，则 MUST 改用该实际地址的 /32 ipBlock 放行 UDP/TCP 53。MUST NOT 向任意外部 DNS 地址放行 53。egress-tunnel 以固定 IP 直连 SSH，MUST NOT 被授予 DNS 放行。

#### Scenario: 仅集群解析器可达

- **WHEN** 在 seat-router Pod 解析 `postgres.<NAMESPACE>.svc.cluster.local` 等集群域名
- **THEN** 解析成功且查询只发往现场架构对应的集群 DNS；向外部解析器 IP 的 UDP/TCP 53 连接被 egress 策略拒绝

#### Scenario: NodeLocal 形态按现场切换

- **WHEN** 实施核对发现 `/etc/resolv.conf` 指向 `169.254.x` 链路本地地址
- **THEN** DNS 规则以实际 IP 的 /32 ipBlock 放行 53 并通过真机解析验证；未完成该核对前不得 apply `default-deny-egress`

### Requirement: 集群内代理不承载明文上游凭证

集群内代理入口 SHALL 为 `http://egress-proxy.<NAMESPACE>.svc.cluster.local:3128`，该代理面 MUST NOT 要求 Proxy-Authorization 或 Basic 认证，仓库清单、ConfigMap 与新增 Secret MUST NOT 包含 Squid 账号密码。上游认证与环回免认证端口配置 MUST 限定在出海服务器侧（仅环回绑定）。含 Basic 凭证的旧 `HTTPS_PROXY` Secret 键 MUST 保留不删作为回滚来源。3128 端口 MUST 由 egress-tunnel 上的 ingress NetworkPolicy 限制为仅 assistant-adapter 与 seat-agent Pod 可访问。

#### Scenario: 无凭证经集群代理完成 CONNECT

- **WHEN** assistant-adapter 以不含 userinfo 的 `HTTPS_PROXY` 指向 egress-proxy:3128 发起上游请求
- **THEN** CONNECT 经 SSH 隧道到达 Squid 并成功转发到 googleapis 端点；集群内新增配置与 Secret 中不存在代理密码字段

#### Scenario: 未授权工作负载访问代理面被拒

- **WHEN** 白名单外的 Pod（含其他命名空间 Pod）向 egress-proxy:3128 发起 TCP 连接
- **THEN** 连接被 egress-tunnel 的 ingress NetworkPolicy 拒绝；assistant-adapter 与 seat-agent 的连接被允许

### Requirement: 隧道受限密钥与断线自愈

系统 SHALL 以 `egress-tunnel` Deployment 运行 `ssh -N -L 0.0.0.0:3128:127.0.0.1:<squid-port>` 到固定地址 `43.163.112.48:22`。私钥 MUST 由 Secret 只读挂载，仓库只存占位骨架；服务器 authorized_keys 公钥 MUST 为 `restrict,port-forwarding,permitopen="127.0.0.1:<squid-port>"` 受限行，禁用 pty、agent 与 X11，且不得转发 permitopen 之外目标。客户端 MUST 配 ServerAliveInterval/CountMax、ExitOnForwardFailure 与 ConnectTimeout；进程退出后 MUST 由 `restartPolicy: Always` 重建，Pod MUST 配 3128 的 tcpSocket 存活与就绪探针。

#### Scenario: 受限密钥无法获取 shell 或越权转发

- **WHEN** 持有该私钥的连接请求执行远程命令、请求 agent 转发或把本地端口转发到 permitopen 之外的目标
- **THEN** 服务器拒绝 shell/命令与越权转发，仅允许到指定 Squid 环回端口的本地转发

#### Scenario: 隧道断线后被检测并自愈

- **WHEN** SSH 会话中断且 ServerAlive 连续探测失败
- **THEN** ssh 在约三个心跳周期内非零退出，容器按 Always 重启并重新建立转发；readiness 恢复后 Service 重新产生端点，退出码与重启事件可在容器日志和 Pod 事件中查到

### Requirement: 代理链路可观测与回滚

本 change SHALL 只定义隧道日志、探针与健康面，MUST NOT 部署 Prometheus、Grafana 或采集器栈（归 add-observability-stack）。ssh 客户端日志 MUST 输出到容器 stdout/stderr，入口脚本 MUST 在 ssh 退出时打印含退出码与 UTC 时间的标记行；readiness 失败时 Service MUST 摘除端点。经代理请求量 MUST 能以 assistant-adapter 既有访问日志与出海服务器 Squid access.log（目标域名、状态码、字节数）核对。部署文档 MUST 写明分级回滚：rollout undo 恢复 Secret 型 HTTPS_PROXY、观察期保留的直连 ipBlock 规则、显式删除新增 egress 策略与 default-deny-egress 的顺序、服务器公钥与环回端口的撤销步骤。

#### Scenario: 断连在日志探针与端点上可见

- **WHEN** ssh 进程退出或隧道不可用
- **THEN** `kubectl logs` 出现退出标记行，Pod RESTARTS 增加；readiness 失败期间 EndpointSlice 无可用端点，恢复后日志出现新的认证成功记录

#### Scenario: 按文档回滚到直连认证代理

- **WHEN** 在批准的回滚窗口执行文档中的 rollout undo 与策略回滚步骤
- **THEN** assistant-adapter 恢复引用旧 Secret 的 HTTPS_PROXY，并经保留的 `43.163.112.48/32:1087` 临时放行规则恢复通道一；全过程不删除旧 Secret 键，服务器与集群状态可按文档逆向恢复

### Requirement: 工作负载最小出口权限

每个工作负载 SHALL 仅获得其依赖所需的最小 egress：web-console 到 seat-router:3000、seat-ledger:3100、assistant-adapter:3000；seat-router 到 postgres:5432、redis:6379、seat-agent:8790；seat-ledger 与 seat-router-migrate 到 postgres:5432；assistant-adapter 到 postgres:5432、redis:6379、egress-tunnel:3128；seat-agent 到 egress-tunnel:3128；egress-tunnel 仅到 `43.163.112.48/32` 的 TCP 22。PostgreSQL 与 Redis Pod MUST NOT 获得主动外发规则。镜像拉取由节点 containerd 承担，MUST NOT 在 Pod egress 规则中放行 Harbor 地址。

#### Scenario: 依赖连通而多余目标被拒

- **WHEN** 默认拒绝与全部白名单应用后执行 README 冒烟与连接抽测
- **THEN** 矩阵列出的每条依赖连接成功；从对应 Pod 向未列出的内部目标（如 seat-ledger 连 redis:6379）或非授权端口发起的连接被拒绝

#### Scenario: 镜像拉取不受 Pod egress 策略影响

- **WHEN** 工作负载滚动到 Harbor 中的新 git-sha 镜像 tag
- **THEN** 节点 containerd 经节点网络拉取镜像成功，即使 Pod 自身的 egress 规则不含 Harbor 主机或网段
