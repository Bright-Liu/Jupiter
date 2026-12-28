# Design

> 本文是 `harden-egress-network` 的立项设计草案。所有集群、服务器与凭据动作都在用户批准后的实施窗口执行；本文中的行号、镜像 tag、IP 与端口以 2026-12-28 仓库与记忆为锚点，apply 时以现场核对为准。

## Context（现状锚点）

### 出海代理现状

- 海外出海服务器 `43.163.112.48`（Ubuntu 24.04，x86_64，`ubuntu` 用户 sudo 免密）运行公司 Moldex Proxy：Squid HTTP 代理监听 `0.0.0.0:1087`，Basic 认证（realm `Moldex Proxy`，账号文件 `/etc/squid/passwd`），仅放行 CONNECT 到 443 与 80/443/8080；Dante SOCKS5 监听 `0.0.0.0:1080`。
- 2026-12-27 已经用户批准创建专用账号 `jupiter-egress`；回滚命令 `sudo htpasswd -D /etc/squid/passwd jupiter-egress`。账号密码只在集群 Secret `assistant-adapter-secret` 的 `HTTPS_PROXY` 全值与当时的本机临时文件中，不进仓库、记忆与本文。
- 本机直连该服务器 SSH 在横幅前被断，运维路径是借九江集群节点跳转：`ssh -J 192.169.33.2 ubuntu@43.163.112.48`。
- 通道一已真机打通：`assistant-adapter` ConfigMap 设 `NODE_USE_ENV_PROXY=1` 与 `NO_PROXY=localhost,127.0.0.1,::1,.svc,.cluster.local`，Secret 注入 `HTTPS_PROXY=http://jupiter-egress:<密码>@43.163.112.48:1087`（见 `deploy/k8s/assistant-adapter.yaml` 第 35–40、72、174–178 行）。Node 22.24 全局 fetch 实测识别这些变量。
- 已知限制 #2（`deploy/k8s/README.md` 约 378–379 行）：Basic 凭证内嵌 URL，公网段明文，转长跑前改集群内 SSH 隧道。

### 网络策略现状

- `deploy/k8s/network-policies.yaml` 有 9 条策略：1 条 `default-deny-ingress`（podSelector 为空、policyTypes 仅 Ingress）加 8 条按调用关系放行的 ingress 策略，覆盖 web-console→adapter/router/ledger、apps→PG、router→Redis、router→seat-agent、moldex-maas-new→adapter/router。
- 文件尾第 274–309 行是注释态 `allow-egress-dns` 模板，并明确警告：NetworkPolicy 语义是「任一带 Egress 规则的策略选中某 Pod，其出站立即转白名单制」，只放 DNS 会掐断 PG/Redis 等依赖，egress 必须成套做；若有 NodeLocal DNSCache，只放行 kube-system 的 53 会打不通 DNS。
- 已部署工作负载与 Pod 标签（NetworkPolicy 选中的是 Pod 标签）：
  - `web-console`（nginx，反代 `seat-router.<ns>.svc:3000`、`seat-ledger.<ns>.svc:3100`、`assistant-adapter.<ns>.svc:3000`）。
  - `seat-router`（→ `postgres:5432`、`redis:6379`、`seat-agent:8790`；配置见 seat-router.yaml 第 28、44、48 行）。
  - `seat-ledger`（→ `postgres:5432`）。
  - `assistant-adapter`（→ `postgres:5432`、`redis:6379`、当前直连 `43.163.112.48:1087`）。
  - `seat-router-migrate`（Job Pod 标签独立为 `app.kubernetes.io/name: seat-router-migrate`，仅 → `postgres:5432`；Job 元数据标签仍可能是 seat-router，策略按 Pod 标签选）。
  - `seat-agent`（模板已写未 apply；→ 未来经代理访问 GE/agy 上游；入站只接受 seat-router:8790）。
  - `postgres-incluster`、`redis-incluster`（StatefulSet，不主动外发；Service 名分别为 `postgres`、`redis`）。
- ingress 策略已在真机正反验证过 CNI 执行性（README 安全基线真机清单第 5 项），但 egress 方向尚未首次验证。

### 应用侧超时现状

- adapter 上游客户端 `services/assistant-adapter/src/upstream/client.ts` 已用 `AbortSignal.timeout(timeoutMs)` 与外部 signal 合并，超时归类为 `upstream_timeout`；配置键 `GE_UPSTREAM_TIMEOUT_MS`（`src/config.ts` 第 49、164 行）缺省 300000ms（5 分钟）。即隧道彻底断连时，请求存在 300 秒的外边界，不会无限挂起；但是否满足「快速失败」预期要在 E1 实测，必要时另立代码改动增加连接阶段超时，不在本 change 预设代码修改。

## Goals / Non-Goals（设计目标）

Goals：

1. 集群内到代理的链路不带代理认证、不含明文上游密码；凭证只存在于 SSH 私钥（集群 Secret）与服务器侧。
2. 命名空间全部 Pod 出站默认拒绝，按工作负载最小放行；规则可 dry-run、可真机正反验证、可回滚。
3. 隧道断线自动退出并由 k8s 重启恢复，探针能把不可用隧道从 Service 端点摘除。
4. 不破坏现有 9 条 ingress 策略与已打通的通道一流量；切换可快速回滚。
5. 真机未知项（Squid 环回认证、agy 代理继承、DNS 泄漏、断连时延）有明确验证步骤与判定标准，未验证不得在 README 标已验证。

Non-Goals 与 proposal 一致：每身份独立出口、出海线路开通、监控栈、令牌刷新、立项阶段任何实际操作。

## Architecture

### 拓扑

```
                         九江 k8s 集群（namespace jupiter，CNI 执行 NetworkPolicy）
 ┌──────────────────────────────────────────────────────────────────────────────┐
 │                                                                              │
 │  moldex-maas-new 命名空间（不由本仓 egress 策略选中）                          │
 │      │ HTTP 跨 ns（现有 ingress 策略已放行到 adapter/router）                  │
 │      ▼                                                                       │
 │  web-console ──┬─► seat-router ──┬─► postgres:5432  (pod: postgres-incluster)│
 │  (nginx)       ├─► seat-ledger ──┼─► redis:6379     (pod: redis-incluster)   │
 │                └─► assistant-    │                  ▲                        │
 │                    adapter ──────┼──────────────────┘                        │
 │                    │             ├─► seat-agent:8790 (pod: seat-agent)       │
 │                    │ PG/Redis    │        │                                  │
 │                    │             │        │ agy-shell/agy 子进程              │
 │                    ▼             │        ▼                                  │
 │           egress-proxy:3128 ◄────┴────────┘  (ClusterIP Service，无代理认证)  │
 │           (Service → pod egress-tunnel，ingress NP 仅放行 adapter/seat-agent) │
 │                    │                                                         │
 │           ┌────────▼─────────┐                                               │
 │           │ egress-tunnel    │  ssh -N -L 0.0.0.0:3128:127.0.0.1:1088        │
 │           │ (alpine+ssh)     │  ServerAliveInterval=30 CountMax=3             │
 │           └────────┬─────────┘  ExitOnForwardFailure=yes                     │
 │                    │ egress NP 仅允许 TCP 22 到 43.163.112.48/32              │
 └────────────────────┼─────────────────────────────────────────────────────────┘
                     │ SSH（加密，受限公钥：permitopen=127.0.0.1:1088）
                     ▼
        出海服务器 43.163.112.48（公司 Moldex Proxy 同机）
        ┌──────────────────────────────────────────────┐
        │ sshd :22                                      │
        │ Squid 0.0.0.0:1087  Basic（现状不动）          │
        │ Squid 127.0.0.1:1088 环回免认证（拟新增/核对） │
        │      │ CONNECT *.googleapis.com:443           │
        └──────┼───────────────────────────────────────┘
               ▼
        Google GE 端点（discoveryengine/oauth2/cloudcode-pa .googleapis.com）
```

要点：

- adapter 与 seat-agent 只知道 `http://egress-proxy.<NAMESPACE>.svc.cluster.local:3128`，URL 无 userinfo，集群内不传递 Squid 密码。
- 3128 的访问控制有两层：Service 是 ClusterIP（集群内可达），egress-tunnel 的 ingress NetworkPolicy 只选中 adapter 与 seat-agent 两类 Pod；其他命名空间与同命名空间未授权 Pod 连不上。
- egress-tunnel 自身的出站只有一条：TCP 22 到 `43.163.112.48/32`。它用 IP 字面量直连，不需要 DNS，也不能访问 PG/Redis 或元数据地址。
- SSH 本地转发把 tunnel Pod 的 3128 经加密 SSH 通道接到服务器环回的 Squid 端口；Squid 看到的 TCP 对端是服务器本机 sshd 进程（127.0.0.1）。

### 建连时序（首次切流）

```
adapter Pod                kube-proxy/CNI            egress-tunnel Pod            出海服务器 sshd/Squid
    │  TCP → egress-proxy:3128   │ DNAT → tunnel Pod IP   │                            │
    │ ──────────────────────────►│ ──────────────────────►│ ssh -L 已监听 3128          │
    │                            │                        │ （启动时已建 SSH 隧道）       │
    │  CONNECT host:443          │                        │ 经 SSH channel 转发          │
    │ ───────────────────────────────────────────────────►│ ───────────────────────────►│ Squid 127.0.0.1:1088
    │                            │                        │                            │ CONNECT host:443 → Google
    │◄────────────────────────────────────────────────────│◄────────────────────────────│ 200 + TLS 透传
```

## Trust Boundaries（信任边界与残余风险）

- B1 集群内东西向边界：jupiter 命名空间内的 Pod 网络由 CNI NetworkPolicy 执行。现有 ingress 策略把入站收敛到白名单调用方；本 change 再把出站收敛到 DNS 加逐工作负载依赖。信任假设是 CNI 确实执行策略（README 已对 ingress 做过正反真机验证，egress 方向在任务 2.4 首次验证）；flannel 裸装等不执行策略的 CNI 会让本设计的网络隔离全部失效，任务 2.1 要求先核对，不满足则停止应用并报用户决策。
- B2 集群到公网边界：命名空间到公网的唯一显式出口是 egress-tunnel 到 `43.163.112.48/32` 的 TCP 22。SSH 承载机密性与完整性；私钥是集群侧唯一长期凭据，且对应公钥在服务器被 `restrict+permitopen` 锁死为只能转发到 Squid 环回端口，泄露后的爆炸半径是「可借用公司代理访问 GE 域名」，拿不到服务器 shell 与内网其他目标。adapter/seat-agent 自身没有任何公网路由。
- B3 出海服务器侧边界：服务器同时运行公司 Moldex Proxy 与其他服务，本 change 不改变其公网攻击面：`0.0.0.0:1087` 的 Basic 认证与 `0.0.0.0:1080` 维持现状；新增 Squid 端口只绑 `127.0.0.1`，公网不可达；新增 authorized_keys 行是受限密钥而非管理员密钥。记忆记录的既有风险（postgres 5432 对公网监听、ufw/fail2ban 未启用、`PermitOpen any` 全局默认）不属于本 change 范围，只在此登记，建议另立服务器加固事项。
- B4 集群内代理面边界：`egress-proxy:3128` 是 ClusterIP 且无代理认证（模式一），其授权完全依赖 egress-tunnel 上的 ingress NetworkPolicy 与「ClusterIP 仅集群内可达」。残余风险：任何已在集群内获得 Pod 执行能力的攻击者，若其 Pod 标签能伪装成 assistant-adapter/seat-agent，或 CNI 策略被绕过/误配，即可使用代理；Pod 标签不是强身份，未来如需更强保证应引入服务网格/mTLS（另立 change）。模式二（D1.1）还额外保留 Squid 密码在集群 Secret 中，残余风险与现状同类但不再暴露于公网明文。
- B5 凭据与知识沉淀边界：SSH 私钥只允许存在于集群 Secret（etcd 静态加密现状见 U8）与实施期操作员 0700 临时目录；Squid 密码只在旧 Secret 与服务器 `/etc/squid/passwd`；禁止把私钥、密码、可直接登录的完整命令写入本 change 目录、仓库其他位置、Virgo 知识库或记忆文件。主机指纹与公钥本身不是机密，可写入 ConfigMap/报告。
- B6 跨命名空间边界：`moldex-maas-new` 等其他命名空间不受本 change 策略选中；它们到 jupiter 的入站由现有 ingress 策略管控，回包由 conntrack 放行。jupiter Pod 不获得向其他命名空间主动发起连接的 egress 授权（白名单目标均在本命名空间或外部固定 IP）。

## Decisions（关键决策）

### D1. 集群内代理无认证；Squid 侧新增环回免认证端口，而不是在隧道 Pod 注入密码

任务要求「集群内无代理认证，靠 NetworkPolicy 限制授权工作负载访问 3128」。但现状 Squid 在 `0.0.0.0:1087` 对所有来源强制 Basic（无凭证返回 407，记忆已实测）。SSH 转发落点若是 1087，adapter 不带 `Proxy-Authorization` 仍会收到 407。两条解法：

- 方案 A（推荐）：在服务器新增仅绑定 `127.0.0.1:1088` 的 Squid 端口，配 `http_access allow localhost`（或等价 ACL），不动 1087 的公网 Basic 监听。SSH 受限公钥 `permitopen="127.0.0.1:1088"`。集群内 3128 无认证；能到达 1088 的只有服务器本机进程，而能建立到该环回转发的只有持受限私钥的 SSH 连接。
- 方案 B（不推荐）：转发到 1087，在 adapter 环境保留 Basic 凭证（或在隧道 Pod 加本地认证注入代理）。密码仍以 Secret/环境变量形式存在于集群，不满足「集群内代理不承载明文上游凭证」的目标，且 NetworkPolicy 配错时代理密码仍可被同集群 Pod 尝试使用。仅当用户不批准改 Squid 配置时，才退回方案 B 并重新评审本 change 的规格口径。

实施第一步是只读核对：从跳转链路在服务器上执行 `curl -x http://127.0.0.1:1087 -sS -o /dev/null -w '%{http_code}\n' https://www.google.com/generate_204`（或 Squid 主机上的等价探测）。若现状已对环回免认证（返回 204/200 而非 407），可直接复用 1087 并把 permitopen 定为 1087，不新增端口；若返回 407，则按方案 A 新增 1088。核对结论与实际端口在实施任务记录并回填 README/verification report；本文与 tasks 以 1088 为草案值。

服务器改动属用户批准项：新增配置建议落在 `/etc/squid/conf.d/jupiter-egress-tunnel.conf`（若 Squid 6 的 Debian/Ubuntu 打包默认 include conf.d；实施时先 `grep -n include /etc/squid/squid.conf` 核对）。1088 是免认证端口，只限源地址不够：目标端口管控 MUST 继承 1087 现有管控面（`acl CONNECT method CONNECT` 加 443/80/8080 端口白名单限定），并以 `http_access deny` 兜底，防止 1088 成为绕过 1087 端口白名单的后门。内容形态：

```
# 仅环回：给 jupiter 集群 egress-tunnel 的 SSH 转发使用，不对公网暴露。
http_port 127.0.0.1:1088
acl jupiter_tunnel_src src 127.0.0.1/32
# 目标端口管控继承 1087 管控面：CONNECT 仅限白名单端口，其余一律拒绝。
acl CONNECT method CONNECT
acl jupiter_ssl_ports port 443
acl jupiter_safe_ports port 80 8080
http_access deny !jupiter_safe_ports
http_access deny CONNECT !jupiter_ssl_ports
http_access allow jupiter_tunnel_src
# 不要在本段放行 0.0.0.0，也不要放宽白名单端口。
```

`http_access` 按首条匹配，对本段的约束有三条：

- 1088 段所在的 conf.d include 插入点必须位于主配置末尾的 `http_access deny` 之前，否则段内 allow 永不生效；任务 1.5 先核对 include 位置再落盘。
- 若 include 点早于主配置自身的 CONNECT/安全端口 deny，本段自带的 deny 兜底已生效，1088 不会放宽管控。
- 白名单端口值以任务 1.1 核对的 1087 现网 ACL 为准（443/80/8080 是当前记忆锚点），1088 与 1087 必须同口径。

reload 用 `sudo systemctl reload squid`（或现场实际服务名，记忆中为 Squid 6.14）；回滚删除该文件后 reload。验证：`ss -ltnp | grep -E '1087|1088'` 应见 1087 在 0.0.0.0、1088 仅 127.0.0.1；从服务器本机 `curl -x http://127.0.0.1:1088 ...` 成功，从公网路径对 1088 的连接必须失败（绑定环回天然不可达）；正负向 curl 判据见任务 1.5。

#### D1.1 日志归因与「按 jupiter-egress 账号看到 CONNECT」的取舍

任务书第 3 条要求 E1 时「Squid 日志按 jupiter-egress 账号看到 agy 流量 CONNECT」。方案 A 的环回免认证端口不经过 Basic 认证，Squid access.log 的用户字段（`%un`）会是 `-`，来源是 `127.0.0.1`，字面意义上不再出现 `jupiter-egress`。这是本草案唯一需要用户在评审时拍板的设计分歧，给两个模式：

- 模式一（草案默认，安全优先）：环回 1088 免认证，集群内（含新增 Secret/ConfigMap）不存在 Squid 密码；归因靠专用日志文件与固定标签——在 Squid 配置中用 `logformat` 为 1088 端口定义带常量标签 `jupiter-egress-tunnel` 的格式并 `access_log /var/log/moldex-proxy/egress-tunnel-access.log jupiter_tunnel_port`，日志行可按该标签、目标域名与时间窗识别「集群隧道流量」，但它不是认证账号。规格 R3 按此模式写成强制要求。
- 模式二（保留真实账号审计，兼容任务书字面）：SSH 转发落点改为 `127.0.0.1:1087`，adapter 与 seat-agent 的代理 URL 继续使用现有 Secret 中的 `http://jupiter-egress:<密码>@egress-proxy:3128`。3128 的 SSH 转发器自身不做认证（满足「集群内代理面无独立认证层、靠 NetworkPolicy 授权」），Basic 头作为端到端载荷经 SSH 加密穿过公网段，Squid 日志继续按 `jupiter-egress` 账号记录 CONNECT。收益是账号级审计与任务书字面一致；代价是 Squid 密码仍以 Secret 形式存在于集群（消除的是「公网明文」风险，未消除 Secret 泄露面），且与规格 R3「新增配置不含密码、代理面不要求 Proxy-Authorization」的严格表述有出入。若用户选模式二，apply 前先在本 change 内修订 R3 文案与任务 3.1/4.3，再走 validate。
- 两模式共同前提：SSH 受限密钥、egress NetworkPolicy、隧道自愈与 E1 验证项不变。立项草案按模式一写规格；E1 任务 4.3 同时写了两种模式下的账号/标签核对步骤，现场按用户批准的模式执行。

### D2. SSH 受限公钥：restrict + port-forwarding + 单一 permitopen

服务器 `ubuntu` 用户的 `~/.ssh/authorized_keys` 追加单行（公钥内容实施时生成，禁止写进本文/仓库）：

```
restrict,port-forwarding,permitopen="127.0.0.1:1088" jupiter-egress-tunnel@jiujiang-k8s
```

语义（OpenSSH 9.x，Ubuntu 24.04 自带）：

- `restrict` 关闭全部能力（pty、agent/X11 转发、用户 rc、执行等）；其后显式 `port-forwarding` 重新打开端口转发。
- `permitopen` 把可转发目标限制为 `127.0.0.1:1088` 这一个 host:port；`-L` 的目标若是其他端口或主机，服务器拒绝。
- 不设 `command=`：隧道以 `ssh -N` 建立且不需要执行远程命令；加 command 反而可能与 -N 语义冲突。
- 该密钥与管理员日常跳转密钥（经 `-J 192.169.33.2` 那条）是不同密钥；即使私钥从集群 Secret 泄露，攻击者也只能向 Squid 环回端口建转发，拿不到 shell、不能读服务器文件、不能转内网其他目标。

实施时必须真机验证三条拒绝路径：请求交互式 shell/执行命令被拒（`ssh -i key ubuntu@host 'id'` 应被关闭）、`-L` 到非 permitopen 端口被拒、agent 转发不可用。验证结果记入实施报告。

### D3. 密钥生成、存放与轮换

生成（实施窗口在操作员本机一个 0700 临时目录中执行；私钥不设 passphrase，因为 Pod 无人值守挂载，passphrase 会迫使引入 agent/侧车，复杂度不值得）：

```
ssh-keygen -t ed25519 -f jupiter_egress_tunnel_ed25519 -N '' -C 'jupiter-egress-tunnel@jiujiang-k8s'
```

存放边界：

- 私钥：仅两处。其一是集群 Secret `egress-tunnel-ssh` 的 `ssh-privatekey` 键（`kubectl create secret generic egress-tunnel-ssh --from-file=ssh-privatekey=<临时目录>/jupiter_egress_tunnel_ed25519`，或按仓库占位流程渲染 apply）；其二是操作员临时介质，窗口结束按 tasks 删除。仓库 `deploy/k8s/egress-tunnel.yaml` 的 Secret 段只给 `<SSH_PRIVATE_KEY_PLACEHOLDER>` 骨架，遵循已归档「凭证占位注入」需求。
- 公钥：服务器 `authorized_keys` 受限行，可公开；仓库可记录公钥指纹（`ssh-keygen -lf` 输出，不含私钥）用于核对，但不强制。
- 服务器主机密钥：首次经跳转链路用 `ssh-keyscan -p 22 43.163.112.48`（经 ProxyJump）或在服务器上直接读 `/etc/ssh/ssh_host_ed25519_key.pub` 获取，指纹经操作员第二通道核对后写入 `egress-tunnel-known-hosts` ConfigMap，挂载为 `/etc/ssh/known-hosts/known_hosts`，客户端 `StrictHostKeyChecking=yes`、`UserKnownHostsFile=/etc/ssh/known-hosts/known_hosts`。不使用 `accept-new`/`no`，避免首次连接 TOFU 被中间人。
- etcd 静态加密：实施前只读核对集群是否开启 kube-apiserver encryption-at-rest（`/etc/kubernetes/encryption/` 或托管集群配置）；未开启则在风险记录中写明「私钥在 etcd 为静态明文，依赖节点与 kubeconfig 边界」，是否推动集群层加密由用户/SRE 决定，不阻塞本 change 试点。

轮换步骤（双密钥重叠，避免断流）：

1. 按上面流程生成新密钥对（新文件名）。
2. 经 `-J` 跳转把新公钥行追加到 `authorized_keys`，旧行保留；用新私钥从临时调试 Pod 验证隧道可建。
3. 更新集群 Secret（`kubectl create secret generic egress-tunnel-ssh --from-file=ssh-privatekey=<新私钥> --dry-run=client -o yaml | kubectl apply -f -`），`kubectl -n jupiter rollout restart deploy/egress-tunnel`，等待 Ready 与冒烟通过。
4. 观察一个稳定窗口（建议至少 1 天，具体由用户定）后，删除服务器旧公钥行；删除操作员介质上的旧私钥。
5. 回滚：轮换窗口内若新密钥异常，把 Secret 数据改回旧私钥（轮换前的 Secret 导出备份存操作员 600 临时文件，窗口结束删除）并 restart；服务器新旧公钥并存期间两条路都可用。

吊销：紧急情况下直接删除服务器 `authorized_keys` 中对应行（立即失效，无需动集群），随后删除集群 Secret 与 Deployment。

### D4. egress-tunnel 工作负载规格要点

- 镜像：自建轻量镜像推 Harbor，见 D5。
- Deployment 名 `egress-tunnel`，Pod 标签 `app.kubernetes.io/name: egress-tunnel`、`app.kubernetes.io/part-of: jupiter`；起步 `replicas: 1`（试点；单隧道是 SPOF，靠 restart 自愈，滚动 `maxUnavailable: 1`/`maxSurge: 0` 或 Recreate，避免两副本同时抢同一转发目标——同一 restricted key 多连接本身允许，但试点不引入双副本复杂度）。
- Service：`egress-proxy`，ClusterIP，port 3128 → targetPort 3128，标签选择器选 egress-tunnel Pod。名字按任务指定为 `egress-proxy.jupiter.svc.cluster.local`。
- 容器参数（args 数组形态，避免 shell 注入）：

```
-N
-i /etc/ssh/key/ssh-privatekey
-o StrictHostKeyChecking=yes
-o UserKnownHostsFile=/etc/ssh/known-hosts/known_hosts
-o GlobalKnownHostsFile=/dev/null
-o ServerAliveInterval=30
-o ServerAliveCountMax=3
-o ExitOnForwardFailure=yes
-o ConnectTimeout=10
-o TCPKeepAlive=no
-L 0.0.0.0:3128:127.0.0.1:1088
ubuntu@43.163.112.48
```

- 自愈语义：`ServerAliveInterval=30` 每 30 秒发心跳，连续 3 次无响应（约 90 秒）ssh 退出；`ExitOnForwardFailure=yes` 保证端口转发建立失败时进程非零退出而不是假活；容器入口包一层极简 shell：执行 ssh，退出前向 stdout 打 `egress-tunnel ssh exited code=<n> at=<utc-ts>`，并以 ssh 退出码退出；`restartPolicy: Always`（Deployment 默认）由 kubelet 重建容器，RESTARTS 计数与 describe 事件可见。不在容器内写 while 重连循环：k8s 重启提供退避、可见计数与统一状态，避免「容器活着但隧道死了」的假健康。
- 探针：livenessProbe 与 readinessProbe 都用 `tcpSocket: port 3128`（kubelet 从节点侧探 Pod IP，与现有 9 条 default-deny-ingress 下四个服务探针已真机可用的事实同口径；若现场 CNI 对节点→Pod 也执行 ingress 策略导致探针失败——现有实证表明不会——则在实施时补一条允许节点网段到 3128 的 ingress 规则或改用 exec 探针 `ssh -O check` 不可行，优先 tcpSocket）。readiness 失败时 Service 摘除端点，adapter 连接会被快速拒绝而非挂到死端点。
- 安全上下文：`runAsNonRoot: true`、`runAsUser: 1000`、`allowPrivilegeEscalation: false`、`capabilities: drop: [ALL]`、`readOnlyRootFilesystem: true`；私钥 Secret 挂载 `/etc/ssh/key`（readOnly，defaultMode 0400），known_hosts ConfigMap 挂 `/etc/ssh/known-hosts`；如需 HOME 可写（ssh 理论上不写，因为 known_hosts 指向只读挂载且 StrictHostKeyChecking=yes），挂 emptyDir 到 `/tmp` 并设 `HOME=/tmp`。
- 资源保守初值：requests `cpu: 25m, memory: 32Mi`，limits `cpu: 200m, memory: 128Mi`（ssh 转发是轻量 IO；标注待真机压测校准，对齐仓库「资源初值保守」纪律）。
- 不挂 ServiceAccount token：`automountServiceAccountToken: false`（与其他工作负载基线一致）。
- 终止宽限：`terminationGracePeriodSeconds: 30`，preStop 可发 `SIGTERM` 给 ssh（容器主进程经入口 exec 或 tini 转发），ssh 收到信号关闭监听与隧道；30 秒足够。

### D5. 镜像选型：alpine + openssh-client 自建并推 Harbor

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| A. 自建 `alpine:3.20`（apply 时钉 digest）+ `apk add --no-cache openssh-client`，镜像推 `harbor.op.moldex.top/jupiter/egress-tunnel:<git-sha>` | 镜像约 15–25MB；只含 ssh 客户端；与现有 Harbor 交付链一致，节点不需要访问 Docker Hub；可钉 digest 与 git-sha tag | 新增一个镜像目录与构建步骤 | 推荐 |
| B. 直接用公共镜像 `alpine/openssh` 或 `linuxserver/openssh-client`，手工转推 Harbor | 免 Dockerfile | 上游入口脚本行为不可控（linuxserver 镜像偏向跑 sshd）；版本与 digest 不由本仓锁定；供应链审计弱 | 不采用 |
| C. 复用 `node:22-bookworm-slim` 基础装 openssh-client | 与 adapter 同源 | 镜像大（百 MB 级）；攻击面大；node 运行时对隧道无用 | 不采用 |

落地形态（apply 阶段任务，立项不创建）：新增 `deploy/egress-tunnel/Dockerfile`（或 `deploy/k8s/egress-tunnel/Dockerfile`，与部署清单同目录；构建上下文只需该目录，不依赖仓库根的 npm workspaces）：

```
FROM alpine:3.20@sha256:<apply 时核对并填入 digest>
RUN apk add --no-cache openssh-client && \
    adduser -D -u 1000 jupiter
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0755 /usr/local/bin/entrypoint.sh
USER jupiter
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
```

构建命令在任务中给出独立 `docker buildx build --platform linux/amd64 --push -t harbor.op.moldex.top/jupiter/egress-tunnel:<git-sha> deploy/egress-tunnel`；是否扩展 `deploy/scripts/buildx-push.sh` 的服务清单由 apply 阶段决定（该脚本当前只认五个 node 服务且上下文固定仓库根，强行纳入需要特判，独立命令更简单）。镜像 digest 与 tag 在 `egress-tunnel.yaml` 中钉死，遵循 `harden-delivery-baseline` 的 digest 方向（若该 change 已合并则按其规范）。

### D6. NetworkPolicy 设计与矩阵

策略命名沿用 `allow-<源>-to-<目标>` 风格；默认拒绝两条（ingress 已有，新增 egress）。所有同命名空间目标用 `namespaceSelector: kubernetes.io/metadata.name: <NAMESPACE>` 加 `podSelector` 双键 AND，与现有写法一致。外部 IP 用 `ipBlock`。

Egress 策略矩阵（端口均为目标端口；「策略名」为拟新增对象，最终 apply 时可按评审微调）：

| 源 Pod（podSelector） | 目标 | 端口/协议 | 方向/动作 | 拟用策略 |
|---|---|---|---|---|
| 全部 Pod（podSelector: {}） | 无 | — | Egress 默认拒绝（policyTypes: [Egress]，无 egress 规则） | `default-deny-egress` |
| web-console, seat-router, seat-ledger, assistant-adapter, seat-router-migrate, seat-agent（matchExpressions In 六标签） | kube-system `k8s-app=kube-dns`（或现场核对后的 NodeLocal 地址） | UDP 53、TCP 53 | Egress allow | `allow-egress-dns` |
| web-console | assistant-adapter Pod | TCP 3000 | Egress allow | `allow-web-console-egress-upstreams` |
| web-console | seat-router Pod | TCP 3000 | 同上（同策略多条规则） | 同上 |
| web-console | seat-ledger Pod | TCP 3100 | 同上 | 同上 |
| seat-router | postgres-incluster | TCP 5432 | Egress allow | `allow-seat-router-egress-deps` |
| seat-router | redis-incluster | TCP 6379 | Egress allow | 同上 |
| seat-router | seat-agent | TCP 8790 | Egress allow | 同上 |
| seat-ledger | postgres-incluster | TCP 5432 | Egress allow | `allow-seat-ledger-egress-postgres` |
| seat-router-migrate | postgres-incluster | TCP 5432 | Egress allow | `allow-migrate-egress-postgres` |
| assistant-adapter | postgres-incluster | TCP 5432 | Egress allow | `allow-assistant-adapter-egress-deps` |
| assistant-adapter | redis-incluster | TCP 6379 | Egress allow | 同上 |
| assistant-adapter | egress-tunnel | TCP 3128 | Egress allow | 同上 |
| assistant-adapter（仅切换观察期，稳定后删） | `43.163.112.48/32` ipBlock | TCP 1087 | Egress allow（直连旧代理回滚保险） | `allow-adapter-egress-direct-proxy-rollback` |
| seat-agent | egress-tunnel | TCP 3128 | Egress allow | `allow-seat-agent-egress-proxy` |
| egress-tunnel | `43.163.112.48/32` ipBlock | TCP 22 | Egress allow | `allow-egress-tunnel-to-ssh` |
| egress-tunnel（ingress 侧） | 源 assistant-adapter、seat-agent → 本 Pod 3128 | TCP 3128 | Ingress allow（与 default-deny-ingress 叠加） | `allow-authorized-to-egress-proxy` |

明确不允许的项：

- postgres-incluster、redis-incluster 无任何 egress allow 规则（已含在 `default-deny-egress` 空选择器内）；它们对已建立入站连接的回包由 CNI conntrack 放行，不需要 egress 规则。
- 不放行 Harbor：镜像拉取是节点 containerd 经节点网络完成，源不是 Pod，Pod egress NetworkPolicy 不管控。
- 不放行云元数据地址 `169.254.169.254/32`；默认拒绝即覆盖，无需专门 deny。
- 不为 moldex-maas-new 命名空间写 egress 规则：策略只选中本命名空间 Pod；跨 ns 入站的回包同理由 conntrack 处理。

DNS 写法两种现场形态（实施任务 2.1 先核对再二选一，禁止未核对直接 apply）：

1. 常规 CoreDNS/kube-dns：策略 `to: namespaceSelector(kubernetes.io/metadata.name=kube-system) + podSelector(k8s-app=kube-dns)`，ports UDP/TCP 53，即文件尾注释模板的正式化版本，但 podSelector 从 `{}` 收窄为六个需要解析的工作负载（egress-tunnel、PG、Redis 不需要）。
2. NodeLocal DNSCache：Pod 的 `/etc/resolv.conf` 指向节点本地链路地址（常见 `169.254.20.10`，以现场为准）。该地址不是 Pod，`namespaceSelector/podSelector` 选不中；改为 `to: ipBlock: { cidr: <实际 IP>/32 }`（或核对后的 `169.254.0.0/16`，但优先 /32 最小放行）放行 UDP/TCP 53。NodeLocal 再向上游 kube-dns 的查询走节点网络，不经 Pod 策略。
3. 若现场 CNI（如某些 Cilium 版本）对 DNS 有专门 FQDN 策略能力，本 change 不采用，保持与现有 network-policies.yaml 同构的原生 NetworkPolicy，避免引入 CNI 专有语法。

与 ingress 策略的叠加语义：NetworkPolicy 按 Pod 独立判定，ingress 与 egress 的 policyTypes 互不影响；一个 Pod 可同时被多条 ingress 与多条 egress 策略选中，规则取并集。现有 9 条 ingress 策略一行不改（仅文件尾注释更新），新增 egress 段与 tunnel ingress 规则。

应用顺序（防止文件尾警告的掐断事故）：

1. 先只 apply 全部新增 allow 类 egress 策略与 tunnel ingress 策略（此时还没有 `default-deny-egress`，CNI 行为不变，等于预植规则）。
2. 部署 egress-tunnel 并完成隧道与代理冒烟（D1/E1 的不烧额度探测）。
3. 切换 adapter 到 egress-proxy 并验证通道一真实请求。
4. 最后 apply `default-deny-egress`；apply 后立即按 tasks 第 2.3 组做全量冒烟与负向测试。
5. 任何一步出现大面积 503/连接超时，按 D8 回滚，不继续推进。

严格说，allow 策略本身带 `policyTypes: [Egress]` 且选中了对应 Pod，在 `default-deny-egress` 应用前，这些 Pod 一旦被任一 egress 策略选中就进入白名单模式。因此步骤 1 不能只 apply 单条 DNS 规则：必须一次性 apply 整套 allow 规则（DNS 加每个源的全部依赖），否则被选中的 Pod 会立刻断网。实施时把 egress 规则组织在同一个文件并以 `kubectl apply -f network-policies.yaml` 一次性提交（apiserver 逐对象写入的秒级窗口内可能有瞬时影响，选择维护窗口执行），或按「先未被任何 egress 策略选中的工作负载（如 egress-tunnel 自身）验证，再整套提交」。tasks 2.2/2.3 把该顺序写成可执行检查单。

### D7. 工作负载切换与环境变量

assistant-adapter：

- `assistant-adapter-config` ConfigMap 增加非密值 `HTTPS_PROXY: "http://egress-proxy.<NAMESPACE>.svc.cluster.local:3128"`（同时保留 `NODE_USE_ENV_PROXY=1`、`NO_PROXY`）。Node fetch 识别 `HTTPS_PROXY`；`NO_PROXY` 含 `.svc,.cluster.local`，因此 adapter 访问 PG/Redis（它们不是 HTTP 代理流量，本就不走 proxy）与集群内地址不会被代理。
- Deployment 中 `HTTPS_PROXY` 的 env 来源从 `secretKeyRef: assistant-adapter-secret/HTTPS_PROXY` 改为 `configMapKeyRef: assistant-adapter-config/HTTPS_PROXY`。Secret 模板中的 `HTTPS_PROXY` 占位键与集群中的现有值保留（回滚用），注释更新为「回滚保留：切回 secretKeyRef 即恢复直连认证代理；稳定观察窗口结束后的清理另立任务，不在本 change 删除集群 Secret 键」。
- 切换后 `kubectl rollout restart deploy/assistant-adapter`（env 来源变更会随 apply 触发滚动；Secret 本身变更不触发的旧注意事项不变）。

seat-agent / agy-shell（预案与真机验证）：

- `seat-agent.yaml` 的 seat-agent 容器 env 增加 `HTTP_PROXY`、`HTTPS_PROXY`（同 egress-proxy URL）与 `NO_PROXY`（至少 `localhost,127.0.0.1,::1,.svc,.cluster.local`；agy-shell 回环端口必须在 NO_PROXY 内，否则 seat-agent→127.0.0.1 的内部调用可能被送进代理）。
- 关键未知：seat-agent 用显式 env 组装拉起 agy-shell 与 agy 子进程（`services/seat-agent/src/instance.ts`、`src/shell-process.ts`），若环境变量是白名单透传而非全量继承，新增的 `HTTP(S)_PROXY` 可能到不了 agy。apply 阶段先做静态核对：确认子进程 env 包含这三个键；若被剥离，在本 change 内做最小透传修复（把三个键加入允许列表）并补单元/进程测试。该文件与在途 `harden-agy-runtime`（其 1.x/2.x 大量改 seat-agent 与 agy-shell）相交，合并必须串行 rebase，tasks 3.3 已列协调项；若 harden-agy-runtime 先合并，本 change 基于新 main 重跑其测试。
- agy 是 Go 二进制，Virgo §5.5 记录 2026-12-19 静态检查在二进制内发现 `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY` 字符串；Go 标准库 `http.ProxyFromEnvironment` 与 gRPC 的 proxy 支持都认这些变量，但「字符串存在」不等于「实际请求走代理」，HTTP/3(QUIC) 或自建 dialer 可能例外。E1（tasks 第 4 组）用 Squid 日志与 Pod 内连接观察做真机判定。
- 在 E1 确认前，seat-agent 模板的代理 env 与 egress 规则可以随 add-seat-dispatch 4.3 同窗口 apply，但不得在未验证 agy 流量路径时宣称「agy 出口已隔离验证」；若验证发现 agy 无视代理，默认 egress deny 下其外网请求会被拒（安全失败方向），此时不得为打通而擅自放宽 egress 到任意 IP，应记录为阻断项并回到评审（候选方案：强制 agy 走代理的配置/包装器，或单独评审域名级白名单）。

### D8. 回滚方案

分级回滚，每级都有明确判定与命令形态（apply 阶段在现场执行，立项不操作）：

1. 代理切换回滚（业务层，最快）：`kubectl -n <NS> rollout undo deployment/assistant-adapter` 恢复引用 Secret `HTTPS_PROXY` 的旧 Pod 模板；旧 Secret 键未删，且观察期保留了 `allow-adapter-egress-direct-proxy-rollback` 放行 `43.163.112.48/32:1087`，回滚后通道一恢复直连旧路径。预期：rollout 成功后 `/health/ready` 200，真实请求恢复；验证后记录。
2. 隧道层回滚：`kubectl -n <NS> scale deploy/egress-tunnel --replicas=0` 或删除该 Deployment/Service；adapter 若仍指向 egress-proxy 会立即连接失败，因此隧道回滚必须与第 1 级（或把 ConfigMap 值改回直连并 restart）成对执行。
3. egress 策略回滚：`kubectl -n <NS> delete networkpolicy default-deny-egress` 先恢复全出站（删 default-deny 后，其余带 Egress policyTypes 的 allow 策略仍使被选中 Pod 处于白名单模式；要完全恢复到「只有 ingress 隔离」的现状，需删除本 change 新增的全部 egress 策略对象与 `allow-authorized-to-egress-proxy`，对象清单以 tasks 2.2 列表为准）。由于 `kubectl apply` 不用 `--prune`，重新 apply 旧版 network-policies.yaml 不会删除新对象，回滚必须显式 `delete`。
4. 服务器侧回滚：删除 authorized_keys 受限行（立即吊销隧道）；若新增了 Squid 1088 段，删除 `/etc/squid/conf.d/jupiter-egress-tunnel.conf` 后 `sudo systemctl reload squid`；`jupiter-egress` Squid 账号与 1087 现状在本 change 中不动，因此无需删账号。
5. 密钥回滚：见 D3 轮换的双密钥重叠与 Secret 备份。

回滚演练本身是 tasks 3.5 的 BLOCKED 真机项（需用户批准窗口）：至少演练第 1 级与第 3 级中 `default-deny-egress` 的删除，确认命令与预期写进 README runbook。

### D9. 可观测性与 add-observability-stack 的边界

本 change 只提供「端点、日志、健康」三类最小可观测面，不部署 Prometheus 栈、不登记指标名到 METRIC_CATALOG（若实施中发现必须新增指标名，先按仓库契约纪律在 `shared/contracts` 登记，但看板/采集仍归观测 change）：

- 隧道容器日志（`kubectl -n <NS> logs deploy/egress-tunnel`）：ssh 默认 INFO 级 stderr 经容器运行时采集，含 `Authenticated to ...`、`Connection ... closed`、`Timeout, server ... not responding`、`Forwarded connection refused` 等事件；入口包装脚本补 `egress-tunnel ssh exited code=<n> at=<utc>` 标记行与启动行 `egress-tunnel starting upstream=43.163.112.48:22 permitopen=127.0.0.1:1088`（启动行只记主机/端口，不记私钥与任何密码）。
- 健康面：tcpSocket 探针 + Pod Ready 条件 + Deployment `availableReplicas`；断连时 RESTARTS 增加、readiness 失败时 EndpointSlice 为空。后续 add-observability-stack 可直接消费 kube-state-metrics 的 `kube_pod_container_status_restarts_total` 与 kubelet 探针指标，本 change 不预建 ServiceMonitor。
- 请求量与目标审计：adapter 侧沿用既有结构化访问日志（每请求 correlationId、status、耗时）与台账；出海侧用 Squid `/var/log/moldex-proxy/http-access.log`（原生格式：耗时、来源、状态、字节、目标、账号）。模式一切到环回免认证端口后，该日志中隧道流量的来源是 `127.0.0.1`、用户名为 `-`，不再出现 `jupiter-egress`；区分手段是目标域名（仅 GE 域名）、时间窗，以及可选的独立日志文件：在 Squid 配置段加 `acl jupiter_tunnel_port localport 1088` 与 `access_log /var/log/moldex-proxy/egress-tunnel-access.log jupiter_tunnel_port`，并用带常量标签 `jupiter-egress-tunnel` 的自定义 logformat（实施时按 Squid 6 语法核对；不验证成功则不启用，保持主日志即可）。若评审选择 D1.1 模式二（端到端 Basic），主日志继续按 `jupiter-egress` 账号归因，不启用专用格式。
- 不做：Prometheus 规则（隧道断连告警）、Grafana 看板、Loki/ELK 接入、代理请求量指标。这些归 `add-observability-stack`；本 change 在 README 留指针说明日志位置与未来指标消费方式。

## E1 未知项与真机验证设计（BLOCKED-ON-现场）

以下未知项无法在本机离线消除（本机无集群 kubectl，且禁止立项阶段连现场）。验证与 `add-seat-dispatch` tasks 4.2–5.5 同一现场窗口执行，烧 GE 额度的步骤必须经用户当场确认。

- U1 Squid 环回认证形态：1087 是否已允许 localhost 免认证，决定复用 1087 还是新增 1088（D1）。判定：本机 `curl -x http://127.0.0.1:<port>` 返回非 407 且能 CONNECT 200。
- U2 CNI 与 DNS 架构：CNI 是否执行 Egress NetworkPolicy（现有只实证 Ingress）；是否部署 NodeLocal DNSCache（`kubectl get ds -A | grep -i dns`、Pod 内 `cat /etc/resolv.conf`）。判定：tasks 2.1/2.3 的正负向连接测试。
- U3 agy 代理是否生效（任务强制项）：在 seat-agent Pod 内带 `HTTPS_PROXY=http://egress-proxy...:3128` 启动身份并跑一次真实回合（搭 5.1）。正向证据：Squid 日志出现该时间窗内到 `*.googleapis.com:443` 的 CONNECT 200（环回端口日志或主日志）；反向证据：Squid 无记录且 agy 报直连超时/被 egress 拒绝。同时验证 `HTTP_PROXY`（http 源）与 `NO_PROXY` 对 127.0.0.1 回环的排除。
- U4 DNS 泄漏与 QUIC：在 seat-agent/agy-shell 容器内查看解析器配置与连接表（镜像可能无 `ss/netstat`，可用 `/proc/net/tcp`、CNI 的 flow 日志或临时 debug Pod 同 node 观测；具体手段实施时选可用者）。判定：agy 运行期间除到 kube-dns/NodeLocal 的 53 与到 egress-proxy:3128 的 TCP 外，无到外部 53 或 UDP/443 的成功连接；若 agy 尝试 QUIC/UDP 443，默认 egress deny 应拒绝并观察其是否回退 TCP（功能正常即接受），不得开放 UDP 443 白名单。
- U5 断线检测与快速失败时延：记录三档数据：(a) `kubectl scale deploy/egress-tunnel --replicas=0` 后新请求失败时延（无端点，预期立即 connection refused/502）；(b) 恢复 replicas 后 Ready 到可用的恢复时间；(c) 可选且需用户单独批准的「半开连接」模拟（如在服务器临时移除受限公钥或用网络阻断制造 SSH 僵死），测量 ServerAlive 约 90 秒检测与容器重启时间，以及在途请求在 adapter `GE_UPSTREAM_TIMEOUT_MS`（300s 外边界）内的实际失败时间。若产品上要求更短的连接超时（例如 10 秒连接阶段），不在本 change 临时改代码，记录为后续 adapter 配置/代码任务（undici connect timeout）。
- U6 受限公钥实际拒绝矩阵：验证 D2 三条拒绝路径与 `permitopen` 端口正确。
- U7 出口归属：隧道后 Google 侧看到的出口 IP 是出海服务器自身公网 IP（即 `43.163.112.48` 或其 NAT 出口，以 Squid/Google 侧观测为准），验证公司线路固定 IP 承诺（Virgo §5.5 待 E1 项）在本方案下成立；Squid 历史日志中集群直连来源曾为 182.106.149.4/.5（那是集群 NAT 到服务器 1087 的源地址，不是 Google 看到的出口），不要混淆两个地址。
- U8 etcd 静态加密与 Secret 保护现状（D3），只核对记录，不阻塞。

验证产出：apply 阶段在本 change 目录新增 `verification-report.md`（参照 `harden-agy-runtime`/归档 change 的做法），逐项记录命令、预期、实际、结论与未实测项；`deploy/k8s/README.md` 的「验证状态」与「已知限制 #2」按结果更新，未测项保持「未经端到端实测」标注，不得提前勾选 tasks 第 4 组。

## 与现有清单/仓库的合并方式

- `deploy/k8s/network-policies.yaml`：保留文件头与 9 条现有策略不动；更新文件头「全部策略只做 ingress」的描述为「ingress 加 egress 成套」；把文件尾第 274–309 行注释态 DNS 模板替换为正式 egress 段的说明注释（指向本 design 与新策略对象名），正式 YAML 追加在文件中（仍用 `---` 分隔与 `<NAMESPACE>` 占位）。
- 新增 `deploy/k8s/egress-tunnel.yaml`：与其他 workload 文件同构（Secret 占位 + ConfigMap known_hosts 占位/说明 + Deployment + Service）；egress-tunnel 的 NetworkPolicy 规则仍统一放 `network-policies.yaml`（该文件头自述为全部网络策略的唯一位置），在 egress-tunnel.yaml 注释中指向它。
- `deploy/k8s/assistant-adapter.yaml`：按 D7 改 ConfigMap 与 env 来源；Secret 段旧 `HTTPS_PROXY` 键保留并改注释；渲染流程（现场曾用临时 `render.mjs` 生成含实值的 adapter.yaml）不纳入仓库，本 change 只改模板与 README 占位符清单。
- `deploy/k8s/seat-agent.yaml`：加代理 env 与注释；该文件同时是 `add-seat-dispatch` 4.3 与 `harden-agy-runtime` 2.x 的相交文件，apply 顺序建议：本 change 的 egress 策略与 adapter 切换先独立落地（通道一不依赖 seat-agent），seat-agent 相关改动随 add-seat-dispatch 现场窗口与 harden-agy-runtime 合并顺序 rebase。
- `deploy/k8s/README.md`：更新「部署顺序」（在第 4 步前后加入 egress-tunnel 部署与 egress 策略应用顺序）、「占位符替换清单」（新增 SSH 私钥、known_hosts/主机指纹、Squid 环回端口核对值）、「安全基线」网络段、「已知限制 #2」状态、「验证状态」新增 egress/E1 小节、「边界与遗留」中「网络策略只做 ingress」一条改为已收口并保留每身份出口为后续项。
- `openspec/`：本 change 目录四工件是立项阶段唯一允许修改的内容；apply 后归档由 `openspec archive harden-egress-network` 把 6 条 ADDED Requirements 并入 `openspec/specs/k8s-deployment/spec.md`，不在立项阶段手改主 spec。
