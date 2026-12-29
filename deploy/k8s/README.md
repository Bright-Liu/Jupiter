# Jupiter k8s 部署模板（九江试点）

本目录是五个组件在九江内网 k8s 的部署模板。目标环境：单台内网 k8s、节点
linux/amd64。镜像在 arm64 构建机上交叉构建，全部走占位符，本仓库不保存任何
真实凭证、令牌或内网地址。

| 文件 | 内容 |
| :--- | :--- |
| `00-namespace.yaml` | 命名空间 |
| `seat-router.yaml` | 控制面 API：ConfigMap + Secret + Deployment(2 副本) + Service + migrate Job |
| `seat-ledger.yaml` | 台账服务：ConfigMap + Secret + Deployment(1 副本) + Service |
| `seat-agent.yaml` | 坐席执行面：Secret + Deployment(1 副本起步，initContainer 灌 agy-shell 运行树) |
| `web-console.yaml` | 管理控制台：nginx ConfigMap + Deployment(2 副本) + Service |
| `assistant-adapter.yaml` | 通道一适配器：ConfigMap + Secret + OAuth 凭据 Secret `assistant-adapter-ge-oauth` + ServiceAccount/Role（轮换回写） + Deployment(2 副本) + Service（2026-12-27 已在九江集群试点部署，记录与限制见「验证状态」节；凭据自动续期见「GE OAuth 凭据自动续期」节） |
| `postgres-redis-incluster.yaml` | ⚠️ 仅试点：in-cluster PG/Redis（StatefulSet + PVC） |
| `network-policies.yaml` | 网络策略：default-deny ingress + 按调用关系放行（见「安全基线」节） |

主路径是现场提供 PG 16 与 Redis 7；`postgres-redis-incluster.yaml` 只在现场
没有现成实例时用于试点（单副本、无备份，见该文件头横幅）。

## 前置条件

1. 构建机：装 Docker + buildx（本仓库在 arm64 macOS 上验证过 buildx v0.39.0）。
2. 集群：kubectl 可连九江集群，`kubectl auth can-i create deploy -n <NAMESPACE>`
   返回 yes。
3. 镜像仓库：九江可拉取的 registry 地址与项目/命名空间名。
4. 身份授权态备份源（seat-agent）：
   - 共享 MinIO 现存实例可达（九江 infra 命名空间，端点见「授权态存储」章节）；
   - jupiter 专用 bucket 已创建、独立 AccessKey 已申请（minio-console 操作，见
     「授权态存储」章节）；
   - 池节点无任何主机目录前置：授权态工作集是 Pod 内 emptyDir，agy CLI 已内置
     在 seat-agent 镜像 `/opt/agy`。升级 agy = 改 Dockerfile 的 `AGY_*` ARG 重建
     镜像滚动。
5. 数据库：PG 与 Redis 地址、账号、两个 schema 已规划（见「数据库约定」）。

## 部署顺序

### 第 0 步：构建并发布镜像

```bash
cd <仓库根>
export JUPITER_REGISTRY=<REGISTRY> JUPITER_PROJECT=<PROJECT>
deploy/scripts/buildx-push.sh seat-router
deploy/scripts/buildx-push.sh seat-ledger
deploy/scripts/buildx-push.sh seat-agent
deploy/scripts/buildx-push.sh agy-shell
deploy/scripts/buildx-push.sh web-console
deploy/scripts/buildx-push.sh assistant-adapter
```

六个 tag 都取 HEAD 短 sha（`<REGISTRY>/<PROJECT>/<service>:<GIT_SHA>`）。
期望末行输出 `OK <tag>`；缺环境变量、未知服务名都非零退出。
模板里的 `<GIT_SHA>` 填这次输出的短 sha（用 `git rev-parse --short HEAD` 对齐）。

egress-tunnel 镜像不走上述脚本（buildx-push.sh 只认五个 node 服务，见
harden-egress-network design D5），独立构建推送：

```bash
docker buildx build --platform linux/amd64 --push \
  -t $JUPITER_REGISTRY/$JUPITER_PROJECT/egress-tunnel:<GIT_SHA> deploy/egress-tunnel
```

构建前把 `deploy/egress-tunnel/Dockerfile` 的 `<ALPINE_320_DIGEST>` 换成核对过的
alpine:3.20 digest（`docker buildx imagetools inspect alpine:3.20`）。构建后核验：
`docker run --rm <image> ssh -V` 输出 OpenSSH 客户端版本，容器以 uid 1000 运行；
推送后按惯例查 Harbor tags/list 确认 tag 存在。

### 第 1 步：namespace + 配置

1. 替换所有模板里的 `<NAMESPACE>`（见下方替换清单）。
2. `kubectl apply -f 00-namespace.yaml`。
3. 替换各 Secret 占位值后 `kubectl apply -f seat-router.yaml seat-ledger.yaml
   seat-agent.yaml web-console.yaml`（或先只 apply 到 Secret/ConfigMap 层，
   Deployment 后置——见下一步）。
4. Redis 密码一致性：in-cluster 试点时，`postgres-redis-incluster.yaml` 里
   `redis-incluster-secret` 的 `REDIS_PASSWORD` 与 seat-router Secret
   `REDIS_URL` 的密码段（`redis://:<REDIS_PASSWORD>@...`）必须是同一个值；
   Redis 用该密码开 requirepass，对不上则 seat-router 连不上 Redis
   （/health/ready 一直 503）。
5. 服务间令牌一致性：seat-router Secret 的 `SEAT_AGENT_SERVICE_TOKEN` 与
   seat-agent Secret 的 `agent-service-token` 必须同值；不一致时通道二派发
   被 seat-agent 401 拒绝（对外表现为 502 model_dispatch_upstream_error）。
6. 台账写令牌一致性（complete-ledger-pipeline）：seat-ledger Secret 的
   `LEDGER_WRITER_TOKENS`（逗号分隔列表）必须包含 assistant-adapter Secret
   `LEDGER_WRITER_TOKEN` 与 seat-agent Secret `LEDGER_WRITER_TOKEN` 的值
   （`openssl rand -hex 24` 生成一项，三处填同一个值）。不匹配时生产端上报
   被 401 拒绝（writer 侧 send_failures 计数增长、模型链路不受影响）。
7. `kubectl apply -f network-policies.yaml`（放行关系与 New API/adapter 的
   待补规则见文件头注释；seat-router → seat-agent:8790 的放行规则已在模板内）。
   ⚠️ harden-egress-network 起文件含 egress 段（default-deny-egress + 10 条
   allow）：任一带 egress 规则的策略选中某 Pod，该 Pod 出站立即转白名单制——
   **必须整套一次性 apply，禁止只挑 DNS 单条**；且 default-deny-egress 要等
   egress-tunnel 部署冒烟、adapter 切换验证就位后最后 apply。已运行集群的
   两段式应用顺序见「egress 加固 runbook」节；首次全新部署可整套 apply
   （allow 集覆盖全部既有依赖——2026-12-29 评审补齐 seat-agent → infra MinIO:9000
   与两个生产端 → seat-ledger:3100 两条后成立；此前 README 的「已覆盖」断言
   与事实不符），但同样先过 tasks 2.1 的 CNI/DNS 核对；MinIO 的 Pod 标签
   按现网实例核对后落 network-policies.yaml（见该文件 seat-agent egress 注释）。

`--validate=false` 说明：本目录模板未经 schema 校验器（APIServer dry-run）
验证过的字段以源码事实核对过；现场 apply 前建议先
`kubectl apply --dry-run=server -f <file>` 逐文件预检。

### 第 2 步：数据库可达性确认

在集群内确认 PG/Redis 可达再迁移（Job 失败多半是这层问题）：

```bash
kubectl run pg-check -n <NAMESPACE> --rm -it --restart=Never \
  --labels=app.kubernetes.io/name=seat-router \
  --image=postgres:16-alpine -- \
  psql "postgres://<DB_USER>:<DB_PASSWORD>@<PG_HOST>:<PG_PORT>/<DB_NAME>" -c 'select 1'
```

期望输出一行包含 `1`；超时或拒绝即现场网络/账号问题，先解决再继续。
`--labels` 不能省：network-policies.yaml 对 PG 做了 default-deny ingress，
只放行带 seat-router 等标签的来源 Pod，无标签临时 Pod 会被拦（表现正好是
连接超时，别误判成网络故障）。

### 第 3 步：迁移（seat-router）

1. `kubectl apply -f seat-router.yaml`（先建 Secret/ConfigMap/Job；
   migrate Job 的 template 不可变更，重跑前先
   `kubectl delete job seat-router-migrate -n <NAMESPACE> --ignore-not-found`）。
2. `kubectl -n <NAMESPACE> wait --for=condition=complete job/seat-router-migrate
   --timeout=300s`，期望 `condition met`；失败用
   `kubectl -n <NAMESPACE> logs job/seat-router-migrate` 看原因。
3. 迁移 Job 成功后再 apply Deployment（如上一步只 apply 了配置层，此时再
   apply 一次完整文件）。注意：`/health/ready` 只做 PG `SELECT 1` 与 Redis
   `PING`，不含迁移状态检查（shared/admission/src/health/routes.ts），探针
   挡不住「库通了但表还没建」的实例——所以顺序必须是「迁移 Job 成功 → 再
   apply Deployment」，不能反过来。
4. PAYG 迁移（add-payg-fallback-guard）：迁移集含
   `20261228000004_payg_fallback.js`（`callers` 表加 fallback 三列，新建
   `payg_settings`/`payg_fallback_policies` 两表，默认 enabled=false）。
   顺序同上：先 migrate Job 成功、再 rollout Deployment——PAYG 表先于新镜像
   就位，旧镜像不读新列不受影响；反过来会出现新镜像查不到 `payg_settings`
   的窗口（兜底配置读取失败按 fail closed 处理，但不应让它发生）。

seat-ledger 不需要 Job：`startLedgerServer` 启动时自动跑迁移。代价是
Deployment 必须维持 1 副本（多副本并发迁移未验证，模板注释已标注）。

### 第 4 步：确认 Deployment 就绪

```bash
kubectl -n <NAMESPACE> get deploy,pod,svc
kubectl -n <NAMESPACE> rollout status deploy/seat-router deploy/seat-ledger \
  deploy/seat-agent deploy/web-console
```

期望四个 rollout status 全部 `successfully rolled out`。

### 第 5 步：冒烟

```bash
# router 控制面
kubectl -n <NAMESPACE> port-forward svc/seat-router 3000:3000 &
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/health/ready
# 期望 200

# ledger 台账
kubectl -n <NAMESPACE> port-forward svc/seat-ledger 3100:3100 &
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3100/health/ready
# 期望 200

# ledger ingest 写入面（complete-ledger-pipeline）：writer 令牌批量上报一合法事件。
# 期望 200 且 accepted 计数增长；401/403 = 令牌缺失或不匹配（LEDGER_WRITER_TOKENS）；
# 批条数超 LEDGER_INGEST_MAX_BATCH 得 400 invalid_parameter（路由层），
# 请求体超 LEDGER_BODY_LIMIT_BYTES 得框架 413（两者语义区分见下方台账生产端节）。
curl -s http://127.0.0.1:3100/ledger/v1/attempts/events \
  -H "Authorization: Bearer <LEDGER_WRITER_TOKENS 中任一令牌>" \
  -H 'content-type: application/json' \
  -d '{"events":[{"event_kind":"attempt_start","channel":"channel1","correlation_id":"req_ledgersmoke01","caller_id":"smoke-caller","model":"ge-streamassist","identity_id":"smoke-identity","scope":"smoke","pod":"smoke-pod","slot":null,"internal_session_id":"smoke-sess-1","switched_identity":false,"attempt_no":1,"received_at":"2026-12-28T08:00:00Z"}]}'
# 期望 {"accepted":1,"rejected":[]}

# ledger 查询面（identities 分页与 429/403 计数列；tasks 3.3/3.1）
curl -s 'http://127.0.0.1:3100/aggregate/identities?from=2026-12-27T00:00:00Z&until=2026-12-29T00:00:00Z' \
  -H "Authorization: Bearer <ADMIN_TOKENS 中任一令牌>"
# 期望 {"items":[...],"total":N,"page":1,"page_size":...}；models 端点响应含
# status_429_count / status_403_count 列（桶口径，complete-ledger-pipeline tasks 3.1）

# console 页面（SPA 回落 + 反代）
kubectl -n <NAMESPACE> port-forward svc/web-console 8080:8080 &
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/admin/v1/callers \
  -H "Authorization: Bearer <ADMIN_TOKENS 中任一令牌>"
# 页面期望 200；反代无令牌期望 401，有令牌期望 200

# seat-agent 探针面（/healthz 无认证；healthy:0 是刚启动无身份，属正常）
kubectl -n <NAMESPACE> port-forward svc/seat-agent 8790:8790 &
curl -s http://127.0.0.1:8790/healthz
# 期望 200 JSON

# agy-shell（127.0.0.1 监听，无独立 Service；进 agent 容器探测运行树）
kubectl -n <NAMESPACE> exec deploy/seat-agent -c seat-agent -- \
  node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>r.text()).then(t=>console.log(r.status,t))"
# 期望 200 与 JSON（这同时验证 emptyDir 运行树灌入成功）
```

### 第 6 步：通道二真实回合冒烟（add-seat-dispatch）

前置：第 0–5 步全绿、身份池已按「seat-agent 上线前置与身份准备」节注册 ≥1 身份、
seat-router 配置了 SEAT_AGENT_URL 与 SEAT_AGENT_SERVICE_TOKEN（缺任一时
`/v1/chat/completions` 维持 501 占位，属装配态而非故障）。

```bash
# 非流式一回合：集群内直调（caller key 与准入数据须已建，见 seat-router README 管理面）
kubectl -n <NAMESPACE> port-forward svc/seat-router 3000:3000 &
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer <CALLER_APIKEY>" \
  -H 'Content-Type: application/json' \
  -d '{"model":"agy-gemini-4-carbon","messages":[{"role":"user","content":"冒烟：回答OK"}]}'
# 期望 200 与真实模型内容；501=派发栈未装配；503 model_dispatch_unavailable=身份池无可用身份
# （响应头 retry-after 给出建议等待秒数）；502=上游失败，查 seat-router 与 seat-agent 日志的
# correlation_id 串联排障。

# 流式一回合：同请求体加 "stream": true，期望 text/event-stream 分片顺序透传。
# 中断抽验（可选）：流式途中 Ctrl-C，期望 seat-agent 侧回合终止、并发计数回落。

# New API 渠道验证（烧额度前先经用户确认）：渠道「璇坐席」页点「测试」，
# 期望测试通过（不再是 501）；New API 侧 request_id 与 seat-router 日志 correlation_id
# 逐字一致（X-Request-Id 透传链）。
```

## web-console 管理面域名暴露（2026-12-29 九江实装）

- 入口与 grafana 同族：platform-ops Gateway（envoy-gateway-system 命名空间，VIP
  192.169.33.100），域名 `jupiter-console.moldex.internal`，TLS 用 `*.moldex.internal`
  泛域名证书终止在 Gateway。不采用 NodePort。
- 前置一次性操作（共享平台对象，不走本目录模板）：Gateway allowedRoutes 命名空间
  白名单补 jupiter——

```bash
kubectl patch gateway platform-ops -n envoy-gateway-system --type=json \
  -p='[{"op":"add","path":"/spec/listeners/0/allowedRoutes/namespaces/selector/matchExpressions/0/values/-","value":"jupiter"}]'
# 期望：patched；再查 values 列表尾部含 jupiter
```

- 清单落点：HTTPRoute 在 web-console.yaml 末段；envoy → web-console:8080 的 ingress
  放行在 network-policies.yaml（allow-platform-ops-gateway-to-web-console，缺它
  HTTPRoute 后端 503）。
- 用户侧访问（复用 grafana 同一条隧道）：管理面 DNS 非泛解析，需在用户侧 hosts 给
  `jupiter-console.moldex.internal` 加一条，指向与 `grafana.moldex.internal` 相同的
  地址；隧道沿用 grafana 现有转发（443 → 192.169.33.100:443，Gateway 按 SNI 路由，
  无需新增端口）。
- 验证（跳板节点或任一可达 VIP 的机器）：

```bash
curl -sk --resolve jupiter-console.moldex.internal:443:192.169.33.100 \
  -o /dev/null -w '%{http_code}\n' https://jupiter-console.moldex.internal/
# 期望 200
```

## PodDisruptionBudget 与维护窗口（harden-delivery-baseline）

PodDisruptionBudget（PDB，自愿中断预算）限制自愿驱逐一次最多拿掉多少副本。
自愿驱逐指 `kubectl drain`、节点滚动升级这类主动操作；节点宕机、OOM 属非自愿
故障，PDB 不约束它们。

### 双副本 workload：minAvailable: 1

- seat-router、assistant-adapter、web-console 三个 Deployment 各配一个
  `minAvailable: 1` 的 PDB，定义在各自 yaml 文件末尾。
- 效果：维护期任意时刻最多被自愿驱逐 1 个副本，至少 1 个副本保持服务。
- PDB 的 selector 逐字复用各自 Deployment `spec.selector.matchLabels` 的
  单键 `app.kubernetes.io/name: <svc>`。

### 单副本组件不配 PDB 的原因

seat-ledger、seat-agent、in-cluster PG 与 Redis（StatefulSet）都不配 PDB：

- 单副本配 `minAvailable: 1`：任何自愿驱逐都不满足预算，驱逐请求被永久拒绝，
  节点 drain 卡死。
- 单副本配 `maxUnavailable: 0`：全部驱逐同样被拒，与上一条等价。
- 这四个组件不是无状态多副本服务，PDB 给不出真实的零中断保证；这里选择
  如实暴露中断窗口，不配假保护。

### seat-ledger 的中断取舍

- Deployment 策略是 Recreate（原因见 seat-ledger.yaml 文件头注释）：旧 Pod
  全部退出后新 Pod 才启动，避免滚动期双实例并发跑迁移。
- 驱逐或重建后的新 Pod 启动时自动重跑迁移；迁移幂等，已应用的版本直接跳过。
- drain 前的操作顺序：先确认无在途台账写入，再执行 drain。
- 「确认无在途写入」目前没有专用命令口径：本 README 既有观测手段只有第 5 步
  的 port-forward + curl（证明服务可用，不证明无写入）。现场先停掉产生台账
  流量的入口（New API 侧渠道管理）再 drain；停写步骤由现场流程执行，本小节
  不新增命令。

### seat-ledger 的 startupProbe 口径

- seat-ledger 容器配了 startupProbe：GET /health/live，
  periodSeconds 10 × failureThreshold 30 = 300 秒启动预算。
- 该预算覆盖 seat-ledger「先跑迁移后监听」（src/server.ts）的启动窗口；
  startupProbe 成功前 kubelet 不执行 liveness/readiness。
- 迁移超过 300 秒未完成则容器被重启重来；现场迁移更慢时，在
  deploy/k8s/seat-ledger.yaml 的 startupProbe 段调大 failureThreshold。

### 已知限制

- 三个 PDB 都未配 Pod 反亲和或拓扑分布约束，两个副本可能调度到同一节点。
- drain 该节点时，PDB 会拦下第二个副本的驱逐，直到第一个副本在其他节点
  重建完成；结果是 drain 变慢，而不是破坏 minAvailable: 1。
- 反亲和与拓扑分布约束留待后续加固，本小节先如实登记。

### 占位符

本小节无新增占位符：PDB 与 startupProbe 只复用已有占位符 `<NAMESPACE>`，
不引入新值。

## Claude Code 接入拓扑（add-anthropic-messages-api）

`/v1/messages` 是 seat-router 的 Anthropic Messages 兼容面。Claude Code 有两种入口拓扑，取值按实测结论回写本节（design Open Questions：New API 可能透传 `/v1/messages`，也可能在渠道内做协议转换后走 `/v1/chat/completions`，以 New API 渠道请求日志与 seat-router 命中路径为准）：

- 直连 seat-router：`ANTHROPIC_BASE_URL=http://<seat-router Service DNS>:3000`。集群内 Service DNS 形如 `seat-router.<NAMESPACE>.svc.cluster.local`；跨命名空间按网络策略放行。`ANTHROPIC_AUTH_TOKEN`（Bearer）或 `ANTHROPIC_API_KEY`（x-api-key）使用 caller 的 `sk-seat-` key，两种凭据等价，并存时 Bearer 优先。
- 经 New API：`ANTHROPIC_BASE_URL` 指向 New API 的 Anthropic 入口；New API 侧建渠道指向 seat-router。若 New API 自身完成协议转换，seat-router 命中的是 `/v1/chat/completions`，本 change 的 `/v1/messages` 直接调用方仅为直连客户端与契约测试。

回滚方式：seat-router 回退上一镜像 tag 或移除 `/v1/messages` 路由装配即恢复「501 占位」历史行为；无数据库变更，新增错误码 `unsupported_content` 为 additive，不影响旧版本运行。冒烟消耗坐席额度，执行前须获用户明确确认。

## Pod 退场时间预算（seat-agent，harden-agy-runtime）

Pod 收到终止信号后的时间线与预算关系（对应 seat-agent.yaml 的
`terminationGracePeriodSeconds: 360` 与 preStop 注释）：

1. preStop `sleep 10`：与 endpoint 摘流并行，给负载均衡/seat-router 摘流量留窗口；
   期间 seat-agent 照常服务，但摘流后新回合不再进来。
2. 10s 后 kubelet 发 SIGTERM：seat-agent 进入排空编排（源码 `src/main.ts`）——置
   draining 拒新回合，等在途回合清空，上限 `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS`
   （缺省 300000ms，对齐单回合 `AGY_SHELL_ROUND_TIMEOUT_MS` 缺省值）。
3. 等待结束（无论是否超时）并行停止全部实例的 agy-shell/agy 子进程：每个实例
   SIGTERM 5s 宽限 + SIGKILL 确认 2s，并行执行预算约 7s。
4. 收尾：停 reaper、关 HTTP；排空按时完成 exit 0，超时未完成 exit 1（Pod 事件可
   区分「超时强停」），两种路径都保证子进程清理不泄漏（镜像 tini 作 PID 1 兜底
   回收孤儿）。

预算公式：`10（preStop）+ drain（AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS）+ 7（停止）<
terminationGracePeriodSeconds`。缺省 10 + 300 + 7 = 317s < 360s，余约 43s 给调度与
容器开销。运维调整 `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS` 时必须同步核对本公式：排空
时限调到 >340s 时 k8s 会在排空结束前 SIGKILL，未完成回合被硬断；需要更长排空就
同时调大 `terminationGracePeriodSeconds`。

`AGENT_SHUTDOWN_DRAIN_ENABLED=false` 为紧急回退：SIGTERM 后不排空不杀子进程，
直接关 HTTP 退出（旧行为），仅在排空编排本身出问题时使用。

## seat-agent 上线前置与身份准备（通道二派发，add-seat-dispatch）

### 池节点主机前置

无。授权态工作集是 Pod 内 emptyDir（initContainer 从共享 MinIO 拉取，sidecar
周期回写），agy CLI 已内置在 seat-agent 镜像 `/opt/agy/antigravity` 与收据
`/opt/agy/receipt.json`（构建期校验 tar 包 sha256、按解包后二进制写收据）；
模板 `AGY_AGENT_AGY_BIN`/`AGY_AGENT_RECEIPT_PATH` 已指向镜像内路径。主机既不需
`/data/identities` 也不需 `/opt/agy`。

### 授权态初灌（用户所有权步骤，Agent 不经手凭据明文）

初灌把每个池身份的 agy 授权态目录推入共享 MinIO 专用 bucket；之后 Pod 起动经
initContainer 拉取，不再依赖任何节点本地目录。具体操作见下节「授权态存储」。

1. 每个池身份准备 agy 授权态目录 `<local-dir>/<identityId>/`（identityId 与
   `POST /admin/v1/identities` 登记的 `identity_id` 一致）。
2. 凭据来源由用户提供（GE ADC 已在 seat-agent-secret 的 adc.json，身份级 agy
   授权态按 E8 结论核对键名后灌入）。
3. `POST /admin/v1/identities` 登记身份（channel=channel2、allowed_models 含
   `agy-gemini-4-carbon`、凭据卷引用 credential_ref 指向目录名），再
   `POST /v1/identities/:identityId/start`（seat-agent 面）或由管理面触发启动。
4. 验证：seat-agent `/healthz` 的 healthy 数 ≥1；`GET /admin/v1/identities` 看到该身份
   状态 ready。

### seat-router → seat-agent 连接字段（已在模板内，核对取值即可）

- seat-router.yaml ConfigMap `SEAT_AGENT_URL`：默认
  `http://seat-agent.<NAMESPACE>.svc.cluster.local:8790`，换命名空间时同步改。
- seat-router.yaml Secret `SEAT_AGENT_SERVICE_TOKEN`：与 seat-agent-secret 的
  `agent-service-token` 必须同值（不一致时派发调用被 401 拒绝，表现为 502）。
- 本地回合超时 `DISPATCH_ROUND_TIMEOUT_MS` 默认 90000。租约续期开启（默认）时无强制
  约束；关闭续期时启动校验强制其严格小于并发租约 TTL `DISPATCH_LEASE_TTL_MS`
  （默认 120000），违规服务拒绝启动。

### 调度可靠性环境变量（harden-dispatch-state-machine design D8）

全部带默认值，ConfigMap 未列出时按默认运行；下表供核对与调优。非法值或跨字段冲突
时启动失败，错误消息只含变量名不含变量值。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SCHEDULING_RECONCILE_ENABLED` | `true` | 周期对账循环总开关：关闭后死节点重置、限速到期迁回与 PG 恢复都不周期运行 |
| `SCHEDULING_RECONCILE_INTERVAL_MS` | `60000` | 对账周期，最小 10000 |
| `SCHEDULING_POD_HEARTBEAT_ENABLED` | `true` | 副本心跳开关：关闭后健康 Pod 集合回退为身份状态扫描（旧行为），且不写心跳键 |
| `SCHEDULING_POD_HEARTBEAT_INTERVAL_MS` | `15000` | 心跳写入周期，最小 1000 |
| `SCHEDULING_POD_HEARTBEAT_TTL_MS` | `45000` | 心跳键 TTL，必须不小于写入间隔（建议 3 倍） |
| `DISPATCH_LEASE_TTL_MS` | `120000` | 并发租约 TTL，最小 10000 |
| `DISPATCH_LEASE_RENEW_ENABLED` | `true` | 回合租约续期开关：关闭时启动强制 `DISPATCH_ROUND_TIMEOUT_MS < DISPATCH_LEASE_TTL_MS` |
| `DISPATCH_LEASE_RENEW_INTERVAL_MS` | `40000` | 续期周期，默认 floor(TTL/3)，必须满足 0 < 值 < TTL |
| `SCHEDULING_STICKY_RENEW_ENABLED` | `true` | 粘滞绑定命中续期开关：关闭后回到不续期旧行为 |
| `SCHEDULING_EVENT_RETENTION_ENABLED` | `false` | 调度事件保留期清理总开关，默认不删任何事件（留存天数待用户确认，开放问题 Q1） |
| `SCHEDULING_EVENT_RETENTION_DAYS` | `90` | 事件保留天数，1-3650 |
| `SCHEDULING_EVENT_PRUNE_INTERVAL_MS` | `86400000` | 事件清理周期，最小 3600000 |
| `SCHEDULING_EVENT_PRUNE_BATCH_SIZE` | `1000` | 单批 DELETE 上限，1-10000 |

关闭续期时的排障说明（启动失败 ConfigError 提到
`DISPATCH_ROUND_TIMEOUT_MS`/`DISPATCH_LEASE_TTL_MS`/`DISPATCH_LEASE_RENEW_ENABLED`
时）：该组合不安全——长回合的租约会在回合中途过期，并发计数失守。两条解法，改其一即可：

1. 保持 `DISPATCH_LEASE_RENEW_ENABLED=true`（推荐）：续期把租约 TTL 顺延到回合结束，
   回合超时可以大于租约 TTL。
2. 把 `DISPATCH_ROUND_TIMEOUT_MS` 调到严格小于 `DISPATCH_LEASE_TTL_MS`（默认 90000
   < 120000 即满足）。

## 授权态存储（共享 MinIO 备份恢复式，add-identity-state-store）

### 备份源接入参数

- 实例：九江集群现存共享 MinIO（infra 命名空间，helm 安装 4 副本分布式；
  开源 MinIO 已于 2026-04-25 归档且分发下架，本仓不自建实例，复用现存）。
- 端点：`<MINIO_ENDPOINT_URL>`，参考值 `http://minio.infra.svc.cluster.local:9000`
  （对齐 new-pms 等参考应用的 `MINIO_ENDPOINT` 接线；scheme 按 `MINIO_SECURE`
  现场核对）。
- bucket：`jupiter-identities`（jupiter 专用，minio-console 创建）。
- 凭据：jupiter 专用 AccessKey/SecretKey（minio-console 申请，不使用 root 凭据），
  填入 `minio-credentials` Secret；消费端经 rclone 环境变量配置（force-path-style）。
- 授权态布局：bucket 内 `<identityId>/` 前缀与本地 `AGENT_IDENTITY_ROOT/<identityId>/`
  一一对应；pull/push 均整目录 `rclone copy`（只新增/更新、不删除）。

### 初灌步骤（凭据明文不经手 Agent）

```bash
# 1) 端口转发共享 MinIO（infra 命名空间）到本地
kubectl port-forward -n infra svc/minio 9000:9000

# 2) 本地 rclone 配置（另开终端；MinIO 为 path-style S3）
export RCLONE_CONFIG_S3_TYPE=s3
export RCLONE_CONFIG_S3_ENDPOINT=http://127.0.0.1:9000
export RCLONE_CONFIG_S3_ACCESS_KEY_ID=<jupiter 专用 AccessKey>
export RCLONE_CONFIG_S3_SECRET_ACCESS_KEY=<jupiter 专用 SecretKey>
export RCLONE_CONFIG_S3_FORCE_PATH_STYLE=true

# 3) 推入授权态目录（每个身份一个前缀；推完 rclone lsf 核对）
rclone copy /path/to/identities/agy-seat-01 s3:jupiter-identities/agy-seat-01
rclone lsf s3:jupiter-identities/
```

### 运行语义与恢复

- Pod 起动：initContainer `pull` 等备份源就绪（有限重试，默认 15×4s）后整目录拉取；
  备份源不可达则 Pod 起动失败重试（fail-fast），空桶为无操作。
- 运行期：sidecar 每 `SYNC_INTERVAL_SECONDS`（默认 60s）回写一次；本地删除不传播
  到备份源。
- Pod 终止：sidecar preStop 补一次最终回写。
- 节点漂移/重建：新 Pod 仅依赖备份源拉取恢复，原节点无本地状态依赖。

### 边界（如实标注，不得冒充已解决）

1. 回写损失窗口 = 回写间隔 + 在途写入；崩溃落在窗口内，最近一轮变更丢失。
2. 令牌轮换风险：agy refresh_token 轮换撞上损失窗口，该身份授权态可能失效，
   需重新初灌（按 GE 令牌约 1 小时续期节奏，60s 窗口撞上概率低）。
3. 共享实例无网络层隔离：jupiter 无 egress 默认拒绝、infra 无 netpol，跨命名空间
   可达（与现网消费方同姿态）；靠独立 AccessKey 与专用桶隔离。
4. 集群内明文传输（scheme 为 http 时）；TLS 登记后续加固。
5. 单属主假设：同一身份同时只由一个 Pod 运行（每池节点一条 Deployment + Recreate，
   跨节点漂移仅发生在原 Pod 消失后；派发租约兜底运行期互斥）。

### 回滚（回到节点绑定模式）

身份卷换回 hostPath 模板（git 历史 `identity-state-store` 合并前版本）：
`/data/identities` hostPath + 手工灌目录，删除 initContainer 与 sidecar。存储实例
无需任何变更；回滚后备份源中数据保留，可随时再次切换。

### 版本记录

- state-sync 镜像：alpine 3.22 基线，rclone v1.69.3（alpine 包版本，构建日志可查）；
  升级 = 改 Dockerfile 基线 tag 重建推送。

## 台账生产端部署与回滚（complete-ledger-pipeline）

通道一（assistant-adapter）与通道二（seat-agent 内 agy-shell）把尝试事件经
`POST /ledger/v1/attempts/events` 上报 seat-ledger（writer Bearer 令牌鉴权）。
本节说明这套链路的部署插位、语义边界与回滚开关。

### 部署顺序插位

1. 先上 seat-ledger：Secret 的 `LEDGER_WRITER_TOKENS` 与 ConfigMap 的
   ingest/保留期配置就位，Deployment 启动时自动跑迁移（无 migrate Job），
   `/health/ready` 200 即可接生产端。
2. 再滚动两个 producer（`assistant-adapter`、`seat-agent`）：清单 env 已带
   `LEDGER_URL` / `LEDGER_ENABLED` / `LEDGER_WRITER_TOKEN`，滚动后按第 5 步
   冒烟块的 ingest curl 验证 `accepted` 计数增长。
3. 保留期清理（`LEDGER_RETENTION_DAYS`/`LEDGER_AGGREGATE_RETENTION_DAYS`）
   首轮启用建议先 `LEDGER_RETENTION_DRY_RUN: "true"` 跑一个观察窗口，从
   `/metrics`（admin 令牌可读）的 `jupiter_ledger_retention_deleted_total`——
   注意 dry-run 只进日志不进该指标——与日志逐表计数确认删除量可接受，
   再改 `false` 并 `rollout restart deploy/seat-ledger`。

### ingest 错误语义边界

- 批条数超过 `LEDGER_INGEST_MAX_BATCH`（缺省 200）：路由层判
  **400 `invalid_parameter`**（统一错误体 `{error:{message,code,request_id}}`）。
- 请求体超过 `LEDGER_BODY_LIMIT_BYTES`（缺省 1 MiB）：Fastify bodyLimit 的
  **框架 413**，错误体保留框架文案与形态（`statusCode/code/message/request_id`），
  不收敛为 `invalid_parameter`（design D1：条数超限与请求体超限是两层语义）。
- 批内部分条目非法不是请求级错误：仍是 200，非法条目进 `rejected[]`
  （只含 index/attempt_id/field_paths），合法条目照常落库。

### 回滚

1. 生产端降级（不回镜像）：把对应 Deployment 的 `LEDGER_ENABLED` 置
   `false` 后 `rollout restart`——adapter 与 agy-shell 都退化为纯关联日志
   （writer 空实现，不触网）；`LEDGER_WRITER_TOKEN` 与 `LEDGER_URL` 保留不删，
   重新打开即恢复上报。
2. 保留期停止清理：`LEDGER_RETENTION_DAYS` 与 `LEDGER_AGGREGATE_RETENTION_DAYS`
   都置 `0` 后 `rollout restart`（0=关闭该侧 DELETE）。
3. 网络层：`allow-producers-to-seat-ledger` 删除即收回两个 producer 的
   3100 入站放行（web-console 查询反代由独立策略承担，不受影响）。
4. egress 边界归 harden-egress-network：本波只在 ingress 侧放行 producer →
   seat-ledger:3100；在执行 NetworkPolicy 的 CNI 上，若其 egress 白名单已收口，
   需在那边补同名放行（network-policies.yaml 策略注释与该 change 台账均已注记；
   flannel 不执行策略的现场不受影响）。

## 占位符替换清单

替换方式任意（`sed -i`、编辑器全局替换均可）；每个占位符都要清零，
残留 `<` 的模板不应提交回仓库。

| 占位符 | 出现文件 | 取什么值、来源 |
| :--- | :--- | :--- |
| `<NAMESPACE>` | 全部文件 | k8s 命名空间名，九江现场定（如 `jupiter`） |
| `<REGISTRY>` / `<PROJECT>` | 六个 workload 文件 | 镜像仓库地址与项目名，与第 0 步 `JUPITER_REGISTRY`/`JUPITER_PROJECT` 一致（含 egress-tunnel.yaml） |
| `<GIT_SHA>` | 六个 workload 文件 | 第 0 步构建输出的 HEAD 短 sha |
| `<DB_USER>` / `<DB_PASSWORD>` / `<PG_HOST>` / `<PG_PORT>` / `<DB_NAME>` | seat-router.yaml、seat-ledger.yaml、assistant-adapter.yaml | 现场 PG 账号与地址；in-cluster 试点见 `postgres-redis-incluster.yaml` 尾注。adapter 的连接串还必须带 `options` 参数，见「数据库约定」 |
| `<REDIS_HOST>` / `<REDIS_PORT>` | seat-router.yaml、assistant-adapter.yaml | 现场 Redis 地址 |
| `<REDIS_PASSWORD>` | postgres-redis-incluster.yaml、seat-router.yaml、assistant-adapter.yaml | Redis 口令；三处必须同值（redis-incluster-secret 与 seat-router/adapter 两处 REDIS_URL/ADAPTER_REDIS_URL 密码段），见第 1 步第 4 项。adapter 连接串缺密码段在 requirepass 现场会 NOAUTH 摘流（评审修复已补） |
| `<ADMIN_TOKENS_COMMA_SEPARATED>` / `<OPS_TOKENS_COMMA_SEPARATED>` | seat-router.yaml、seat-ledger.yaml | 管理/运维令牌，逗号分隔，至少一组；生成方式现场定（如 `openssl rand -hex 24`） |
| `<LEDGER_WRITER_TOKENS_COMMA_SEPARATED>` | seat-ledger.yaml | 台账服务间写令牌列表（complete-ledger-pipeline），逗号分隔；必须包含两个生产端 `<LEDGER_WRITER_TOKEN>` 的值（生成一项三处填，见第 1 步第 6 项） |
| `<LEDGER_WRITER_TOKEN>` | assistant-adapter.yaml、seat-agent.yaml | 台账生产端写令牌（complete-ledger-pipeline），两处取值相同且都在 seat-ledger 的 `LEDGER_WRITER_TOKENS` 列表内；不匹配时上报被 401 拒绝（模型链路不受影响） |
| `<PROXY_CIDRS_E_G_10_42_0_0_16>` | seat-router.yaml | 信任的代理网段（nginx/ingress 侧）；无代理链路时留空字符串 |
| `<AGENT_SERVICE_TOKEN>` | seat-agent.yaml | router → agent 服务间令牌；不设则 agent 强制 127.0.0.1 监听、探针全挂。必须与 seat-router.yaml 的 `<SEAT_AGENT_SERVICE_TOKEN>` 同值 |
| `<SEAT_AGENT_SERVICE_TOKEN>` | seat-router.yaml | router 侧服务间 Bearer 令牌，取值与 seat-agent.yaml 的 `<AGENT_SERVICE_TOKEN>` 完全一致；不一致时通道二派发被 401 拒绝（对外 502）。生成方式同管理令牌 |
| `<ADC_JSON_CONTENT_PLACEHOLDER>` | seat-agent.yaml | GE ADC 凭证 JSON 全文（服务账号密钥），来自 GE 准备流程（Virgo 号池设计 B 册）；禁止入库 |
| `<GEMINI_API_KEY_IF_USED>` 等 4 个授权键 | seat-agent.yaml | agy 授权占位；agy CLI 实际消费点在 vendor 内，现场接线前按 E8 设计核对 |
| `<POOL_NODE_1_HOSTNAME>` / `<POOL_NODE_2_HOSTNAME>` | seat-agent.yaml | 池节点主机名（nodeAffinity 的 `kubernetes.io/hostname` In 列表）；照旧表格渲染会残留字面量致 Pod 永远 Pending（评审修复：旧键名 `<POOL_NODE_LABEL_KEY>`/`<POOL_NODE_LABEL_VALUE>` 已不存在） |
| `<HTTPS_PROXY_URL>` | seat-agent.yaml（Secret） | seat-agent 出海代理 URL（HTTP_PROXY/HTTPS_PROXY env 引用本键）；值=海外 Squid URL，与 assistant-adapter-secret 的 `HTTPS_PROXY` 同源同值；凭证禁止入库 |
| `<MINIO_ACCESS_KEY>` / `<MINIO_SECRET_KEY>` | seat-agent.yaml | 授权态备份源（共享 MinIO）的 jupiter 专用凭据，minio-console 申请；不使用 root 凭据，禁止入库 |
| `<MINIO_ENDPOINT_URL>` | seat-agent.yaml | 备份源端点（含 scheme），参考值 `http://minio.infra.svc.cluster.local:9000`；scheme 按 `MINIO_SECURE` 现场核对 |
| `<POSTGRES_PASSWORD>` | postgres-redis-incluster.yaml | 仅试点：in-cluster PG 口令 |
| `<STORAGE_CLASS_NAME>` | postgres-redis-incluster.yaml（注释内） | 仅试点：集群存储类；用默认 StorageClass 则不填 |
| `<GE_PROJECT_ID>` / `<GE_APP_ID>` | assistant-adapter.yaml | GE 项目与引擎 ID，属标识不是凭据；取值来源见 Virgo 号池设计的 GE 准备流程 |
| `<GE_BEARER_TOKEN>` | assistant-adapter.yaml | GE 上游 Bearer 令牌，约 1 小时过期；续期步骤见「验证状态」节的试点限制；禁止入库 |
| `<GE_OAUTH_CLIENT_ID>` | assistant-adapter.yaml | OAuth 客户端 ID（GE OAuth 凭据自动续期）。用户选定路线签发后由用户本人灌入集群 Secret（`--from-file`，见「GE OAuth 凭据自动续期」节），值不落仓库 |
| `<GE_OAUTH_CLIENT_SECRET>` | assistant-adapter.yaml | OAuth 客户端密钥（GE OAuth 凭据自动续期）。来源同上行；随 Secret 管理，禁止入库 |
| `<GE_OAUTH_REFRESH_TOKEN>` | assistant-adapter.yaml | 长期刷新令牌（GE OAuth 凭据自动续期），最高敏感级。来源同上行；轮换后由 adapter 回写器更新本键，禁止入库 |
| `<PROXY_USER>` / `<PROXY_PASSWORD>` / `<PROXY_HOST>` / `<PROXY_PORT>` | assistant-adapter.yaml | 出海 HTTP 代理的账号与地址；九江现场复用公司海外 Squid，凭证禁止入库。adapter 已切换集群内代理（harden-egress-network），本行仅回滚保留，勿删；清理归 tasks 3.6 |
| `<GEMINI_API_KEY>` | seat-router.yaml | PAYG 付费兜底的官方 API 凭据（Gemini Developer API key）。用户本人在 Google 控制台创建（限制可用 API、项目与引用方，见 docs/auth-and-billing.md「PAYG 付费兜底 runbook」），只填进集群 Secret，真值绝不入库。轮换 = 控制台新建 key → 替换 Secret → `rollout restart deploy/seat-router` → 吊销旧 key。注意与 seat-agent.yaml 的 `<GEMINI_API_KEY_IF_USED>`（agy 授权占位）是两个不同键，互不相干 |
| `<VERTEX_SA_JSON>` | seat-router.yaml | PAYG 付费兜底的官方 API 凭据（Vertex AI 服务账号 JSON 全文）。仅 `PAYG_PROVIDER: "vertex"` 时填真值，最小 IAM 角色（`roles/aiplatform.user`）；创建、轮换与吊销同上 runbook。gemini-dev 模式下保留占位符即可 |
| `<HTTPS_PROXY>` | seat-router.yaml | PAYG 上游出海代理地址（URL 形态）。九江现场取公司海外 Squid，与 assistant-adapter-secret 的 `HTTPS_PROXY` 同值；凭证禁止入库。harden-egress-network 集群内隧道固化后，本键仅作回滚保留（同 adapter 的回滚模式）；不启用 PAYG 的现场可整段删除该键 |
| `<SSH_PRIVATE_KEY_PLACEHOLDER>` | egress-tunnel.yaml | egress-tunnel SSH 私钥（ed25519，无 passphrase）。`deploy/egress-tunnel/gen-ssh-key.sh` 生成到 0700 临时目录，用 `kubectl create secret generic egress-tunnel-ssh --from-file=ssh-privatekey=<tmpdir>/...` 注入、不落渲染件；私钥严禁入库/入 openspec/入 Virgo/入记忆 |
| `<SERVER_HOST_KEY_LINE>` | egress-tunnel.yaml | 出海服务器主机公钥 known_hosts 行：经跳转链路 `ssh-keyscan -p 22 43.163.112.48` 或在服务器读 `/etc/ssh/ssh_host_ed25519_key.pub`，指纹经第二通道核对后填入；主机公钥不是机密，可入 ConfigMap |
| `<SQUID_LOOPBACK_PORT>` | egress-tunnel.yaml | 服务器环回 Squid 免认证端口：草案 1088，tasks 1.2 核对后填实——1087 已对环回免认证则复用 1087（同步改 authorized_keys 受限行 permitopen 与 Deployment args 的 -L 目标端口） |
| `<ALPINE_320_DIGEST>` | deploy/egress-tunnel/Dockerfile | alpine:3.20 基础镜像 digest（`docker buildx imagetools inspect alpine:3.20` 核对），构建 egress-tunnel 镜像前填入 |

## 数据库约定

- 共库不同 schema：seat-router 用 `seat_control`，seat-ledger 用 `seat_ledger`。
- 连接串用 `?schema=<schema>` 传给 node-pg-migrate。pg 客户端不识别这个
  参数（2026-12-27 九江实测：连接池不设 search_path 的旧版 adapter 用该写法
  查准入表报 42P01）。
- 服务的 search_path 由谁固定，分两种情况：
  - seat-router 在每个连接建立时执行 `SET search_path TO seat_control`，
    连接串不需要额外参数。
  - assistant-adapter 2026-12-27 起同样在连接建立时固定 search_path
    （`src/admission/pool.ts`）。连接串的 `options` 参数保留作双保险，
    旧镜像仍需要它。
- Redis 连接串必须带密码段（`redis://:<REDIS_PASSWORD>@host:port/0`）：
  in-cluster Redis 以 requirepass 启动，并以 noeviction 运行（承载限流计数与
  并发租约，禁止淘汰；内存写满时写入报错、服务侧 fail closed，属预期语义）。
- in-cluster 试点时 postgres 首启自建 `jupiter` 库与用户；两个 schema 由各自
  迁移创建。

## 安全基线

本目录全部 workload 已按 P0 加固基线配置：

- Pod 级：其余 workload（router/ledger/agent/console Deployment、PG/Redis
  StatefulSet、migrate Job）都不挂 ServiceAccount token
  （automountServiceAccountToken: false，不访问 k8s API）；seccompProfile
  统一 RuntimeDefault（容器运行时默认 profile）。assistant-adapter 例外
  （ge-credential-lifecycle）：挂专用 ServiceAccount `assistant-adapter`
  并开启 token 注入，token 只用于 refresh_token 轮换回写单个 Secret；
  Role/RoleBinding `assistant-adapter-ge-oauth-writer` 经 resourceNames
  限定 `assistant-adapter-ge-oauth`，仅 get/update/patch，不授 list/watch
  与全量 Secret 读。
- 容器级（seat-router、seat-ledger、seat-agent 含 initContainer、migrate Job、
  web-console）：allowPrivilegeEscalation: false、capabilities 全部 drop、
  readOnlyRootFilesystem: true。临时文件走 emptyDir 挂载的 /tmp；web-console
  依赖 nginx-unprivileged 官方镜像「pid 与 *_temp_path 均在 /tmp」的默认配置。
- PG/Redis 官方镜像保守处理：只加 token 关闭、seccomp、禁止提权三项；不加
  readOnlyRootFilesystem 与 drop ALL（官方 entrypoint 与数据目录初始化依赖
  完整文件操作），注释已标注「待真机验证后再收紧」。PG 以 uid/gid 70（alpine
  镜像 postgres 用户）运行，fsGroup 保持数据卷可用。
- Redis：requirepass（redis-incluster-secret 的 REDIS_PASSWORD）、
  maxmemory 200mb（低于 256Mi limit）、noeviction（限流/租约键禁止淘汰，
  语义见 postgres-redis-incluster.yaml 注释）。
- seat-agent：terminationGracePeriodSeconds 360s + preStop 延迟 10s
  （服务侧 SIGTERM 排空未接线，覆盖单回合上限 300s，见 seat-agent.yaml 注释）。
- 网络：network-policies.yaml 做 ingress + egress 成套隔离（harden-egress-network
  收口出站面）。ingress 侧 default-deny 为底按调用关系放行（web-console→
  router:3000、web-console→ledger:3100、web-console→adapter:3000、
  router/ledger/migrate→PG:5432、router→redis:6379、router→agent:8790、
  adapter/seat-agent→egress-tunnel:3128、New API 跨命名空间两条）。egress 侧
  default-deny-egress 为底按依赖放行：六个工作负载 → 集群 DNS UDP/TCP 53；
  各服务只到自己依赖（web-console→adapter/router/ledger、router→PG/Redis/
  agent、ledger/migrate→PG、adapter→PG/Redis/egress-tunnel、seat-agent→
  egress-tunnel）；egress-tunnel→43.163.112.48/32:22 是唯一公网出口；观察期
  临时保留 adapter→43.163.112.48/32:1087 直连回滚规则（稳定后删）。PG/Redis
  主动外发、Harbor（镜像拉取走节点 containerd）、云元数据地址均不放行。原因、
  对象清单与 apply 顺序见该文件头/尾注释与「egress 加固 runbook」节；
  egress 方向 CNI 执行性尚未真机验证（见「验证状态」未实测清单）。

真机验证清单（本机无法验证，现场 apply 后逐项确认）：

1. readOnlyRootFilesystem：四个 Node 服务正常启动；迁移 Job 正常完成
   （npm 日志/缓存已用 HOME=/tmp 兜底，仍失败先查 npm 写路径）。
2. web-console 只读根文件系统下正常响应（官方镜像默认 pid/temp 在 /tmp；
   若日志报 `mkdir() "/var/cache/nginx/..." failed (30: Read-only file
   system)`，按 nginx-unprivileged 官方 README 把 nginx.conf 的临时路径迁 /tmp）。
3. Redis 带密码就绪探针通过（NOAUTH 会直接 NotReady）；seat-router
   /health/ready 返回 200。
4. PG 以 uid 70 运行：首启 initdb、迁移、读写正常（本模板从首版即设定；
   若现场已有以 root 写入的历史数据卷，先 chown 再启动）。
5. NetworkPolicy 生效性：确认集群 CNI 执行 NetworkPolicy（flannel 裸装不执行，
   apply 不报错但一切照旧）；冒烟核对两件事——web-console 反代 /admin/v1 应通，
   无标签临时 Pod 打 seat-router:3000 应不通。
6. seat-agent 滚动更新：旧 Pod 在 preStop 睡满 10s 后才收 SIGTERM，在跑回合
   不被 360s 宽限之外的路径打断。

## GE OAuth 凭据自动续期（ge-credential-lifecycle）

通道一的 GE 上游鉴权从「静态 Bearer 令牌 + 人工四步续期」升级为 adapter 内自动刷新
（add-ge-credential-refresh）。GE 指 streamAssist（Google 侧上游模型服务）；refresh
grant 指 OAuth 2.0 用长期 refresh_token 换新短期 access token 的标准流程。凭据由哪个
OAuth 路线签发（A 自有 GCP OAuth 客户端 / B gcloud ADC）由用户书面裁决，记录在
change design「路线裁决记录」；本节对所有路线中立，操作差异只在「三个值从哪来」。

### 架构与状态机（design D2）

assistant-adapter 内的 OAuthRefreshTokenProvider（OAuth 刷新令牌提供者，
`CredentialProvider` 端口的实现）从只读挂载卷 `/etc/jupiter/ge-oauth` 读取
client_id、client_secret、refresh_token 三个键文件。access token 剩余有效期低于
提前量（`GE_OAUTH_REFRESH_SKEW_SECONDS`，缺省 300 秒）时主动向 token 端点（缺省
`https://oauth2.googleapis.com/token`）发起刷新，全程不重启 Pod。凭据目录缺位时
自动回退静态 `GE_BEARER_TOKEN`（迁移与回滚都依赖这一行为）。内部状态机七个状态，
经 `/metrics` 的 `jupiter_ge_credential_state`（gauge，`state` 标签）暴露：

| 状态 | 含义 |
| :--- | :--- |
| `unconfigured` | 凭据目录或必需键缺失。取令牌抛 `credential_missing`（对外 503），不发无凭证请求 |
| `cold` | 三键已读到，尚无 access token。首次取令牌触发刷新 |
| `active` | 剩余有效期大于提前量。直接返回缓存令牌 |
| `refreshing` | 刷新在途。并发调用共享同一次刷新（进程内单飞），token 端点只收到一次请求 |
| `refresh_failing` | 可重试失败（网络、超时、5xx、429）。指数退避加抖动重试；旧令牌未过期继续服务 |
| `invalid_grant` | token 端点 400 `invalid_grant`（refresh_token 被吊销、客户端不匹配等）。停止高频重试，按慢探测间隔（缺省 10 分钟）放行重试；立即告警 |
| `revoked_local` | 检测到凭据文件被删或清空。立即擦除内存令牌，回到 `unconfigured` |

配套指标（名称以 shared/contracts 注册表登记为准）：`jupiter_ge_token_expires_in_seconds`
（剩余秒数）、`jupiter_ge_credential_refresh_total`（刷新结果计数，`result` 标签含
success / invalid_grant / invalid_client / timeout / network / http_4xx / http_429 /
http_5xx）、`jupiter_ge_credential_refresh_consecutive_failures`（连续失败次数）。

双副本防轮换互踩：刷新前经 Redis 短锁互斥（键 `jupiter:ge-oauth:refresh-lock`，
锁值是随机持有者标识，不含令牌）。刷新响应返回新 refresh_token 时先更新内存，再经
Kubernetes API 回写 Secret。回写失败保留 Secret 旧值，内存新值继续服务，按退避重试
并发 `rotation_persist_failed` 审计事件。可调参数全部带代码缺省值（见
assistant-adapter.yaml ConfigMap 注释），需要覆盖时再占键。

### 凭据路线 B（当前裁决，2026-12-29）：gcloud ADC authorized_user

**裁决=B（用户拍板「方案从A改回B」），取证结论与备选 A 档案见 openspec/changes/add-ge-credential-refresh/design.md「路线裁决记录」。** 本 change 代码对路线无感（只消费三值文件）。

**原理先行：本机 gcloud 只是一次性引导，集群运行时不需要 gcloud。** 数据流=本机浏览器授权一次拿 ADC JSON → 提取三个静态字符串（client_id/client_secret/refresh_token）→ 0600 文件 scp 到跳板节点 192.169.33.2（本机无 kubeconfig，kubectl 在跳板执行）→ `kubectl create secret` 灌入 → adapter Pod 挂载 Secret，运行时自己在集群内经海外 Squid 调 oauth2.googleapis.com/token 续期。refresh_token 是长效凭据：小时级刷新使 6 个月未用规则永不触发，scope 为 cloud-platform 不含 Gmail（改密不触发），gcloud 默认 client 无 Testing 7 天限制；仅撤销/超 100 枚/Workspace 会话策略（invalid_rapt）会失效——届时重做一次本机引导再灌入（invalid_grant 告警监控兜底）。引导完成后本机 ADC 文件可删。

用户侧取三值步骤（值不进对话/命令行参数/shell 历史）：

1. 安装并登录 gcloud（本机 2026-12-28 复测无 gcloud，需先装：`brew install --cask google-cloud-sdk`）：

```bash
gcloud auth application-default login
# 期望：浏览器授权后终端提示凭据已写入 ~/.config/gcloud/application_default_credentials.json
gcloud auth application-default set-quota-project <GCP_PROJECT_ID>
# 期望：提示 quota project 设置成功（POC 同款口径）
```

2. 从 ADC JSON 提取三值写 0600 临时文件（脚本只写文件不回显值）：

```bash
umask 077
mkdir -p /tmp/jupiter-ge-oauth
python3 - <<'EOF'
import json, os
src = os.path.expanduser('~/.config/gcloud/application_default_credentials.json')
d = json.load(open(src))
for k in ('client_id', 'client_secret', 'refresh_token'):
    with open(f'/tmp/jupiter-ge-oauth/{k}', 'w') as f:
        f.write(d[k])
print('written:', sorted(os.listdir('/tmp/jupiter-ge-oauth')))
EOF
ls -l /tmp/jupiter-ge-oauth
# 期望：恰好三个文件条目，权限均为 -rw-------（0600），值不回显
```

3. 灌入与核对按下方「授权与灌入」节执行（同一 Secret `assistant-adapter-ge-oauth`、同一三键），完成后 `rollout restart deploy/assistant-adapter` 并观察 5.2 首刷（日志 `refresh_succeeded`）。

路线 B 特性口径：gcloud 默认 client 非 Testing 状态自建 client，refresh_token 无 7 天过期限制；标准 refresh grant 不轮换；失效监控按 README 告警移交草案（invalid_grant）。

### 备选路线 A：自有 GCP OAuth Installed 客户端（未启用，切换前必读）

**当前裁决=B（2026-12-29 改裁）；本节为切回 A 的备忘，防止遗忘。** 当日早先曾裁决 A（05146b7），切回操作：

1. GCP 控制台：OAuth consent screen 设 **Internal（Workspace）或 External+Production**（Testing 档 refresh_token 7 天过期；scope 用 `cloud-platform` 单个即可）。
2. Credentials → Create Credentials → OAuth client ID → **Desktop app**，取 client_id/client_secret。
3. 浏览器授权 URL（`access_type=offline&prompt=consent&redirect_uri=http://localhost:1`）拿 code（一次性 5 分钟内），curl oauth2.googleapis.com/token 换 refresh_token。
4. 三值写 `/tmp/jupiter-ge-oauth/` 下 0600 文件 → 按「授权与灌入」节覆盖式重灌 → rollout restart。零代码改动。

### 授权与灌入（tasks 0.6，用户操作，Agent 不经手值）

三个值（client_id、client_secret、refresh_token）来自用户选定路线签发。红线：值不进
聊天、仓库、命令行明文参数与 shell 历史；操作全程只用文件传递。

1. 用户在受控机器把三个值分别写入 0600 临时文件：

```bash
umask 077
mkdir -p /tmp/jupiter-ge-oauth
# 在 /tmp/jupiter-ge-oauth/ 下分别创建 client_id、client_secret、refresh_token
# 三个文件，每个文件只存一个值（编辑器或重定向均可，值不出现在命令行参数里）。
ls -l /tmp/jupiter-ge-oauth
# 期望：恰好三个文件条目，权限均为 -rw-------（0600）。权限不对时 chmod 600 逐个修正。
```

2. 灌入集群。`--from-file` 从文件读值，不经 `--literal`、不经命令行参数：

```bash
kubectl -n <NAMESPACE> create secret generic assistant-adapter-ge-oauth \
  --from-file=client_id=/tmp/jupiter-ge-oauth/client_id \
  --from-file=client_secret=/tmp/jupiter-ge-oauth/client_secret \
  --from-file=refresh_token=/tmp/jupiter-ge-oauth/refresh_token
# 期望输出：secret/assistant-adapter-ge-oauth created
# 覆盖式重灌（Secret 已存在时）：
# kubectl -n <NAMESPACE> create secret generic assistant-adapter-ge-oauth \
#   --from-file=... --dry-run=client -o yaml | kubectl apply -f -
# 期望输出：secret/assistant-adapter-ge-oauth configured
```

3. 不打印值核对（两条命令都只碰元数据）：

```bash
kubectl -n <NAMESPACE> get secret assistant-adapter-ge-oauth -o jsonpath='{.data}' | wc -c
# 期望：一个整数（三键 base64 内容的 JSON 总字节数，量级数百，随真实值长度变化）。
# 判读：NotFound = Secret 未建；明显偏小（如低于 100）= 有键为空，回查第 1 步文件内容。

kubectl -n <NAMESPACE> get secret assistant-adapter-ge-oauth \
  -o go-template='{{range $k,$_ := .data}}{{$k}}{{"\n"}}{{end}}'
# 期望：恰好三行键名——client_id、client_secret、refresh_token；无任何值回显。
```

4. 登记非密标签与注解（v1 凭据登记落点，只存身份 ID、状态与时间戳）：

```bash
kubectl -n <NAMESPACE> label secret assistant-adapter-ge-oauth \
  jupiter/channel=channel1 jupiter/credential-status=active
# 期望输出：secret/assistant-adapter-ge-oauth labeled

kubectl -n <NAMESPACE> annotate secret assistant-adapter-ge-oauth \
  jupiter/identity-id=<IDENTITY_ID> jupiter/rotated-at=<签发UTC时间>
# 期望输出：secret/assistant-adapter-ge-oauth annotated
```

身份 ID 用不透明标识。邮箱不进标签与注解（红线见「员工离职核对清单与登记红线」节）。

5. 删除临时文件：

```bash
rm -rf /tmp/jupiter-ge-oauth
ls /tmp/jupiter-ge-oauth
# 期望：No such file or directory（删净）。
```

占位段纪律：模板里 assistant-adapter-ge-oauth 段的三键是占位符（`<GE_OAUTH_*>`），
把该段 apply 进集群会把真值覆盖回占位符（yaml 内注释同警示）。已灌真实值后，重新
apply 模板不得再包含该 Secret 段；Secret 生命周期只由第 2 步的 `--from-file` 命令
管理。误 apply 了占位段的恢复方法：立即重跑第 2 步覆盖式重灌，然后看 `/metrics`；
状态仍不是 `active` 就 `rollout restart deploy/assistant-adapter` 一次（清内存重读）。

### 渲染件与占位替换纪律（tasks 3.3，render.mjs 重建方式）

历史渲染工具 `/tmp/jupiter-ge-deploy/render.mjs` 是易失临时件，已随 /tmp 清理丢失，
未入库。它只做两件无密职责：把模板中的 `<GE_BEARER_TOKEN>` 占位替换为受控文件中的
值；输出剩余分钟摘要而不打印令牌。需要渲染时按下面命令形态重建（值经文件，不经
命令行参数；渲染件放 0600 临时文件，用后删除）：

```bash
# 1) 取模板进 0600 临时目录（渲染件不落仓库工作区）：
umask 077
mkdir -p /tmp/jupiter-ge-render
cp deploy/k8s/assistant-adapter.yaml /tmp/jupiter-ge-render/assistant-adapter.yaml

# 2) 占位替换（真值预先存进 0600 受控文件 ge_token；替换命令里只有文件路径，无值。
#    若值含 | & \ 字符 sed 会出错，改用编辑器手动替换，值仍只在编辑器内存里）：
sed -i "s|<GE_BEARER_TOKEN>|$(cat /tmp/jupiter-ge-render/ge_token)|" \
  /tmp/jupiter-ge-render/assistant-adapter.yaml

# 3) 非敏感摘要（不打印令牌）：
grep -c '<GE_BEARER_TOKEN>' /tmp/jupiter-ge-render/assistant-adapter.yaml
# 期望：0（占位残留计数为 0）。非 0 = 有占位未替换，禁止 apply。
echo "token age: $(( ( $(date +%s) - <签发epoch秒> ) / 60 )) min / 60 min"
# 剩余分钟摘要只输出数字。

# 4) apply 渲染件后删除：
kubectl -n <NAMESPACE> apply -f /tmp/jupiter-ge-render/assistant-adapter.yaml
# 期望：各资源行 created/configured；报 image tag 等字段非法 = 有占位未替换。
rm -rf /tmp/jupiter-ge-render
```

仓内纪律：任何脚本（仓内或临时件）不得包含真实令牌、client_secret 或钥匙串提取
逻辑（路线 C 禁令，spec「路线合规门」）。本 change 未把渲染工具收敛为仓内脚本
（遗留登记见 change 最终报告）。自查方式：以真实凭据特征串对仓库全量 grep，特征串
样例不在本文档落字（避免扩散），命中即违规。

### 迁移五步（design D8）

前置：design「路线裁决记录」已书面填写；用户已完成所选路线授权并拿到三个值
（「授权与灌入」节第 1 步）。

第 1 步 双 provider 新镜像先行（回归门）：

```bash
# 渲染 assistant-adapter.yaml：替换 <NAMESPACE>/<REGISTRY>/<PROJECT>/<GIT_SHA>
# 等占位，并把 assistant-adapter-ge-oauth 的 Secret 段整段注释（占位三键不进集群，
# 理由见「授权与灌入」节占位段纪律）；SA/Role/RoleBinding/ConfigMap/Deployment
# 等其余段照常保留。
kubectl apply -f assistant-adapter.yaml
kubectl -n <NAMESPACE> rollout status deploy/assistant-adapter
```

期望：apply 输出各资源行 created/configured，rollout status 输出
`successfully rolled out`。回归门判读：此时集群无 OAuth Secret，挂载目录为空，
provider 回退静态 `GE_BEARER_TOKEN`，行为与迁移前完全一致（`/health/live`、
`/health/ready` 200，对话冒烟正常）。出现新增 5xx 或 credential 错误先停下排查，
不进下一步。

第 2 步 建 OAuth Secret：按「授权与灌入」节第 2–5 步执行。Secret 就位后 kubelet
把键文件同步进已挂载卷（约 1 分钟内），provider 短 TTL 重读后自动完成首次刷新，
无需 rollout restart。

第 3 步 核对挂载模板（第 1 步已整段 apply 时本步只是核对，不重复 apply）：

```bash
kubectl -n <NAMESPACE> get deploy assistant-adapter \
  -o jsonpath='{.spec.template.spec.containers[0].volumeMounts}'
```

期望：列表含 name `ge-oauth-credentials`、mountPath `/etc/jupiter/ge-oauth`、
readOnly true 的条目。若第 1 步渲染件漏了挂载段，补 apply 后重跑「授权与灌入」
第 2 步覆盖式灌入，再进入验证。

第 4 步 验证（三条证据齐了才算迁移验证通过）：

```bash
# 证据一：/metrics 状态 gauge
kubectl -n <NAMESPACE> port-forward svc/assistant-adapter 3000:3000 &
curl -s http://127.0.0.1:3000/metrics | grep 'jupiter_ge_credential_state'
# 期望：jupiter_ge_credential_state{state="active"} 1；实现若只渲染当前状态一条
# 序列，其 state 标签同样应为 active。
# 判读：refresh_failing 或 invalid_grant 为 1 → 见「告警移交草案」阈值并按
# 「回滚 runbook」处置。

# 证据二：日志刷新成功事件
kubectl -n <NAMESPACE> logs deploy/assistant-adapter --tail=200 | grep refresh_succeeded
# 期望：结构化日志行含 refresh_succeeded 与剩余秒数，无令牌明文。
# grep 无输出两种可能：还没有请求触发过取令牌（先做证据三再回看）；
# 或镜像不含新 provider（核对 <GIT_SHA> 是否为新镜像）。
# logs deploy/ 只读一个副本；查另一副本用
# kubectl -n <NAMESPACE> get pods -l app.kubernetes.io/name=assistant-adapter
# 取 Pod 名后 kubectl -n <NAMESPACE> logs <pod>。

# 证据三：对话冒烟（烧额度，执行前须用户确认）
curl -s http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer <CALLER_APIKEY>" \
  -H 'Content-Type: application/json' \
  -d '{"model":"ge-streamassist","messages":[{"role":"user","content":"冒烟：回答OK"}]}'
# 期望 200 与模型内容。502 = 见「过期现象与排障口径」，先查凭据，勿当出海故障。
```

第 4 条证据（token 端点 CONNECT 200）见「token 端点网络依赖」节。

第 5 步 观察期后移除静态 `GE_BEARER_TOKEN`。观察期建议不少于 1 天（access token
约 1 小时有效，正常应累计 20 次以上 refresh_succeeded）。用户批准后：

```bash
# 渲染件删除 assistant-adapter-secret 的 GE_BEARER_TOKEN 键与 Deployment 对应
# env 引用（Secret 段仍不得出现在渲染件，理由同占位段纪律），apply 并核对滚动：
kubectl apply -f assistant-adapter.yaml
kubectl -n <NAMESPACE> rollout status deploy/assistant-adapter
```

期望：`successfully rolled out`；`/metrics` 仍 `active`，对话不受影响。旧模板在
git 历史保留，回滚见下节。

### 过期现象与排障口径（tasks 3.2）

令牌过期且刷新未恢复时的现象：对话请求对外 502 `internal_error`，台账 error_class
为 `upstream_status_401`（2026-12-27 试点实测）。判读顺序：先查 `/metrics` 凭据
状态与 adapter 日志刷新事件，再查代理链路。凭据失效的证据是刷新失败事件且状态非
`active`。出海故障的证据是 Squid 日志连业务域名的 CONNECT 都没有。先续期或先修
刷新，勿把凭据问题当出海故障排障。

### 回滚 runbook（design D6 降级路径）

触发条件：刷新运行时整体异常、OAuth 凭据失效且短期无法重新授权、迁移验证不过。

1. apply 旧版模板恢复 `GE_BEARER_TOKEN`：

```bash
umask 077 && mkdir -p /tmp/jupiter-ge-rollback
git log --oneline -- deploy/k8s/assistant-adapter.yaml
# 期望：列出该文件的提交历史；取本 change 合入前的短 sha。
git show <迁移前SHA>:deploy/k8s/assistant-adapter.yaml \
  > /tmp/jupiter-ge-rollback/assistant-adapter.yaml
# 渲染件含 <GE_BEARER_TOKEN> 占位，按「渲染件与占位替换纪律」填入新取的短期令牌。
kubectl apply -f /tmp/jupiter-ge-rollback/assistant-adapter.yaml
kubectl -n <NAMESPACE> rollout restart deploy/assistant-adapter
kubectl -n <NAMESPACE> rollout status deploy/assistant-adapter
```

期望：restart 输出 `deployment.apps/assistant-adapter restarted`；rollout status
输出 `successfully rolled out`。镜像无需回退：旧模板不含 OAuth 卷，新镜像检测不到
凭据目录自动走静态 provider。OAuth Secret 可保留不挂载（不影响运行）；属吊销场景
则按「吊销 runbook」删除。渲染件内含令牌真值，用后 `rm -rf /tmp/jupiter-ge-rollback`。

2. 手动四步续期（降级手段，同「验证状态」节试点限制第 1 条）：取新短期令牌存 0600
受控文件 → 渲染件替换 `<GE_BEARER_TOKEN>` → `kubectl apply -f <渲染件>` →
`kubectl -n <NAMESPACE> rollout restart deploy/assistant-adapter`。期望 restart 输出
`deployment.apps/assistant-adapter restarted`。只 apply 不 restart 不生效的原因：
`GE_BEARER_TOKEN` 经 env 注入，容器只在启动时读取；Secret 变更不触发 Deployment
滚动，Pod 模板未变就不重建容器。

3. 镜像缺陷时才切旧 tag（配置与凭据问题不回镜像）：

```bash
kubectl -n <NAMESPACE> set image deploy/assistant-adapter \
  assistant-adapter=<REGISTRY>/<PROJECT>/assistant-adapter:<迁移前GIT_SHA>
kubectl -n <NAMESPACE> rollout status deploy/assistant-adapter
```

期望：`deployment.apps/assistant-adapter image updated` 与
`successfully rolled out`。

### token 端点网络依赖（tasks 3.4）

token 请求复用 ConfigMap 既有 `HTTPS_PROXY` 出海。adapter 模板已指向集群内代理
`egress-proxy:3128`（harden-egress-network design D7 的 SSH 隧道拓扑）。token 端点
`oauth2.googleapis.com:443` 与 GE 业务端点同属 `*.googleapis.com:443` 域族，代理
放行面不变：不需要改 `NO_PROXY`，也不需要改 network-policies.yaml。Node 原生
fetch 不自动读 `HTTPS_PROXY`，token 客户端复用上游客户端的代理装配（镜像实现负责，
单测覆盖；真机首验以下面日志证据为准）。

验证方法：代理侧出现到 token 端点的 CONNECT 200。只看域名与状态码，不打印代理
认证头：

```bash
# 在出海服务器核对（集群内隧道形态下流量经服务器环回 Squid 的访问日志）：
sudo grep 'oauth2.googleapis.com:443' /var/log/moldex-proxy/http-access.log | tail -3
# 期望：最近记录含 CONNECT、TCP_TUNNEL/200 与目标域名 oauth2.googleapis.com:443。
# 判读：adapter 日志有 refresh_failed(network) 而这里无新记录 = token 请求没走
# 代理，回查镜像代理装配。日志只取域名与状态码字段，认证信息不复制不留存。
```

harden-egress-network 已把 adapter 模板切到集群内代理（真机 apply 与验证见
「egress 加固 runbook」节）。若按其分级回滚退回海外 Squid 直连形态，本节命令同样
适用。回滚形态下「代理明文 Basic 认证」风险沿用「验证状态」节试点限制第 2 条的
处置状态。

### 吊销 runbook（tasks 4.1）

吊销要两层同时做：Google 侧让旧令牌服务端失效；集群侧清掉 Secret 并重启清
内存。只做 Google 侧不清集群：集群里留着的 refresh_token 仍可被重新挂载使用。
只清集群不做 Google 侧：已发出的 access token 在 Google 侧最长还有约 1 小时
有效期。注意 Google revoke 官方说明「完整生效可能需要一段时间」
（2026-12-29 文档取证，见 change design「D5 附」）：验证步骤以最终态为准，
不假设撤销后瞬时生效。全程任何命令不得打印令牌。

第 1 步 Google 侧失效（两式二选一）。

式一 revoke 端点，token 从集群 Secret 读入，经管道传给 curl，不出现在命令行
参数：

```bash
kubectl -n <NAMESPACE> get secret assistant-adapter-ge-oauth \
  -o jsonpath='{.data.refresh_token}' | base64 -d \
| { printf 'token='; cat; } \
| curl -s -o /dev/null -w '%{http_code}\n' -X POST \
    -H 'Content-Type: application/x-www-form-urlencoded' \
    --data-binary @- https://oauth2.googleapis.com/revoke
# 期望输出：200（吊销请求送达并受理）。
# 判读：400 = 令牌已失效或键值不对；两种输出都说明服务端不再接受该令牌，继续第 2 步。
# 失败处置：本机 base64 不认 -d 时（macOS 旧版用 -D）换解码参数重试；
# 连接失败或超时先核对网络与域名，仍失败改走式二；
# Google 侧未确认失效前不得宣布吊销完成。
```

式二 管理台撤销：在 Google 账号安全页（或 Workspace 管理控制台）移除该 OAuth
客户端的授权。浏览器操作无命令，完成判据是授权条目消失。效果与 revoke 200 等同
（该客户端签发的 refresh_token 与 access token 失效）。

第 2 步 集群侧清凭据（两式选一）：

```bash
# 式一 删除 Secret（最彻底，对象消失）：
kubectl -n <NAMESPACE> delete secret assistant-adapter-ge-oauth
# 期望输出：secret "assistant-adapter-ge-oauth" deleted

# 式二 patch 清空三键并留壳审计（保留对象与标签，便于事后检索登记状态）：
kubectl -n <NAMESPACE> patch secret assistant-adapter-ge-oauth \
  -p '{"data":{"client_id":"","client_secret":"","refresh_token":""}}'
kubectl -n <NAMESPACE> label secret assistant-adapter-ge-oauth \
  jupiter/credential-status=revoked --overwrite
# 期望输出：secret/assistant-adapter-ge-oauth patched
# 与 secret/assistant-adapter-ge-oauth labeled
```

两式差异：删除式不留任何对象。patch 式保留对象壳与 `credential-status=revoked`
标签供审计，空值键文件触发与删除相同的 fail-closed（文件读取为空按凭据缺失处理）。
需要审计留痕用式二，否则式一。

第 3 步 立即清内存：

```bash
kubectl -n <NAMESPACE> rollout restart deploy/assistant-adapter
kubectl -n <NAMESPACE> rollout status deploy/assistant-adapter
```

期望：`deployment.apps/assistant-adapter restarted` 与 `successfully rolled out`。
不重启的兜底：provider 在文件缓存 TTL（缺省 30 秒）内检测到凭据消失也会
fail-closed。重启的意义是立即清掉两副本内存令牌，不等缓存周期。

第 4 步 验证清单：

```bash
kubectl -n <NAMESPACE> port-forward svc/assistant-adapter 3000:3000 &
curl -s http://127.0.0.1:3000/metrics | grep 'jupiter_ge_credential_state'
# 期望：state="unconfigured" 为 1，state="active" 为 0。

kubectl -n <NAMESPACE> logs deploy/assistant-adapter --tail=100 | grep credential_revoked_local
# 期望：命中结构化审计事件行，行内无令牌明文；无命中 = 吊销检测事件未发出，查镜像版本。
```

对话请求失败形态：带 caller key 调 `/v1/chat/completions` 返回 credential 类错误
（503 `credential_missing` 或 502），adapter 无成功上游调用。代理侧核对：按
「token 端点网络依赖」节命令查日志，无新的 CONNECT 200。审计归档：操作人、时间、
动作与事件检索记录一并归档（离职工单走「员工离职核对清单」表）。

### 员工离职核对清单与登记红线（tasks 4.2）

| # | 动作 | 操作面 | 完成判据 |
| :--- | :--- | :--- | :--- |
| 1 | 停用 Google 账号或撤销该应用授权 | Google 管理台 / 账号安全页（用户或管理员） | 授权条目消失或账号停用生效 |
| 2 | 确认 revoke 完成 | 「吊销 runbook」第 1 步 | revoke 200 或管理台撤销完成 |
| 3 | 删除或清空 OAuth Secret，重启清内存 | 「吊销 runbook」第 2、3 步 | Secret 删除或三键清空，rollout 完成 |
| 4 | 停用 caller key 与 New API 渠道 | seat-router 管理面 caller 停用与 New API 渠道管理 | caller 查询为停用态；New API 渠道禁用 |
| 5 | 滚动后验证无残留成功调用 | 「吊销 runbook」第 4 步 | 状态非 active；无新 CONNECT 200；无新 refresh_succeeded |
| 6 | 审计归档 | 操作人 | 归档操作人、时间、动作与事件检索记录 |

登记红线（ADR-007 契约红线的 v1 落点）：

- 凭据登记只允许四类字段：身份 ID（不透明标识）、Secret 或卷引用（namespace/name）、
  状态、时间戳。v1 落点是 Secret 标签与注解（`jupiter/identity-id`、
  `jupiter/channel`、`jupiter/credential-status`、`jupiter/rotated-at`）。
- 禁止把 OAuth 明文与 refresh_token 存入 PostgreSQL、Redis、文档或聊天记录。
- 邮箱只允许出现在集群外核对表（本表与离职工单），不进集群任何存储与日志。
- 未来多身份需要库表时另立 change，schema 先过 shared/contracts 禁存字段校验。

### 告警移交草案（tasks 4.3）

规则文件归 add-observability-stack 产出，本节只交付建议阈值与指标名，不越权写其
规则文件（其 tasks 3.16 已登记 `JupiterGeTokenRefreshFailing` 为 blocked-by 本
change）。runbook 链接统一指向本文件的「回滚 runbook」与「吊销 runbook」。

| 告警 | 指标或事件 | 建议阈值 | 级别 |
| :--- | :--- | :--- | :--- |
| invalid_grant 立即告警 | `jupiter_ge_credential_state{state="invalid_grant"} == 1` 或 `jupiter_ge_credential_refresh_total{result="invalid_grant"}` 增长 | 出现即触发 | high |
| 刷新连续失败 | `jupiter_ge_credential_refresh_consecutive_failures` | ≥3 持续 5 分钟 | medium |
| 到期异常 | `jupiter_ge_token_expires_in_seconds` | <600 持续 5 分钟（提前量为 300，正常时剩余秒数不会长期低于 600） | medium |
| 轮换回写失败 | 审计事件 `rotation_persist_failed` 出现 | 出现即触发 | high |

级别依据：invalid_grant 定 high，凭据已被 Google 判废，需人工重新授权。
rotation_persist_failed 定 high，轮换窗口内 Pod 重启可能丢新 refresh_token，按
runbook 走重新授权。连续失败与到期异常定 medium，旧令牌仍可服务，有处置时间窗。

### 边界登记（tasks 4.4）

- 通道二的身份授权态目录树、MinIO 备份恢复与身份七态（含冻结）归
  add-identity-state-store。本节只管通道一 GE OAuth 凭据与 token 生命周期，不写
  其存储。
- R10 法务评审、Google 条款适用性终审、GE 许可 2027-01-15 续期为组织行动，不在
  本节与代码任务范围。
- 服务账号显式分证与 WIF（Workload Identity Federation，工作负载身份联合）为
  后续候选，另立 change。

## egress 加固 runbook：代理切换、策略应用顺序与 SSH 密钥（harden-egress-network）

本节是 2026-12-28 立项（评审通过）的 harden-egress-network 落地手册。清单与策略
模板已全部入库（egress-tunnel.yaml、network-policies.yaml egress 段、adapter/
seat-agent 代理 env 占位），真机 apply 与验证 BLOCKED-ON-现场，需用户批准窗口。

### 出口拓扑与授权

- 拓扑：adapter/seat-agent → `egress-proxy:3128`（ClusterIP，无代理认证）→
  egress-tunnel Pod（`ssh -N -L`，ServerAlive 30s×3 断线自愈）→ 出海服务器
  `43.163.112.48:22` → 服务器环回 Squid 免认证端口（草案 1088）→ Google GE 端点。
- 集群内代理 URL 不含凭证；3128 的授权由 egress-tunnel Pod 的 ingress
  NetworkPolicy 承担，只放行 assistant-adapter 与 seat-agent 两类 Pod。
- 集群到公网的唯一显式出口是 egress-tunnel → `43.163.112.48/32` 的 TCP 22；
  SSH 私钥是集群侧唯一长期凭据，对应公钥在服务器被
  `restrict,port-forwarding,permitopen` 锁死为只能转发到 Squid 环回端口。

### 首次落地与应用顺序（先 allow 后 deny）

前置核对（tasks 2.1/1.1/1.2，BLOCKED-ON-现场）：CNI 执行 NetworkPolicy（Calico
已实证 ingress 方向，egress 首验）；DNS 架构（kube-dns podSelector 或 NodeLocal
ipBlock /32，决定 allow-egress-dns 写法）；Squid 环回端口（1087 复用或新增 1088）。

1. 生成密钥（`deploy/egress-tunnel/gen-ssh-key.sh`）→ 安装服务器受限公钥 →
   `kubectl create secret generic egress-tunnel-ssh` 注入私钥 → 填
   `<SERVER_HOST_KEY_LINE>` 建 known_hosts ConfigMap。
2. 构建/推送 egress-tunnel 镜像（第 0 步独立 buildx 命令）后
   `kubectl apply -f egress-tunnel.yaml`（此时无任何 egress 策略，不破坏现状）；
   冒烟见下文「观测面」。
3. 维护窗口一次性 apply network-policies.yaml 的全部 allow 类 egress 策略与
   tunnel ingress 策略（**禁止只 apply DNS 单条**——任一 egress 策略选中 Pod
   即转白名单制）；观察各服务 `/health/ready` 与迁移 Job。
4. 切换 adapter：apply assistant-adapter.yaml + `kubectl -n <NAMESPACE> rollout
   restart deploy/assistant-adapter`，通道一真实请求冒烟（烧额度需用户确认）。
5. 最后 apply `default-deny-egress`，随后按 tasks 2.3 做全量正负向验证。
6. 任一步出现大面积 503/连接超时，按下文「分级回滚」处理，不继续推进。

### SSH 密钥生成、安装与服务器侧 Squid 端口

- 密钥生成：`deploy/egress-tunnel/gen-ssh-key.sh [输出目录]`，缺省 mktemp 0700
  临时目录；输出指纹、公钥与 authorized_keys 受限行模板。私钥严禁入库/入
  openspec/入 Virgo/入记忆；窗口结束 `rm -rf <tmpdir>`，集群 Secret 是唯一私钥副本。
- 公钥安装（需用户当场批准）：把 `restrict,port-forwarding,permitopen="127.0.0.1:<SQUID_LOOPBACK_PORT>" <公钥>`
  单行追加到 `/home/ubuntu/.ssh/authorized_keys`（先备份原文件）；authorized_keys
  即时生效无需 reload。装完验证三条拒绝路径（tasks 1.9）：远程命令被拒、越权
  `-L` 转发被拒、agent 转发不可用。
- Squid 环回端口核对（tasks 1.2）：服务器本机
  `curl -sS -o /dev/null -w '%{http_code}\n' -x http://127.0.0.1:1087 https://www.google.com/generate_204`
  返回 204/200 → 复用 1087；返回 407 → 新增 1088（草案值）。
- 新增 1088（需批准，tasks 1.5）：`/etc/squid/conf.d/jupiter-egress-tunnel.conf`
  内容为 design D1 片段——`http_port 127.0.0.1:1088` + `src 127.0.0.1/32` +
  继承 1087 管控面的端口白名单（`acl CONNECT method CONNECT`、443/80/8080，
  端口值以 1.1 核对的现网 ACL 为准）+ `http_access deny !白名单端口` /
  `deny CONNECT !SSL 端口` 兜底。conf.d include 插入点必须位于主配置末尾
  `http_access deny` 之前（http_access 首条匹配，插到末尾 deny 之后则段内
  allow 永不生效）。落盘后 `sudo squid -k parse` → `sudo systemctl reload squid`
  → `ss -ltnp | grep -E '1087|1088'`（1088 仅 127.0.0.1）→ 正负向 curl：
  本机 204/200；CONNECT 8443 被拒；非 CONNECT 8081 被拒（两条全拒才算未绕过管控）。
- 服务器侧回滚：`sudo rm /etc/squid/conf.d/jupiter-egress-tunnel.conf && sudo systemctl reload squid`；
  删 authorized_keys 受限行即吊销隧道（立即失效）。

### SSH 密钥轮换（双密钥重叠）与紧急吊销（design D3）

1. 生成新密钥对（新文件名，同 gen-ssh-key.sh 流程）。
2. 追加新公钥行到 authorized_keys（旧行保留）；用新私钥从临时调试 Pod 验证隧道可建。
3. 更新集群 Secret：`kubectl create secret generic egress-tunnel-ssh --from-file=ssh-privatekey=<新私钥> --dry-run=client -o yaml | kubectl apply -f -`，
   然后 `kubectl -n <NAMESPACE> rollout restart deploy/egress-tunnel`，等 Ready + 冒烟。
4. 观察稳定窗口（建议 ≥1 天，由用户定）后，删除服务器旧公钥行与操作员旧私钥。
5. 轮换窗口异常回滚：把 Secret 数据改回旧私钥（轮换前的 Secret 导出备份存操作员
   0600 临时文件，窗口结束删除）并 restart；新旧公钥并存期间两条路都可用。
- 紧急吊销：直接删除服务器 authorized_keys 中受限行（立即失效，无需动集群），
  随后删除集群 Secret 与 Deployment。

### 分级回滚（design D8）

1. 代理切换回滚（业务层，最快）：`kubectl -n <NAMESPACE> rollout undo
   deployment/assistant-adapter` 恢复引用 Secret 型 `HTTPS_PROXY` 的旧 Pod 模板；
   旧 Secret 键未删，且观察期保留了 `allow-adapter-egress-direct-proxy-rollback`
   放行 `43.163.112.48/32:1087`，通道一恢复直连旧路径。预期 rollout 成功后
   `/health/ready` 200。
2. 隧道层回滚：`kubectl -n <NAMESPACE> scale deploy/egress-tunnel --replicas=0`
   （或删除 Deployment/Service）。adapter 若仍指向 egress-proxy 会立即连接失败，
   因此必须与第 1 级成对执行。
3. egress 策略回滚：`kubectl -n <NAMESPACE> delete networkpolicy default-deny-egress`
   先恢复全出站（其余 allow 策略仍让被选中 Pod 处于白名单模式）。要完全回到
   「只有 ingress 隔离」的现状，需显式 delete 本 change 新增的全部 11 个策略对象：
   default-deny-egress、allow-egress-dns、allow-web-console-egress-upstreams、
   allow-seat-router-egress-deps、allow-seat-ledger-egress-postgres、
   allow-migrate-egress-postgres、allow-assistant-adapter-egress-deps、
   allow-adapter-egress-direct-proxy-rollback、allow-seat-agent-egress-proxy、
   allow-egress-tunnel-to-ssh、allow-authorized-to-egress-proxy。
   `kubectl apply` 不带 `--prune`，重新 apply 旧版文件不会删除新对象，回滚必须
   显式 delete。
4. 服务器侧回滚：删 authorized_keys 受限行；若新增了 1088 段按上文删除并 reload；
   `jupiter-egress` Squid 账号在本 change 中不动。

### 观测面（本 change 不建监控栈）

- 隧道日志：`kubectl -n <NAMESPACE> logs deploy/egress-tunnel`——启动行
  `egress-tunnel starting upstream=... forward=...`、`Authenticated to 43.163.112.48`、
  退出标记行 `egress-tunnel ssh exited code=<n> at=<utc>`；`Timeout, server not
  responding` 即心跳超时退出。
- 健康面：tcpSocket 探针 + Pod Ready + Deployment availableReplicas；断连时
  RESTARTS 增加、readiness 失败期间 EndpointSlice 无端点。
- 请求审计：adapter 既有访问日志（correlationId）+ 出海服务器 Squid
  `/var/log/moldex-proxy/http-access.log`（环回免认证模式下隧道流量来源是
  `127.0.0.1`、用户字段 `-`，按目标域名（仅 GE 域名）+ 时间窗识别；如启用
  `egress-tunnel-access.log` 专用日志则以常量标签 `jupiter-egress-tunnel` 归因）。
- 不部署 Prometheus/Grafana/采集器（归 add-observability-stack）；未来可消费
  kube-state-metrics 的 `kube_pod_container_status_restarts_total`。
- 观察期清理（tasks 3.6，另需批准）：隧道稳定 ≥1 天后删
  `allow-adapter-egress-direct-proxy-rollback` 与旧 Secret 键集群实值。


## 多节点池化（M5.1，add-pool-multinode）

一句话拓扑：两个 worker 各跑一个 seat-agent Pod（StatefulSet 稳定名 `seat-agent-0/1`，
硬反亲和每节点至多一个），身份按 `SEAT_AGENT_OWNER_MAP` 静态属主映射定向派发——
seat-router 把某身份的全部回合发往其属主的 headless DNS
（`seat-agent-<i>.seat-agent-headless.<ns>.svc.cluster.local:8790`），busy 状态条目的
`pod` 字段写属主 Pod 名，scope=pod 排空与金丝雀放置据此命中。MinIO 备份存储不是锁，
单属主由调度层映射+运维围栏保证（design D3 裁决）。

### 属主映射与放置 runbook（tasks 2.5）

放置表由上线评审确定（首批 ≥1 个身份，规模 40 以内，按奇偶或显式分组均匀分到两 Pod，
并与 `AGENT_MAX_INSTANCES=4` 活跃实例上限协调——40 身份不等于 40 个同时 warm 实例，
激活顺序遵循 add-capacity-control ADR-009：先填已有身份并发余量，再激活储备）：

1. seat-router ConfigMap 配 `SEAT_AGENT_OWNER_MAP: "<identityId>:seat-agent-0,<identityId>:seat-agent-1"`（严格解析：非法条目启动失败且不回显值）。
2. 配 `SEAT_AGENT_POD_URL_TEMPLATE: "http://{pod}.seat-agent-headless.<NAMESPACE>.svc.cluster.local:8790"`（占位符仅 `{pod}`）。
3. 配 `SLOT_CAPACITY_PODS: "seat-agent-0:4,seat-agent-1:4"`——声明值 MUST 与 seat-agent 实际 `AGENT_MAX_INSTANCES` 一致，两个变量在同一部署评审中核对。
4. 身份 start 必须 port-forward/exec 到属主 Pod 调 `POST /v1/identities/:id/start`（带外动作），M5.1 不做控制面代理。
5. 多副本下映射缺某身份条目 → seat-router fail closed 503（`SchedulingUnavailableError`，不随机选 Pod）——补条目后滚动生效。

### 节点维护排空八步（tasks 3.1，design D7；真机执行归 tasks 4.4 且需用户批准）

以维护 cpu-worker-1 上的 seat-agent-0 为例：

1. `kubectl cordon cpu-worker-1`（防新 Pod 上来；对既有 Pod 无影响）。
2. `POST /admin/v1/capacity/drain`，`{"scope":"pod","targetId":"seat-agent-0","reason":"node maintenance"}`——调度面排除，新回合不进入。
3. 轮询 `GET /admin/v1/capacity/pods/seat-agent-0/pending` 至 0（在途归零）。
4. `kubectl drain cpu-worker-1 --ignore-daemonsets --delete-emptydir-data`（触发 seat-agent-0 优雅终止）。
5. 等 Pod Terminating：preStop 10s 摘流 → SIGTERM 排空（`AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS=300000`）→ 实例 stop 约 7s；宽限公式 `10+300+7 < 360s`（terminationGracePeriodSeconds）。
6. 核对 sidecar 最后 `push-final` 成功时间与 MinIO 对象更新时间（必要时等一个回写间隔再杀）。
7. Pod 消失后确认旧节点进程已死（见脑裂防护）。
8. 节点恢复/维护完成后 `kubectl uncordon`，StatefulSet 自动重建 seat-agent-0，init 从 MinIO 拉全量前缀，按放置 runbook 重新 start。

### 脑裂防护与疑似处置（tasks 2.7，design D5）

强制删 Pod 不等于旧节点上 agy 进程已死。在另一节点启动同一身份前，MUST 确认旧进程不可达：
`kubectl get node,pod -o wide` 取 IP 后（master-1 解析不了 worker 主机名，一律用 IP）
`ssh 192.169.33.5 "sudo crictl ps | grep seat-agent"`。无法确认时按脑裂疑似处理：
先在凭据侧作废/轮换该身份 refresh_token（用户操作），再在新 Pod 用 MinIO 最新前缀
恢复。任何时候禁止两个 Pod 同时 start 同一身份做热备（`mc mirror --overwrite` 整目录
覆盖，双写丢态不可恢复）。

### 金丝雀滚动与回滚快照（tasks 3.3/3.4）

- StatefulSet `updateStrategy.rollingUpdate.partition: 1`：换镜像后只滚序号 1
  （seat-agent-1），观察一个排空周期与若干真实回合后再 `partition: 0` 全量。
- 回滚：`kubectl set image statefulset/seat-agent seat-agent=<REGISTRY>/<PROJECT>/seat-agent:<上一GIT_SHA>`（禁 latest），需要时配合 partition 控制滚动面；升级前快照 =
  `kubectl get statefulset seat-agent -o yaml > /tmp/seat-agent-pre-upgrade.yaml` 与
  MinIO 前缀清单核对。
- 镜像 tag 与 git-sha 对应关系见「镜像构建与推送」节。

### 多节点可观测（tasks 3.5）

seat-agent `/metrics` 端口 8790 两 Pod 同名同端口，Prometheus kubernetes_sd 按
`app.kubernetes.io/name=seat-agent` 抓取时以 Pod 名（`seat-agent-0/1`）区分序列；
jupiter_multimodal_images_total 等逐 Pod 指标不做聚合改写。执行 Pod 健康 M5.1 以
「请求实际可达性 + kubectl 核对」为准，规则 9 的健康集合仍是 router 心跳（边界如实
标注，M5.2 再评估 k8s API 权威源）。

### M5.1 apply 顺序清单与窗口排期（2026-12-29 编制，等现场窗口执行）

**前置门状态（tasks 0.1-0.7，未全过不开 apply）：**

- 0.1 用户批准 apply 范围：已获（2026-12-29 用户授权 apply+约窗口）。
- 0.2 add-seat-dispatch 4.2-5.5 单节点真实闭环（含 ≥1 身份注册与真实回合）：现场项，未完成。
- 0.3 E1 三项书面结论（容器内 agy 登录、20 身份同机隔离、海外代理 Pod 内生效）：现场项，未完成。
- 0.4 identity-state-store 5.1/5.2：5.1.1（bucket/独立凭据/Secret/验证 Pod）已完成；授权态初灌与删 Pod 漂移抽验未做。
- 0.5/0.6：已完成（代码合并与 D12 属主语义裁定）。
- 0.7 现场只读巡检：未做，列为窗口第 0 步。

**窗口排期建议：**

- 选前置链（0.2/0.3/0.4）完成后的低峰时段，时长 3 小时（含 1 小时缓冲）。
- 窗口内 seat-agent 容量先降为 0（旧单副本停 → 新 StatefulSet 起 → 身份重新 start）；通道一 assistant-adapter 不受影响。
- identity-state-store 初灌（0.4）与本窗口合并执行，避免身份重复登录。

**apply 顺序清单（命令经 `ssh 192.169.33.2` 跳板执行，`kubectl -n jupiter`）：**

0. 只读巡检（tasks 0.7）：`kubectl get nodes -o wide`、两 worker `df -h`、`kubectl get sc,pdb,networkpolicy`。预期：两 worker 就绪、磁盘余量满足 `<MINIO_PVC_STORAGE>` 建议、现有 PDB/NP 清单在手。
1. 快照现状：`kubectl -n jupiter get deployment seat-agent -o yaml > /tmp/seat-agent-pre-m51.yaml` 与 `kubectl -n jupiter get cm,secret,svc -o wide > /tmp/jupiter-pre-m51.txt`。预期：两文件生成。
2. 确认无在途回合后停旧单副本：`kubectl -n jupiter scale deployment seat-agent --replicas=0`。预期：`deployment.apps/seat-agent scaled`，旧 Pod Terminating 后消失；此刻起坐席容量为 0。
3. 渲染 `deploy/k8s/seat-agent.yaml`（6 文档：Secret×2、ClusterIP Service、StatefulSet、headless Service、PDB），替换占位符：`<NAMESPACE>`、`<AGENT_SERVICE_TOKEN>`、`<ADC_JSON_CONTENT_PLACEHOLDER>`（若非沿用既有 Secret）、`<HTTPS_PROXY_URL>`、MinIO 接入三值、`<POOL_NODE_1_HOSTNAME>`/`<POOL_NODE_2_HOSTNAME>`（评审修复：旧表格的 `POOL_NODE_LABEL_*` 键名已不存在；`AGENT_MAX_INSTANCES` 不是清单占位符，缺省 4，要改须在 StatefulSet env 补键并与 `SLOT_CAPACITY_PODS` 同值核对）。执行 `kubectl apply -f seat-agent.yaml`。预期：输出 6 个 `created`（已存在对象为 `unchanged`）。
4. 等新 Pod Ready：`kubectl -n jupiter get pods -l app.kubernetes.io/name=seat-agent -o wide`。预期：`seat-agent-0`/`seat-agent-1` 均 Running 2/2（含 sidecar），分属 cpu-worker-1/2，master 节点无 seat-agent Pod；init 容器完成 MinIO 前缀拉取。
5. 清理旧 Deployment 对象：`kubectl -n jupiter delete deployment seat-agent`。预期：`deployment.apps "seat-agent" deleted`；StatefulSet 与双 Service 不受影响。
6. seat-router 多节点三键：ConfigMap 配 `SEAT_AGENT_OWNER_MAP`（属主映射，上线评审定的放置表）、`SEAT_AGENT_POD_URL_TEMPLATE`（`http://{pod}.seat-agent-headless.<NAMESPACE>.svc.cluster.local:8790`）、`SLOT_CAPACITY_PODS: "seat-agent-0:4,seat-agent-1:4"`，与 seat-agent 实际 `AGENT_MAX_INSTANCES` 同值核对后滚动 `kubectl -n jupiter rollout restart deployment/seat-router`。预期：rollout 完成；`GET /admin/v1/capacity` 的 slot_capacity 总和为 8。
7. headless DNS 抽验：`kubectl -n jupiter run -it --rm dnscheck --image=busybox --restart=Never -- nslookup seat-agent-0.seat-agent-headless.<NAMESPACE>.svc.cluster.local`。预期：返回 seat-agent-0 Pod IP；seat-agent-1 同理。
8. 身份放置与 start（tasks 2.5）：对每个身份 `kubectl -n jupiter port-forward pod/<属主Pod> 18790:8790` 后 `POST /v1/identities/:id/start`。预期：返回 202；属主 Pod `GET /healthz` 的 healthy 计数逐一增加。
9. 验收核对（tasks 4.1 判据）：两 Pod Ready 且分属两 worker、PDB 存在（`kubectl get pdb` 显示 ALLOWED DISRUPTIONS ≥0）、NetworkPolicy 拒绝 router 之外来源访问 8790、两 Pod `/healthz` healthy 之和等于已 start 身份数。全部满足才算 4.1 通过。
10. 冒烟：经 New API/dsh 发非流式与流式真实回合各一（消耗额度前经用户当场确认）。预期：200 返回真实模型内容；seat-router 日志属主目标与 `state.pod` 正确。
11. 回滚路径（任一步失败即停）：`kubectl -n jupiter delete statefulset seat-agent` → 恢复 ConfigMap 三键为注释态 → `kubectl -n jupiter scale deployment seat-agent --replicas=1`（对象已删则 `kubectl apply -f /tmp/seat-agent-pre-m51.yaml`）→ 身份在旧 Pod 重新 start。

## 验证状态（如实标注，未实测不得冒充已验证）

已实测（本机，2026-12-23）：

- 五个 Dockerfile 中，seat-ledger 完成 `linux/amd64` 构建与容器内探活冒烟
  （见 `openspec/changes/add-k8s-deployment/verification-report.md`）；
  其余四个镜像只完成语法/结构校验，未本机构建。
- 模板过 `yamllint`（零告警）与结构核对（apiVersion/kind/name/namespace、
  image/resources/liveness 全量在位）。

九江真机实测（2026-12-27，assistant-adapter 试点）：

- 部署：`assistant-adapter.yaml` 渲染后 apply 到 `jupiter` 命名空间，2 副本
  Running。`/health/live` 与 `/health/ready` 均 200。首版镜像 `b0aeb35`，
  同日先后滚动到 `3ec5633` 与 `ea59a52`。`3ec5633` 让连接池在代码里固定
  search_path，日志可以按 request_id 追溯。`ea59a52` 新增丢弃不支持参数的
  开关，供 agent 类客户端使用。
- 安全基线：Pod 在只读根文件系统、drop ALL、不挂 ServiceAccount token 的
  配置下启动并完成下列请求。这相当于安全基线清单第 1 项在 adapter 上的
  实证。
- 出海：集群节点与 jupiter 命名空间内 Pod 经公司海外 Squid 访问
  `https://discoveryengine.googleapis.com/` 返回 404。404 是根路径的正常
  响应，说明出口链路与 TLS 都通。Pod 内 Node 22.24 的全局 fetch 靠
  `NODE_USE_ENV_PROXY=1` 加 `HTTPS_PROXY` 走代理，不需要改代码。
- 真实响应：集群内用测试 caller 的 key 调 adapter。`GET /v1/models`
  返回 200 与 `ge-streamassist`。非流式对话返回 200，耗时 7.2 秒，回复
  `OK`。流式对话返回 200，Content-Type 为 `text/event-stream`，首片
  3.7 秒，以 `[DONE]` 结束。
- 审计：Squid 访问日志里代理账号的记录全部是到 `*.googleapis.com:443`
  的 CONNECT，状态 `TCP_TUNNEL/200`。
- New API 接入：用户在九江 New API 建渠道并点「测试」，请求从
  `moldex-maas-new` 命名空间到达 adapter 并转发到 Google。这说明跨命名
  空间直连 Service 这条路径可用。首次测试因令牌过期失败，续期后重测
  成功：New API 测试按钮显示成功，adapter 日志同一时刻有 status 为
  success 的尝试记录，Squid 日志有对应的 CONNECT 记录。
- 连接池固定 search_path 的实证：用 `3ec5633` 起一次性 Pod，连接串去掉
  `options` 参数后，带 key 调 `/v1/models` 返回 200，日志里没有 42P01。
- 日志追溯的实证：带自定义 `X-Request-Id` 发请求后，同一个 ID 在日志里
  命中 `attempt finished` 行与 `request completed` 行。无凭证请求只有
  `request completed` 行，带 `errorCode`。
- agent 客户端请求形态的实证：请求带 `tools`、`tool_choice`、
  `max_completion_tokens`、`stream_options`，非流式与流式都返回 200。
  响应头 `x-jupiter-dropped-params` 的值是 `tools,tool_choice`，访问日志的
  `droppedParams` 字段同值。
- 排障口径：调用方错误体里的 `request_id` 等于日志里的 `correlationId`。
  拿它检索 adapter 日志，`request completed` 行给出状态码、耗时、caller_id、
  来源 IP 和被拒时的错误码，`attempt finished` 行给出每次上游尝试的结果。
  健康探针不记访问日志。

九江真机实测（2026-12-28，完整态第一波：netpol + seat-ledger + web-console）：

- NetworkPolicy：`network-policies.yaml` apply 到 `jupiter` 命名空间（9 条策略）。
  apply 前补了三处实规则：assistant-adapter→postgres（准入共用库，缺了会断通道一）、
  moldex-maas-new（moldex-api/moldex-channel Pod 标签）→assistant-adapter:3000、
  moldex-maas-new→seat-router:3000（E6 路径）。集群 CNI 是 Calico（calico-system），
  策略真实执行：无标签临时 Pod 打 seat-router:3000 超时被拦，带标签反代路径全通。
- seat-ledger：模板渲染后 apply，1 副本（Recreate），启动自迁移一次通过，
  `/health/ready` 与 `/health/live` 均 200。镜像 `b0aeb35`（该服务此后无代码变更）。
  Secret 的 DATABASE_URL 复用 seat-router-secret 现值改 `schema=seat_ledger`；
  ADMIN/OPS_TOKENS 复用 router 现值（console 一套令牌通吃两个后端）。
- web-console：模板渲染后 apply，2 副本。只读根文件系统下 nginx 正常（官方镜像
  /tmp 默认行为成立，真机验证清单第 2 项通过）。镜像 `b0aeb35`。
- 冒烟（全部经 web-console:8080 反代或 port-forward）：页面与 SPA 回落 200；
  `/admin/v1/callers` 带令牌 200；`/ledger/v1/attempts` 带令牌 200、无令牌 401；
  `/adapter/health/live` 200；router `/health/ready` 200、无令牌 admin 401。
- 安全基线真机清单新增确认：readOnlyRootFilesystem 在 seat-ledger 与 web-console
  上启动并服务正常（第 1 项再添两例）；Redis 带密码就绪经 router /health/ready
  200 间接印证（第 3 项）；NetworkPolicy 生效性经正反两向核对（第 5 项）。
- E6 8.1 半项联动：New API 高级自定义渠道的「获取模型列表」按 `data[].id` 解析，
  seat-router `/v1/models` 当日改为 OpenAI 兼容形状（旧 `models` 字段保留），
  seat-router 镜像同日滚动到 `06cb578` 并 rollout 成功、健康与模型列表真机复验。
- 本轮集群侧同时完成 E6 8.2/8.4 直连验证，记录见
  `openspec/changes/add-platform-foundation/e6-verification.md`。

### GE OAuth 自动续期（add-ge-credential-refresh，2026-12-29 本地实施）

- 本地验证（adapter 刷新运行时单测与 fastify inject、shared/contracts 契约测试、
  `openspec validate add-ge-credential-refresh --strict`）：结论见台账（占位，
  待协调者回填具体命令与结果）。
- 真机项全部 BLOCKED-ON-USER，未实测：真机首次刷新（跨一次令牌有效期边界的对话
  成功，外加 Squid 日志出现 token 端点 CONNECT 200）、失效演练（故意作废
  refresh_token 后告警与手动降级恢复）、轮换回写验收（Secret 乐观更新与 Pod 重建
  后读新值）。
- 自动续期上线并度过观察期后，「试点形态的已知限制」第 1 条的手动四步续期转为
  降级手段（runbook 见「GE OAuth 凭据自动续期」节回滚 runbook）；观察期内该条
  仍是主续期路径。

试点形态的已知限制（转长跑前逐项处理）：

1. GE 令牌是静态值，写在 Secret 的 `GE_BEARER_TOKEN`，约 1 小时过期。
   过期后对话请求对外返回 502 `internal_error`，台账 error_class 为
   `upstream_status_401`。New API 侧看到的是 502 加内层 Google 401 的
   文案（2026-12-27 实测出现）。自动续期尚未上线（实施状态见上方 GE OAuth
   小节），手工续期分两步：
   `kubectl -n jupiter apply -f assistant-adapter.yaml`，再执行
   `kubectl -n jupiter rollout restart deploy/assistant-adapter`（期望
   输出 `deployment.apps/assistant-adapter restarted`）。只 apply 不
   restart 时 Pod 仍在用旧令牌，因为 Deployment 不随 Secret 变更滚动。
   自动续期上线并度过观察期后，本条转为降级手段（runbook 见
   「GE OAuth 凭据自动续期」节回滚 runbook）。
2. 代理凭证以 Basic 认证内嵌在 `HTTPS_PROXY`，公网段是明文传输。处置状态
   （harden-egress-network，2026-12-28 立项评审通过）：集群内 SSH 隧道方案的
   清单与策略模板已入库（egress-tunnel.yaml、network-policies.yaml egress 段、
   adapter/seat-agent 代理 env 占位，本仓不含任何私钥与代理密码实值）；真机
   apply 与验证 BLOCKED-ON-现场（tasks 2.x/3.x/4.x）。apply 之前本风险仍在，
   切换、回滚与密钥步骤见「egress 加固 runbook」节。
3. 本轮接法是 New API 直连 adapter，不经 seat-router。seat-router 的
   限额与审计不覆盖这部分流量，准入由 adapter 用同一套 control-plane
   数据自行完成。派发接线归 seat-router 后恢复统一入口。
4. 响应不带 `usage`。GE streamAssist 不返回 token 用量，台账按次记
   `query_count: 1`。按 token 计费的网关需要把这个模型配成按次计费。
5. agent 类客户端在这个模型上工具调用走「提示词中介模拟」。dsh 这类客户端
   每次请求都带 `tools`，试点部署打开了 `ADAPTER_DROP_UNSUPPORTED_PARAMS`，
   adapter 丢弃这些参数后照常处理，这是缺省兜底。GE streamAssist 没有函数
   调用能力，adapter 侧的模拟能力已实现（add-adapter-tool-simulation，
   2026-12-28 本地实施完成）：`ADAPTER_TOOL_SIMULATION_ENABLED=true` 加
   `ADAPTER_TOOL_SIMULATION_CALLERS=<caller>` 灰度后，`tools` 转为协议段
   编码，模型围栏输出转为 OpenAI `tool_calls` 帧。当前试点部署未开启
   （开关缺省 false）；真实 GE 探针尚未运行（烧额度，BLOCKED-ON-USER），
   离线确定性语料与切分一致性测试全绿。探针结论回填、启用步骤与回滚
   （关开关 restart 即回丢弃模式）见 `services/assistant-adapter/README.md`
   「工具调用模拟」节与 change 目录 `probe-report.md`；灰度 env 接线归
   change 任务 5.1，需用户单独批准。

未实测（现场或后续轮补）：

1. 已在九江真机 apply 的模板：seat-router、postgres-redis-incluster、
   assistant-adapter、network-policies、seat-ledger、web-console（后三者为
   2026-12-28）。仅剩 seat-agent 模板未 apply（凭证与 E1 阻塞见下）。本机
   kubectl 无集群，client dry-run 需要连 API discovery，无法离线执行；上集群前
   用 server dry-run 预检（本轮即此做法）。
2. seat-agent 的 initContainer + emptyDir 灌 agy-shell 运行树：方案未经端到端
   实测（E1 真机联调项）。失败的回退方案是把运行树打进 seat-agent 镜像。
3. seat-agent 镜像内不含 agy 运行树的完整身份启动链路（E1 五项）；GE 凭证
   （ADC/授权键）无可用值，模板未 apply。
4. seat-ledger 多副本并发迁移未验证，副本固定 1。
5. 资源 requests/limits 全部是保守初值，待真机压测校准。
6. 安全基线仅剩 seat-agent 相关项未真机验证（服务未部署）；readOnlyRootFilesystem
   （router/adapter/ledger/console 四个已部署服务）、Redis requirepass 与带密码
   探针、PG uid 70 运行、NetworkPolicy ingress 隔离均已实证。
7. New API（moldex-maas-new）→seat-router 的跨命名空间放行已由真实流量实证
   （2026-12-28 渠道操作请求完成准入，见 e6-verification.md 8.1 半项节）；
   →adapter 方向的规则已按真实 Pod 标签配置，netpol 生效后待下一次通道一
   真实请求覆盖。
8. harden-egress-network 全部真机项未实测（模板 2026-12-28 落地，本机已过
   yamllint 级语法检查与 `openspec validate --strict`；apply 与验证 BLOCKED-ON-现场）：
   egress 方向 CNI 执行性与 DNS 放行写法核对（tasks 2.1/2.3/2.4）、隧道部署
   冒烟与受限密钥拒绝矩阵（1.4/1.5/1.8/1.9/4.1）、通道一切换与真实请求
   （3.1/3.2/4.2）、agy 代理继承与 DNS 泄漏（4.3/4.4；3.3 静态核对已完成——
   两跳 env 黑名单透传，HTTP(S)_PROXY/NO_PROXY 可达 agy）、断线自愈与快速
   失败计时（4.5）、回滚演练（3.5）。完成前「已知限制 #2」的明文凭证风险
   照旧存在。

## 边界与遗留

- assistant-adapter 不在本 change（独立通道，另加部署件）。web-console 的
  `/adapter/` 反代与 network-policies 里 adapter 相关放行均已随 2026-12-27/28
  的部署生效。
- 网络策略已从「只做 ingress」收口为 ingress+egress 成套（harden-egress-network
  模板 2026-12-28 落地，真机验证 BLOCKED-ON-现场，对象清单与顺序见
  network-policies.yaml 文件尾与「egress 加固 runbook」节）；每身份独立出口
  IP 归后续 change。
- 服务侧 SIGTERM 排空未接线（seat-agent 遗留项）：当前靠 360s 终止宽限 +
  preStop 延迟 10s 兜底，排空接线后可回调宽限。
- 不含 HPA、Ingress、TLS、监控栈；New API 不部署不运维（只注册渠道，约束 C8）。
- agy 授权四个键（GEMINI_API_KEY、GOOGLE_API_KEY、AGY_ADC_AUTH、
  DSH_AGY_LOCAL_KEY）的镜像内消费点核对归 E8。
- agy-shell 以镜像形式参与（initContainer 引用），不出独立 Deployment
  （127.0.0.1 硬编码监听，独立服务不可达）。
