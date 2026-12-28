# Spec Delta

## ADDED Requirements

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
