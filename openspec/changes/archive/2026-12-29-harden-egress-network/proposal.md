# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/真机 apply 与用户凭证项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

当前出海链路有两个并列风险。

第一，代理凭证在公网段明文。assistant-adapter 的 `HTTPS_PROXY` 把 Squid 账号 `jupiter-egress` 的 Basic 认证（用户名加密码）内嵌在 URL，经 Secret 注入 Pod；adapter 到海外服务器 `43.163.112.48:1087` 的 HTTP CONNECT 中，`Proxy-Authorization` 只是 base64 编码而非加密。能嗅探该公网路径、读到集群 Secret 或拿到渲染件的人，都可复用该凭证经公司出海出口访问 Google，审计只能追溯到共享账号。`deploy/k8s/README.md` 已知限制 #2 明确要求转长跑前改成集群内 SSH 隧道。

第二，命名空间没有 egress 隔离。`deploy/k8s/network-policies.yaml` 现有 9 条 NetworkPolicy 全部只做 ingress，任何 Pod 被攻陷或应用存在 SSRF 时都可任意外连（数据外传、访问云元数据或内网其他系统）。文件尾注释已说明 egress 必须成套做：DNS 加各工作负载依赖加 agy 对外出口，单独加一条 DNS 放行会把 seat-router 等服务全部出站掐断。Virgo 生产设计 §11.2 要求「出口只放行 Google 域名与集群内地址，令牌泄露后也无法外传」。seat-agent 与 agy 链路在 add-seat-dispatch 4.2–5.5 上线前，成套 egress 白名单与代理生效验证必须先就位，否则默认拒绝一旦 apply 就会打断未登记的出站依赖。

本 change 用「集群内无认证代理 Service 加 SSH 受限隧道」消除公网明文凭证，用「默认 egress 拒绝加逐工作负载白名单」收口出站面，并把必须在真机窗口完成的验证显式标为 BLOCKED。

## What Changes

- 新增 `egress-tunnel` Deployment 与 `egress-proxy` ClusterIP Service（端口 3128）：Pod 内运行 `ssh -N -L 0.0.0.0:3128:127.0.0.1:<squid 环回端口>` 到固定 IP `43.163.112.48:22`；私钥以 Secret 只读挂载，服务器端公钥使用 `restrict,port-forwarding,permitopen=` 受限行；配置 ServerAliveInterval/CountMax、ExitOnForwardFailure、tcpSocket 探针与 `restartPolicy: Always` 实现断线自愈。
- 出海服务器侧配套（实施窗口、需用户批准）：核对或新增仅环回监听、免 Basic 认证的 Squid 端口（建议 127.0.0.1:1088，现有 0.0.0.0:1087 与 Basic 认证不动），使集群内代理面不需要代理密码，访问控制交给 NetworkPolicy。
- 成套 egress NetworkPolicy：新增 `default-deny-egress`（podSelector 为空）、DNS 最小放行（UDP/TCP 53 到 kube-dns，并注明 NodeLocal DNSCache 形态实施时核对）、按工作负载拆分的白名单（web-console、seat-router、seat-ledger、assistant-adapter、seat-router-migrate、seat-agent、egress-tunnel），以及 egress-tunnel 自身的 ingress 授权策略（仅 adapter 与 seat-agent 可访问 3128）。
- assistant-adapter 切换到 `http://egress-proxy.<NAMESPACE>.svc.cluster.local:3128`（URL 不含凭证）；旧含 Basic 凭证的 `HTTPS_PROXY` Secret 键保留不删作为回滚；切换观察期保留 adapter 直连 `43.163.112.48:1087` 的临时 ipBlock 规则，稳定后另任务移除。
- seat-agent/agy-shell 代理预案：部署模板与环境变量（`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`）指向 egress-proxy，并核对 seat-agent 到 agy 子进程的环境变量透传；agy 为 Go 二进制，是否按标准惯例使用代理须在 E1 真机窗口验证。
- 密钥生成与轮换流程、隧道日志/探针/请求量观测口径（不建 Prometheus 栈）、回滚步骤、与现有 9 条 ingress 策略及 `network-policies.yaml` 尾注释模板的合并方式，全部写入 design、tasks 与部署 README 更新任务。
- 真机验证全部标 BLOCKED-ON-现场，搭 add-seat-dispatch 4.2–5.5 同一窗口：CNI egress 执行性、DNS 写法、Squid 日志看到 agy 的 CONNECT（默认环回免认证模式按专用日志标签归因；若评审选择端到端 Basic 模式则继续按 `jupiter-egress` 账号归因，取舍见 design D1.1）、agy 代理继承与 DNS 泄漏、隧道断连快速失败与自愈计时、回滚演练。

## Non-goals

- 每身份独立出口 IP 或每身份独立代理隔离：Virgo 生产设计 §5.4/§5.5 已列为后续项，另立 change，本 change 只提供集群级共享出口隧道。
- 出海线路开通与海外代理服务器本身的部署运维：公司 Moldex Proxy（Squid 1087、Dante 1080）与服务器 `43.163.112.48` 已存在，本 change 只做集群侧隧道与最小服务器配置核对。
- 监控栈部署（Prometheus、Grafana、ServiceMonitor、告警规则）：归 `add-observability-stack`；本 change 只定义日志、探针、重启计数与 Squid 侧日志等观测端点和口径。
- GE 令牌自动刷新：归 `add-ge-credential-refresh`，本 change 不改动令牌注入与续期流程。
- 任何立项阶段的实际 SSH、集群、服务器或凭据操作：本 change 仅产出四工件草案；密钥生成、公钥安装、Squid reload、apply 与真机验证均为批准后的实施任务。
- 海外服务器既有风险（如 postgres 对公网监听、ufw/fail2ban 未启用）的整改：超出本 change 范围，只在 design 风险节记录。
- NetworkPolicy 对跨命名空间 `moldex-maas-new` 出站的管控：该命名空间工作负载不由本仓策略选中，本 change 只管 jupiter 命名空间。

## Capabilities

### Modified Capabilities

- `k8s-deployment`：在已归档的「交叉构建、镜像、部署模板、凭证占位、部署顺序文档、验证状态如实标注」需求面上新增 6 条 ADDED 需求：出口默认拒绝与显式白名单、DNS 最小放行、集群内代理不承载明文上游凭证、隧道受限密钥与断线自愈、代理链路可观测与回滚、工作负载最小出口权限。不删除、不重写已归档需求；部署模板新增 egress-tunnel 工件与 egress 策略属于对「k8s 部署模板」需求面的扩展，以本 delta 为准。

## Impact

- 部署清单（apply 阶段，批准后才改）：新增 `deploy/k8s/egress-tunnel.yaml`（Secret 占位、known_hosts ConfigMap、Deployment、Service）；修改 `deploy/k8s/network-policies.yaml`（追加 egress 段并替换文件尾注释态 DNS 模板为正式规则与说明）、`deploy/k8s/assistant-adapter.yaml`（代理 env 来源从 Secret 改为无凭证 ConfigMap 值，旧 Secret 键保留注释）、`deploy/k8s/seat-agent.yaml`（代理 env 与注释）、`deploy/k8s/README.md`（已知限制 #2、网络策略节、占位符清单、真机验证与回滚 runbook）。
- 镜像：新增 egress-tunnel 轻量镜像（建议 alpine 加 openssh-client，推 Harbor，linux/amd64，git-sha tag）；可能扩展 `deploy/scripts/buildx-push.sh` 或在 tasks 中给出独立 buildx 命令。
- 服务代码：预计无需改业务逻辑；仅当 E1 前的静态核对发现 seat-agent/agy-shell 环境变量白名单剥离 `HTTP(S)_PROXY` 时，才做最小透传修复并补单测，且与在途 change `harden-agy-runtime` 同文件改动串行协调。
- 服务器（需用户当场批准）： authorized_keys 追加受限公钥行；可能新增 Squid 环回免认证端口段并 reload；不重启服务器、不动现有 1087/1080 监听与账号。
- 真机依赖：任务 1.x、2.3、3.5、第 4 组全部 BLOCKED-ON-九江现场窗口，建议与 `add-seat-dispatch` 4.2–5.5 合并为同一现场轮次，避免重复登录与重复烧 GE 额度；未获用户明确批准前不执行。
- 密钥卫生：SSH 私钥与服务器指纹只存在于实施期操作员临时介质、集群 Secret 与服务器 authorized_keys；禁止写入本 change 目录、仓库其他文件、Virgo 知识库或记忆文件。
