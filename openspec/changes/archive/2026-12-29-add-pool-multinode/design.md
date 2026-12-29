# Design

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过（ge-refresh 第 0 组路线裁决、payg 第 6 组真实付费门、multinode 现场验收均未解除）；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Context

本设计基于 2026-12-28 仓库 master 代码与九江集群记忆（jiujiang-cluster-environment），行号会漂移，引用以符号名为准。

集群事实：

- 3 个 control-plane（master-1/2/3 = 192.169.33.2/3/4，72C/251Gi，master 无 NoSchedule taint，测试 Pod 曾落 master-3）+ 2 个 worker（cpu-worker-1/2 = 192.169.33.5/6，72C/125Gi）。
- 存储类只有 local-path（volumeBindingMode WaitForFirstConsumer）；无自定义池标签，自带 `kubernetes.io/hostname` 可用；master-1 解析不了 worker 主机名，跨节点排障用 IP。
- `jupiter` 命名空间已运行 seat-router（2 副本，镜像 06cb578，未配派发三要素）、assistant-adapter（2）、seat-ledger（1）、web-console（2）与 in-cluster PG/Redis；seat-agent 尚未部署。NetworkPolicy default-deny-ingress + 8 条 allow 已 apply，含指向 seat-agent 的 `allow-seat-router-to-seat-agent`（8790）。

部署物现状（`deploy/k8s/seat-agent.yaml`）：

- 一个名为 `seat-agent` 的 ClusterIP Service（8790，selector `app.kubernetes.io/name: seat-agent`），一个 `replicas: 1`、`strategy: Recreate` 的 Deployment，nodeSelector 用占位 `<POOL_NODE_LABEL_KEY>/<POOL_NODE_LABEL_VALUE>`，身份卷已由 add-identity-state-store 改为 emptyDir + MinIO init 拉取/sidecar 回写（commit 8896d20 已合并 master），`terminationGracePeriodSeconds: 360` + preStop `sleep 10`，resources 初值 requests 200m/256Mi、limits 1 CPU/1Gi，无 PDB、无反亲和、无 topologySpreadConstraints。
- add-identity-state-store 的身份卷改造（emptyDir + MinIO init 拉取/sidecar 回写）已合并 master（commit 8896d20；其 tasks 6/10 已勾选，剩 bucket/key 现场初灌与 5.1/5.2 真机验证）；add-seat-dispatch 已补 Service 与 `SEAT_AGENT_URL`（任务 3.1 勾选），但现场上线任务 4.2-5.5 未完成。

调度代码现状（master，`services/seat-router/src/`）：

- `scheduling/identity-state-store.ts`：Redis 身份状态条目 `IdentityStateEntry { state, pod, generation, updatedAtMs }`，CAS 由 generation 保护；`acquireInflightSlot(identityId, maxConcurrency, ttlMs)` 用 WATCH/MULTI 原子数存活租约并占用，跨 seat-router 副本与连接生效；租约 TTL 缺省 120s。
- `scheduling/dispatch-service.ts`：只注入一个 `SeatAgentClient`（`HttpSeatAgent`，单一静态 `baseUrl`）；占用成功后 CAS 写 busy，条目由 `busyEntry()` 构造为 `{ state: 'busy', pod: this.podId }`，`this.podId` 是 seat-router 进程的 `POD_ID`（`server.ts` 经 Downward API `metadata.name` 注入的是 **seat-router 自己的 Pod 名**，见 `deploy/k8s/seat-router.yaml` POD_ID env）。
- `scheduling/seat-agent-http.ts`：每回合向 `<baseUrl>/v1/identities/:identityId/rounds` 发 POST，无 per-identity/per-pod 目标参数。
- `services/seat-agent/src/server.ts`：rounds 路由先 `registry.get(identityId)`，实例不存在直接 404 `identity_not_found`（约 315-317 行），没有按请求自动 start；`POST /v1/identities/:id/start` 是独立管理端点，当前 seat-router 没有任何 `/start` 调用方（注册身份走 `admin/scheduling-routes.ts` + `identity-service.ts`，只写 PG/Redis），实例 start 是现场带外动作（add-seat-dispatch 4.5）。
- `scheduling/candidate-selector.ts` 规则 9：`state.pod` 非空且不在 `healthyPods()` 集合则排除（`pod_unhealthy`）；`server.ts` 的 `deriveHealthyPods` 从 warm_idle/busy 状态的 distinct `state.pod` 派生——当前派生的是 router Pod 名。
- `capacity/drain-service.ts` 的 `collectPodPending` 按 `state.pod === targetId` 匹配 scope=pod 的排空目标，pending = inflight>0 或 sticky>0 或 busy；超时只落 timeout 事件，不强杀。`capacity/drain-gate.ts` 的 `DrainExclusionSelector` 已实现但零生产引用（complete-capacity-runtime 任务 2.7 接线）。
- `config.ts` 已有 `SLOT_CAPACITY_PODS` 解析（格式 `pod-a:4,pod-b:4`）与 `slotCapacityPods`，但 `deploy/k8s/seat-router.yaml` 尚未注入该变量。

并行 change 的相邻边界：

- harden-agy-runtime（草案）给 seat-agent 加 `AGENT_MAX_INSTANCES`（缺省 4，计数含 starting）、SIGTERM 排空（300s 上限 + 逐实例 stop 约 7s）、`/metrics`、轨迹 mtime 清理。
- harden-dispatch-state-machine（草案）给 **seat-router 副本**加 Redis 心跳键 `seat:sched:pod:<podId>:heartbeat`、对账循环与「死节点 `state.pod` 重置为 reserve/pod=null」；其 pod 语义当前同样建立在 `state.pod` 是 router 副本的现状上。
- add-identity-state-store design D5：单属主 = 部署形态（每池节点一个 Pod + Recreate）+ 派发侧 Redis 租约；明确不做对象存储写锁，损失窗口与 refresh_token 轮换风险如实标注。

## Goals / Non-Goals

Goals：

- M5.1 在两个 worker 上跑出双 seat-agent 副本，身份分布在两节点，调度能跨节点选身份且同会话粘滞不漂。
- 明确并实现「同一 identityId 同一时刻只被一个 seat-agent Pod 持有并服务」的调度层保证，补齐当前单一 Service 随机分摊与属主语义错位两个缺口。
- 节点维护有可执行的排空顺序与 PDB 协调，在途回合不被驱逐打断；Pod 死亡后身份能凭 MinIO 备份在另一节点恢复。
- 版本升级走单 Pod 金丝雀与 48h 回归门，回滚路径是镜像 tag 回退，全程不碰通道一。
- 容量公式、资源初值、磁盘/MinIO 容量规划与多节点可观测维度形成可执行清单。

Non-Goals 与 proposal 一致：MinIO 同步实现、自动扩缩容算法、额度策略、监控栈、通用 PDB 基线、M5.2 的 DaemonSet/自动属主租约、web 页面、任何未经批准的真机写操作。

## Decisions

### D1 工作负载形态对比：M5.1 选反亲和 StatefulSet，DaemonSet 后置 M5.2

| 维度 | 方案 A：DaemonSet | 方案 B：Deployment + 反亲和 | 方案 C：StatefulSet + headless（推荐 M5.1） |
| :-- | :-- | :-- | :-- |
| 每节点实例 | 每个符合 nodeSelector 的节点自动一个 Pod，天然每节点一个 | N 副本 + required podAntiAffinity/topologySpread 硬分散 | 同 B，且每个 Pod 有稳定序号名（seat-agent-0/1） |
| 身份属主寻址 | Pod 名随节点，需 node→pod 解析 | Pod 名含 ReplicaSet 哈希，重建后名字变化，属主映射易失效 | 稳定网络标识 `seat-agent-0.seat-agent-headless.<ns>.svc.cluster.local`，属主映射与 `SLOT_CAPACITY_PODS` 键稳定 |
| 金丝雀 | 需 node label 选组或 maxUnavailable 分批，无原生 partition | 靠 maxUnavailable/maxSurge 与手工分组，难以固定「先一个身份在一个 Pod」 | RollingUpdate `partition`：replicas=2、partition=1 时只滚序号 1，天然单 Pod 金丝雀 |
| 节点扩容 | 加节点即出 Pod（但也会在 master 出 Pod，需 nodeSelector/affinity 或池标签+污点） | 需手工调 replicas 与反亲和容量 | 同 B；扩副本是显式动作，匹配试点 2 节点 |
| 与现状迁移 | 从 Deployment 换 kind，改动大 | kind 不变，模板改动最小 | kind 变更，但镜像/Secret/卷/探针全部复用 |
| 主要风险 | 每节点都跑实例，40 身份规模下实例数随节点线性膨胀；master 调度问题；回写/单属主未经 E1 验证前扩大爆炸半径 | 滚动期 Pod 名变化使静态属主映射与排障关联不稳定 | StatefulSet 滚动语义与 local-path 存储无关（身份卷是 emptyDir，MinIO 是独立 Deployment PVC），无 volumeClaimTemplates 需求，不引入有状态工作负载的磁盘绑定 |

推荐：**M5.1 采用方案 C**（若 apply 评审认为 kind 变更成本不可接受，退路是方案 B + 每 Pod 独立 ClusterIP Service 或用 Pod IP 模板寻址；二选一的裁决记录在 tasks 1.1）。两副本用以下调度约束固定到两个 worker：

- `nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution`：`kubernetes.io/hostname In [cpu-worker-1, cpu-worker-2]`。
- `podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution`：对 `kubernetes.io/hostname` 硬反亲和（同一节点至多一个 seat-agent Pod）。
- `topologySpreadConstraints`：`maxSkew: 1`、`topologyKey: kubernetes.io/hostname`、`whenUnsatisfiable: DoNotSchedule`、labelSelector 对齐 seat-agent，作为反亲和的双保险与扩容时的分布约束。
- 不使用 `podAntiAffinity` 的 preferred 软约束作为唯一手段：试点只有两节点，软约束在资源压力下允许同节点双 Pod，直接破坏「每节点一个执行域」的容量与故障隔离假设。

**M5.2 DaemonSet 门**（全部满足才立 change/评审切换）：

1. add-identity-state-store 的回写损失窗口、preStop 最终回写与单属主假设经 E1/真机漂移演练验证（其 tasks 5.2 勾选）。
2. 池节点扩到 ≥3 且节点清单稳定，出现「加节点即要 seat-agent」的重复运维动作。
3. 节点池标签/污点策略经用户书面批准（见 D2），master 不会被 DaemonSet 覆盖。
4. 属主自动故障转移（D5 的 Redis 租约方案）或等效 node→pod 解析就绪，否则 DaemonSet Pod 名随节点变化会放大属主映射维护成本。

### D2 节点标签与污点：M5.1 不新建标签、不动 master 污点

- 直接用自带标签 `kubernetes.io/hostname` 枚举两个 worker（记忆确认无需专用 label）。nodeAffinity 用 `In` 列表而不是 nodeSelector 单键值，因为 nodeSelector 只能表达一个 hostname 值，无法用一个工作负载选两个节点。
- **不给 master 打池标签、不裁污点**：master 当前无 NoSchedule taint 且集群里有测试 Pod 落 master-3，说明 master 可调度是集群现状；给 master 加污点是集群级策略变更，会影响 jupiter 之外的工作负载，超出本 change 边界。用 nodeAffinity 把 seat-agent 显式排除在 master 之外即可达到目的。
- **不给 worker 打专用标签/污点**：试点两节点用途单一，hostname 枚举最短路径。M5.2 若扩节点，再评审 `seat-pool=true` 标签 + 可选 `seat-pool=dedicated:NoSchedule` 污点（污点需要同时给 seat-agent 加 toleration），该操作属于集群变更，必须单独用户批准并写 runbook；本 change 只在 README/design 预留提案文字，不执行。
- 跨节点 SSH 排障遵守记忆事实：master-1 解析不了 worker 主机名，命令一律用 192.169.33.5/6 IP 或先在 master-1 用 `kubectl get nodes -o wide` 取 NodeName/Pod IP 对照；清单内的 `kubernetes.io/hostname` 是 k8s 标签，不依赖 SSH DNS，不受该问题影响。

### D3 身份所有权现状核对：租约可复用，缺「执行属主 + 亲和路由」

对「现有机制能否保证同一 identityId 不会同时派给两个 agent Pod」的逐项核对：

1. **并发占用槽（已满足并发互斥，不满足 Pod 亲和）**：`acquireInflightSlot` 的计数在 Redis 服务端原子完成，两个 seat-router 副本、两条连接同时抢同一身份的最后一个名额时恰一个成功（WATCH/MULTI 重试）。它保证同一身份的在途回合数不超过该身份 `maxConcurrency`，与 seat-agent 副本数无关。缺口是：槽位只数回合数，不记录回合被路由到哪个 agent Pod；当 `maxConcurrency > 1` 时两个并发回合可能被单一 Service 分别负载到两个 Pod；即使 `maxConcurrency = 1`，连续两个回合也可能因 kube-proxy 轮询落到不同 Pod——后一个 Pod 无实例即 404，或冷启动丢失暖进程/ACP 会话局部性。
2. **状态归属字段（字段存在，语义错位）**：`IdentityStateEntry.pod` 与 CAS generation 已被候选规则 9、capacity pod drain、健康派生消费，但当前写入值是 seat-router 的 `POD_ID`（router 副本名），不是 seat-agent 执行 Pod。后果：scope=pod 的 drain 若填 seat-agent Pod 名，`collectPodPending` 永远匹配不到（状态里是 router 名），排空会误判「无 pending」立即 completed；规则 9 的 healthyPods 派生的是 router 副本集合，永远健康，无法表达 agent Pod 死亡。
3. **agent 实例注册表（Pod 内权威，无跨 Pod 同步）**：seat-agent 的 `InstanceRegistry` 是进程内 Map，实例只在被 start 的 Pod 内存在；rounds 不自动拉起。这意味着多副本下「在哪个 Pod start」就是事实上的属主放置，而当前 start 是带外手工动作，没有任何控制面记录放置结果。
4. **MinIO 同步（存储层，不是锁）**：add-identity-state-store 明确不做跨身份写锁；`mc mirror --overwrite` 是整目录覆盖语义，两个 Pod 同时持有同一身份会互相覆盖回写，refresh_token 轮换撞上时可能丢态。因此单属主必须由调度层 + 运维围栏保证，不能依赖 MinIO。

裁决：**复用 Redis 作为所有权/租约平面，不引入 MinIO 锁**。MinIO 是备份存储不是锁管理器（无锁原语、mc 客户端无租约语义、网络分区下行为未验）；Redis 已是调度状态权威且有 CAS/TTL/WATCH 全套机制。M5.1 先用「静态属主映射 + 亲和路由 + 原子占用槽 + 运维 fencing」闭合（D4/D5），M5.2 再评估 agent 侧 Redis 属主租约自动故障转移。

### D4 M5.1 属主解析与亲和路由（最小侵入方案）

目标语义：每个身份在配置中有确定的执行属主 seat-agent Pod（`ownerPod`，值为 StatefulSet 稳定名 `seat-agent-0/1`）；seat-router 把该身份的全部回合发往属主的稳定基址；状态条目的 `pod` 字段写属主名。

建议实现形态（apply 期可在不改变外部行为的前提下调整函数边界）：

- 新增配置 `SEAT_AGENT_OWNER_MAP`（可选，格式 `identityId:podName,identityId:podName`，复用 `SLOT_CAPACITY_PODS` 的严格解析风格：非法条目 ConfigError、不回显值）与 `SEAT_AGENT_POD_URL_TEMPLATE`（可选，如 `http://{pod}.seat-agent-headless.<NAMESPACE>.svc.cluster.local:8790`，占位符仅允许 `{pod}`）。
- 新增 `SeatAgentDirectory`：输入 identityId，输出 `{ podName, baseUrl }`。解析顺序区分两态：属主映射命中 → 用模板拼每 Pod 基址；映射整体未配置 → 仅当 seat-agent 副本数为 1 时回退现有单一 `SEAT_AGENT_URL` 与「不区分属主」旧行为（单节点兼容回退，保证已验收路径不被破坏；多副本部署下未配置完整属主映射 MUST NOT 进入多节点模式，由部署/启动校验拒绝该组合，避免随机分摊回归）；映射已配置但某身份缺条目 → fail closed，抛 `model_dispatch_unavailable` 类 503 不发起 agent 调用（不随机选 Pod、不回退轮询），并记 `dispatch_unavailable` 事件 details `reason=owner_unresolved`（事件 reason 词汇在 apply 期与既有 `CANDIDATE_EXCLUSION_REASONS`/事件 kind 核对，不私造契约码）。
- `HttpSeatAgent` 支持按回合覆盖 baseUrl（工厂 `forTarget(podName)` 或 dispatch 入参带 target，二选一，apply 期以改动最小为准）；`DispatchService` 在占用成功后 CAS busy 写 `{ state: 'busy', pod: ownerPod }`，不再注入 router `podId` 作为执行归属。注意 `DispatchService` 构造参数 `podId` 被 harden-dispatch-state-machine 的心跳/对账设计并行使用，合并时保留 router 心跳所需的 router Pod 标识（可改名 `routerPodId` 或由独立心跳模块自持），执行属主另走 directory，避免两个平面共用一个字段（见 D11）。
- 身份放置与 start：M5.1 试点身份数小（首批 ≥1，规模 40 以内），放置表由运维在上线评审时确定（建议按身份奇偶或显式分组均匀分到两 Pod，并与 `AGENT_MAX_INSTANCES=4` 的活跃实例上限协调——注意 40 身份不等于 40 个同时 warm 实例，激活顺序遵循 add-capacity-control ADR-009：先填已有身份并发余量，再激活储备）。start 动作继续走带外管理端点，但必须 **port-forward/exec 到指定属主 Pod** 调 `POST /v1/identities/:id/start`（或经 apply 期新增的 router 管理面代理，若选代理方案需在 tasks 2.5 补设计与鉴权，默认不做）。可选增强：seat-agent 支持 `AGENT_BOOTSTRAP_IDENTITIES`（逗号分隔身份清单）在启动后对本地注册表执行幂等 start，使 Pod 重建后自动恢复实例；该变量是 seat-agent 仅有的新增配置面，若 harden-agy-runtime 合并窗口不允许同改，则降级为 runbook 手工 start 并在 tasks 标注。
- 健康判定：M5.1 不新建 k8s RBAC 健康源。属主 Pod 不可达时 `HttpSeatAgent` 返回 `seat_agent_unreachable`（既有 retryable upstream_error 分类），由 FaultHandler 与重试/拒绝路径兜底；planned 维护走 D7 排空；unplanned 节点死亡的状态重置与 harden-dispatch-state-machine 的死节点对账衔接，但该对账的健康集合在其 change 中是 router 心跳，**执行 Pod 健康在 M5.1 以「请求实际可达性 + 运维 kubectl 核对」为准**，不把规则 9 当成已覆盖 agent 健康（design 与 README 如实标注该边界，M5.2 再评估 k8s API/endpoints 权威源，对应 harden-dispatch-state-machine Open Question Q2）。

### D5 脑裂防护、Pod 漂移恢复与 refresh_token 丢态规程

M5.1 不做自动 fencing，靠顺序与规程：

1. **Planned 切换（维护/滚动/手动迁移身份）**：严格按 D7 顺序，capacity drain 先在调度面排除 → 在途归零 → SIGTERM 排空 + sidecar `push-final` → 旧 Pod 终止确认 → 新 Pod init 拉取后 start。旧 Pod 优雅退出是 fencing 主保证。
2. **Unplanned 节点故障**：节点 NotReady 后 k8s 默认不会立即删 Pod（pod-eviction-timeout 与节点控制器策略，现代版本通常等节点恢复或人工 `kubectl delete pod`/`kubectl drain --force`）。**强制删除 Pod 不等于旧节点上的 agy 进程已死**：网络分区/节点宕机场景旧进程可能仍在运行并继续用 refresh_token。规程要求：在另一节点启动同一身份前，运维 MUST 经 SSH/带外确认旧节点不可达或旧容器已停（`ssh 192.169.33.5 "sudo crictl ps | grep seat-agent"` 或节点恢复后核对），无法确认时按脑裂疑似处理：先在 GE/凭据侧作废或轮换该身份 refresh_token（用户操作、凭据不经手平台），再在新 Pod 用 MinIO 最新前缀 + 必要时重新初灌恢复。
3. **MinIO 损失窗口（沿用 identity-state-store D4，不缩小也不隐瞒）**：周期回写缺省 60s + preStop 一次；崩溃落在窗口内时最近变更丢失，若 refresh_token 轮换恰好落窗，该身份授权态失效。多节点不改变该窗口，但切换动作会增加「旧 Pod 最后一次成功回写时间」这一检查点：切换前应核对 sidecar 日志最后 push 成功时间与 MinIO 中对象更新时间，必要时在旧 Pod 存活时手动触发一次回写（或等待一个间隔）再杀。
4. **禁止双活写入**：任何时候不得为「加快恢复」在两个 Pod 同时 start 同一 identityId 做热备；整目录 `mc mirror --overwrite` 无冲突合并，双写的结果是后写覆盖先写且不可恢复。热备/属主租约自动切换是 M5.2 课题。
5. **漂移恢复验收口径**：删 Pod（同节点重建）与删 Pod 后调度到另一 worker（模拟节点故障：`kubectl cordon` 原节点后删 Pod）两种都要在真机验证；新 Pod 首次启动时 init 从 MinIO 拉全量前缀，身份 start 后跑一轮真实流式回合 + 多轮（验证会话/轨迹延续），结论回填 identity-state-store 5.2 与本 change 4.3。

### D6 容量公式：实例槽、身份并发与 SLOT_CAPACITY_PODS 对齐

三条容量轴必须分开表述，避免重蹈「一个数字混合三种容量」（add-capacity-control Why 节）：

- **Pod 实例槽（本 change 主口径）**：每个 seat-agent Pod 的身份实例数受 harden-agy-runtime `AGENT_MAX_INSTANCES`（缺省 4，计数含 starting、不含 stopped）限制。池身份实例容量 `C_instance = N × AGENT_MAX_INSTANCES`，M5.1 N=2 → 8。达到上限的 start 得 503 `instance_limit_reached`。
- **槽位声明（容量视图）**：`SLOT_CAPACITY_PODS` 是 seat-router 侧静态声明的「每 Pod 槽位数」，capacity 的 `StaticSlotCapacitySource` 据此算 `jupiter_slot_capacity` 与 `max_total_slots` 守卫。M5.1 模板 MUST 注入 `seat-agent-0:4,seat-agent-1:4`（若采用 Deployment 方案 B，键改为实际稳定的每 Pod 标识并在 README 说明其随重建变化的局限；这也是推荐 StatefulSet 的原因之一）。该值是**声明值**，必须与 seat-agent 实际 `AGENT_MAX_INSTANCES` 一致；两个变量在同一部署评审中核对，README 占位符清单加 `<AGENT_MAX_INSTANCES>` 与 `<SLOT_CAPACITY_PODS>` 对应关系。
- **身份并发槽（调度租约）**：每个身份 PG 记录的 `maxConcurrency` 决定该身份同时在途回合数，由 Redis `acquireInflightSlot` 全局执行；一个身份的多个并发回合都落在其唯一属主 Pod 内，消耗该 Pod 的进程/CPU/内存资源，但不占用额外「实例槽」（实例数按 identityId 计 1）。

40 身份目标下的解释：8 个实例槽不要求 40 身份同时 warm。按 ADR-009 扩容顺序，先提高单身份并发利用，再逐步激活储备身份（warm/cold 策略归 add-seat-pool-scheduling/capacity），实例槽是「同时运行的 agy 身份进程上限」，不是登记身份上限。E4 压测前 `AGENT_MAX_INSTANCES=4` 与 resources（limits 1 CPU/1Gi 是 agent + 全部 agy 子进程合计）都是保守初值；40 身份长跑观察项见 D10 与 tasks 4.6，校准结论回写 capacity 的 E4 材料，不在本 change 改自动算法。

### D7 节点维护排空时序与 PDB 协调

完整顺序（以维护 cpu-worker-1 上的 seat-agent-0 为例；命令是 runbook 草案，真机执行在 tasks 4.4 且需用户批准）：

1. **冻结放置**：`kubectl cordon cpu-worker-1`（防止其他 Pod 再调度上来；对 StatefulSet 已存在 Pod 无影响）。
2. **调度面排空**：`POST /admin/v1/capacity/drain`，`{scope:"pod", targetId:"seat-agent-0", reason:"node maintenance"}`（complete-capacity-runtime 端点；依赖其 DrainExclusionSelector 接线任务 2.7 已合并部署）。系统把 `state.pod=seat-agent-0` 的身份并入排除集合，新回合不进入；粘滞命中这些身份的请求按既有语义返回无可用身份并保留绑定、不迁移（complete-capacity-runtime D4.4）。
3. **等待在途收尾**：轮询 `GET /admin/v1/capacity/drain` 与 seat-agent `/metrics`/在途登记，直到 `evaluatePodDrain` 判定 pending=0 → drain completed。长工具回合受 agy-shell `AGY_SHELL_TOOL_PENDING_TTL_MS`（缺省 600s）与回合超时约束；capacity drain 自身超时只落 timeout 与 pending 清单、告警，**不强杀**。
4. **驱逐/删除**：`kubectl drain cpu-worker-1 --ignore-daemonsets --delete-emptydir-data`（或仅 `kubectl delete pod seat-agent-0` 做单 Pod 演练）。PDB `maxUnavailable: 1` 保证两副本中至多一个被自愿驱逐；节点上若还有其他受 PDB 约束的 Pod，drain 可能阻塞，需按提示逐个处理。
5. **进程排空与最终回写（kubelet 侧自动）**：preStop `sleep 10` 与 endpoint 摘流并行；SIGTERM 经 tini 到 node，harden-agy-runtime 排空编排拒新回合 → 等在途至 `AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS=300000` → 并行 stop 全部实例（SIGTERM 5s + SIGKILL 2s 预算，约 7s）；identity-state-store 的 sidecar/preStop 执行 `push-final` 把身份目录最终回写 MinIO。预算核对：10 + 300 + 7 = 317s < `terminationGracePeriodSeconds: 360`，留约 43s。跨组件注意：多容器 Pod 的 preStop/SIGTERM 顺序与 sidecar 退出协调在 k8s 实现上不保证严格先后，apply 期集成测试/真机演练 MUST 验证「最终回写在容器被杀前完成」；若 mc mirror 全量扫描在大目录下逼近预算，优先调大 grace 与 drain timeout（同步改 README 公式），不得删掉 final push。
6. **重建与恢复**：StatefulSet 在可用节点重建同名 `seat-agent-0`（节点维护场景 uncordon 前若原节点不可调度，Pod 保持 Pending 直到有可用节点——两节点维护要逐个做，不能同时 drain 两台）；initContainer `pull` 从 MinIO 拉取，空目录/空 bucket 语义按 identity-state-store spec；Pod Ready 后按 D4 恢复身份实例（bootstrap 自动或手工 start）。
7. **验证与解封**：`/healthz` healthy 数、一轮非流式 + 流式真实回合、粘滞同会话多轮、日志关联；完成后 `kubectl uncordon cpu-worker-1`。
8. **PDB 特例**：新增 `PodDisruptionBudget`（selector 对齐 seat-agent，`maxUnavailable: 1`）。它只约束 **自愿中断**（eviction API、节点 drain），不防节点宕机；与 harden-delivery-baseline 未来的通用 PDB 关系是「池化特例先行」，通用基线落地后若模板重复，归档期再合并，不在本 change 改其他组件 PDB。

### D8 滚动升级、agy 金丝雀 48h 门与回滚

- **镜像分发不变**：agy 发布物内置于 seat-agent 镜像（Dockerfile `agy-install` 阶段，`AGY_VERSION`/`AGY_SHA256` ARG，构建期 sha256 强校验 + 镜像内 `/opt/agy/receipt.json` 解包后二进制摘要），升级 agy = 改 ARG → `deploy/scripts/buildx-push.sh` 构建推送 git-sha 不可变 tag（禁 latest，同 tag 重推 kubelet IfNotPresent 不会重拉，记忆已实锤）。
- **seat-agent 自身配置/模板滚动**：StatefulSet `updateStrategy.rollingUpdate.partition`。两副本下首次发版设 partition=1：只有序号 ≥1 的 Pod（seat-agent-1）滚动；把至少一个金丝雀身份的属主映射固定到 seat-agent-1（`SEAT_AGENT_OWNER_MAP` 中该身份指向 seat-agent-1，并在该 Pod start），其余身份留在 seat-agent-0 旧版。
- **48h 回归门（Virgo 生产设计篇金丝雀策略 + 验收 #18）**：金丝雀 Pod 观察至少 48 小时，检查单：非流式与流式回合各若干、客户端取消一次、同会话多轮与历史回放、`/metrics` 七类信号（启动失败/健康失败/回合耗时/取消/MCP 超时/用量缺失/RSS）无异常突增、轨迹库 `.db` 正常增长且 mtime 清理生效、无条款类 403（试点零条款 403 是准入硬指标）、MinIO 回写无持续失败、Pod 无异常重启/OOM。观察结论与指标截图/数据回填验证报告；烧额度动作需用户批准。
- **全量**：48h 通过且用户确认后 partition 调为 0（或删 partition 字段走默认全滚），按 D7 的单 Pod 节奏逐副本滚动（maxUnavailable 语义在 StatefulSet 滚动与 PDB 双重约束下保持一次一个），每滚一个 Pod 重复最小冒烟。
- **回滚**：`kubectl set image statefulset/seat-agent seat-agent=<上一 git-sha tag>`（或 `kubectl rollout undo`，但变更历史可能含模板多次修改，优先显式 tag）；金丝雀阶段直接把 partition 保持/调回使序号 1 回退，并把金丝雀身份属主临时指回旧 Pod 上已运行的身份（或在旧 Pod 重新 start）。回滚不涉及通道一 assistant-adapter 链路。若新版 agy 改写了身份目录/轨迹库格式导致旧版不兼容，runbook 必须给出 MinIO 前缀恢复点（用 mc 把某身份前缀回拷到指定时间点——注意 identity-state-store 未开 bucket 版本化，M5.1 的回滚点依赖运维在升级前手动 `mc mirror` 一份前缀快照，该手工步骤列入 tasks 3.4；bucket 版本化是 identity-state-store 登记的后续加固）。

### D9 网络与可观测维度

- **Service 分工**：保留现有 ClusterIP `seat-agent`（selector 全量，供集群内通用访问、Prometheus 抓取入口与回滚期兼容），新增 headless Service `seat-agent-headless`（`clusterIP: None`，同名 selector），仅用于稳定每 Pod DNS（`seat-agent-0.seat-agent-headless.<ns>.svc.cluster.local`）。NetworkPolicy 按 Pod selector 放行，与 Service 数量无关：`allow-seat-router-to-seat-agent` 维持仅 seat-router 命名空间 Pod 到 8790；headless 不新增入站规则。MinIO 9000 的 seat-agent egress/ingress 策略随 add-identity-state-store 的 minio.yaml 与 NP 交付，本 change 只在评审时核对多副本后该策略仍按 podSelector 生效（不是按单 Pod 名）。
- **指标维度**：harden-agy-runtime 的 seat-agent `/metrics` 是 Pod 内聚合输出（含各 agy-shell 实例快照），本身不含 node 标签；Prometheus 基于 kubernetes_sd 的 pod role 抓取时用 `__meta_kubernetes_pod_node_name` 与 `pod` 标签补 node/pod 维度（抓取配置/ServiceMonitor 归 add-observability-stack；该 change 未落地前用 port-forward/`kubectl exec` 手工抓取验证）。要求：同一名指标在两 Pod 可区分来源，容量 gauge `jupiter_slot_capacity{pod="seat-agent-0"}` 的 pod 标签与 `SLOT_CAPACITY_PODS` 键同名（complete-capacity-runtime 已按 pod 标签设计）。
- **日志关联**：seat-agent 经 Downward API 注入 `AGENT_POD_NAME`（metadata.name）与 `NODE_NAME`（spec.nodeName），结构化日志每行带 `identityId`（有身份上下文时）、`roundId`/`correlationId`、`ownerPod`、`node`；seat-router 日志已有 correlation_id，跨组件用它串联。令牌、ADC、完整提示词不入日志（沿用既有脱敏纪律）。
- **看板/告警边界**：按 node/pod 区分的 Grafana 看板、4 类告警与抓取栈部署是 add-observability-stack 的范围（该 change 已立项完整四工件）；本 change 的 spec 只冻结「指标可区分、日志可关联」的可采集性要求与部署 env，不代建看板、不定义告警规则。

### D10 资源、磁盘与 MinIO 容量规划

- **计算超分**：worker 72C/125Gi，两节点；seat-agent 单 Pod 保守 limits 1 CPU/1Gi（agent + 最多 4 个 agy 子进程合计 cgroup 上限），requests 200m/256Mi。两 Pod 的 requests 总和远低于可分配资源，调度无压力；风险在 limits 偏紧导致 4 身份并发时 CPU 节流或 OOM（harden-agy-runtime 把 limits 校准列为真机项）。M5.1 不预先调高，40 身份观察期记录 CPU 节流（container_cpu_cfs_throttled）、RSS（`jupiter_agy_process_rss_bytes`）、OOMKilled 与响应延迟，tasks 4.6 产出 requests/limits 校准建议，经用户批准后改模板。超分纪律：requests 之和必须小于节点可分配（保证调度与质量等级），limits 可超卖但以观察数据为准。
- **身份目录与轨迹库磁盘**：identity-state-store 后身份卷是 emptyDir（节点本地，Pod 删除即清，备份在 MinIO）；轨迹库路径在 harden-agy-runtime #16/E1 前未确认（可能在 `$HOME/.gemini/antigravity-cli/conversations`，而根文件系统只读，模板已预留「agy 可能在挂载外写盘」警告）。M5.1 必须在 E1 现场确认：若轨迹落在身份根 `/data/identities/<id>/` 下，则随 emptyDir + MinIO 镜像（60s 窗口）保护；若落在 HOME，则给 seat-agent 增加独立 emptyDir 挂到 HOME 或 conversations 目录，并依赖 14 天 mtime 清理（`AGY_SHELL_TRAJECTORY_RETENTION_DAYS`）控制增长。节点磁盘容量（`df -h /var/lib/containerd` 与 kubelet 根分区）是 tasks 0.7 的只读事实采集项，当前记忆未记录 worker 磁盘大小，不能编造数字。
- **MinIO PVC**：local-path WaitForFirstConsumer，PVC 实际绑定到 MinIO Pod 首次调度的节点；add-identity-state-store 的 minio.yaml 任务 2.1 未给节点选择，本 change 建议（跨 change 协调项，不直接改其文件）给 MinIO 加 nodeAffinity 固定到 cpu-worker-1（或两 worker 中磁盘余量较大者，以 0.7 事实为准），避免 MinIO 落 master 且与 seat-agent 争用同一 worker 磁盘时可预期。容量估算公式：`MinIO 容量 ≥ 单身份目录实测体积（E1 取样）× 40 × 版本/冗余系数（v1 无版本化、单副本，系数建议 1.5-2 留余量）+ 轨迹库 14 天增量`；在 E1 取样前模板用 `<MINIO_PVC_STORAGE>` 占位（建议起草值 20Gi，明确标注是待 E1 校准的草案而非结论）。local-path 不支持在线扩容与多节点共享，MinIO 单点故障期 seat-agent 仍可用本地 emptyDir 工作集继续跑（回写失败只记日志，identity-state-store 语义），但 Pod 漂移恢复依赖 MinIO，故 MinIO 恢复（PVC 备份/节点磁盘）要进 runbook；MinIO 备份策略本身归 identity-state-store 后续加固。

### D11 里程碑与阻塞链

- **M5.0（前置，不在本 change 执行）**：add-seat-dispatch 4.2-5.5 完成单节点真实闭环；E1 三项（容器内登录、20 身份/100 交错隔离、代理生效）有书面结论；add-identity-state-store 合并部署且单节点漂移恢复验证（其 5.1/5.2）；harden-agy-runtime 上限/排空/指标合并；complete-capacity-runtime 排空选择器接线合并。
- **M5.1（本 change 主体，两节点高可用试点）**：StatefulSet 两副本反亲和；静态属主映射 + 亲和路由 + `state.pod` 语义修正；`SLOT_CAPACITY_PODS` 对齐；PDB 与 drain 时序；headless Service 与可观测维度；两节点真机验收（分布/粘滞/漂移/drain/金丝雀回滚/规模观察）。目标支撑 40 身份/约 100 员工长跑。
- **M5.2（后置门，另立 change 评审）**：DaemonSet 化与池标签/污点策略；Redis 属主租约 + agent 心跳的自动故障转移（替代人工 fencing）；agent 启动引导/自注册；MinIO 版本化/低权用户/TLS（identity-state-store 遗留）；E4/E7 阈值后的自动扩缩容（capacity 自动组）；监控栈看板落地（observability-stack）。

阻塞链（顺序敏感）：用户立项批准 → add-seat-dispatch 现场首轮闭环 + E1 → identity-state-store 合并部署 → harden-agy-runtime/complete-capacity-runtime/harden-dispatch-state-machine 并行草案按 D12 串行合并 → 本 change apply（模板与 seat-router 属主环）→ 两节点真机验收 → 48h 金丝雀 → 40 身份观察。任何一环未过，tasks 4.x 保持 BLOCKED。

### D12 合并顺序与文件归属

本 change 与三个在途 change 存在同文件/同语义交集，apply 期 MUST 串行：

1. `deploy/k8s/seat-agent.yaml` 与 `deploy/k8s/README.md`：add-seat-dispatch（现场占位/Service）、add-identity-state-store（emptyDir/init/sidecar/MinIO env）、harden-agy-runtime（宽限注释/env）都在改。建议合并顺序：identity-state-store 模板重构先入 → harden-agy-runtime 注释/env 再 rebase → 本 change 的 StatefulSet/反亲和/PDB/Downward env 最后rebase，保留全部占位符与注释。
2. `services/seat-router/src/server.ts` 装配段、`scheduling/dispatch-service.ts`、`config.ts`：add-seat-dispatch 已改（已在 master），complete-capacity-runtime（selector 包装、capacity metrics、开关）与 harden-dispatch-state-machine（心跳、对账、租约续期、POD_ID 语义）在草案。本 change 的 directory/属主参数 MUST 在它们合并后 rebase：`state.pod` 语义从 router Pod 切换为 agent owner 时，同步修改 harden-dispatch-state-machine 死节点重置的健康集合来源（router 心跳不再能判定 agent owner 死亡，M5.1 该对账对 agent owner 条目的处置应保守：仅在零 inflight 且属主连续不可达/运维确认时重置，或在 M5.1 直接复用其机制但接受「健康集合暂只覆盖 router」的已知边界并在 spec/runbook 标注），并保证 complete-capacity-runtime 的 `collectPodPending` 按新语义（agent owner 名）工作。
3. 契约：不新增指标名/错误码；若 apply 期必须新增 Redis 属主键（M5.2 可能性大，M5.1 静态映射不需要），先改 `shared/contracts` 并跑工件生成与一致性测试。
4. 每个合并节点独立跑相关服务 `vitest run` + `tsc --noEmit` 与全部相关 change 的 `openspec validate --strict`；worktree 纪律按用户全局 AGENTS.md（立项评审已通过，可建 `.worktrees/add-pool-multinode`；绝不 git push）。

## Risks / Trade-offs

- **静态属主映射的运维负担与人为错配**：40 身份下映射表靠人工维护，错配会让回合打到错误 Pod（404）或双活。缓解：配置严格解析 + 启动日志打印映射摘要（不含令牌）+ 调度前 fail closed + tasks 2.4 的错配单测；M5.2 自动属主租约替代。
- **`state.pod` 语义切换影响并行 change**：complete-capacity-runtime 的 pod drain 与 harden-dispatch-state-machine 的死节点重置都消费该字段，切换期可能误判。缓解：D12 串行合并 + 集成测试覆盖「drain target=agent pod 名匹配」「router 心跳与 owner 字段分离」；未完成协调前不进入真机 drain 验收（4.4 BLOCKED）。
- **脑裂与 refresh_token 丢态**：unplanned 节点故障下强制删 Pod 不保证旧进程停止，MinIO 无锁无版本。缓解：D5 fencing 规程、升级前手动前缀快照、重新初灌 runbook、风险书面告知用户；不承诺强一致。
- **StatefulSet 被误读为「有状态服务」**：其 volumeClaimTemplates 为空，身份态在 emptyDir + MinIO，StatefulSet 只提供稳定网络标识。缓解：模板注释与 README 显式说明，避免运维误加 PVC/备份策略。
- **两节点无法同时维护**：PDB maxUnavailable=1 + 硬反亲和意味着 drain 一台时另一台必须有资源承接全部两副本？实际被 drain 节点上的一个 Pod 被驱逐后，硬反亲和要求新 Pod 只能调度到另一 worker，而另一 worker 已有一个 seat-agent Pod——硬反亲和会阻止同节点第二个 Pod，导致替代 Pod Pending。这是有意的安全语义：**一次只维护一个节点，且维护期间 seat-agent 容量降为 1 副本**；若要求维护期仍两副本，需要第三个节点或临时放宽反亲和（会牺牲隔离）。M5.1 明确接受「维护窗口内容量降级到 1，在途由排空保护、新调度靠剩余 Pod 与身份级排队/503 Retry-After」，并在 runbook 写明；三节点是 M5.2 提升维护可用性的路径。
- **资源初值偏紧**：1 CPU/1Gi 上限对 4 个 agy 子进程可能节流/OOM。缓解：保守初值 + 48h/40 身份观察 + 校准任务；OOM 时 Pod 重建由 MinIO 恢复，但仍属真机风险。
- **local-path/MinIO 单点**：MinIO PVC 绑单节点，节点磁盘故障影响漂移恢复。缓解：容量规划与节点固定建议、升级前快照、MinIO 恢复 runbook；高可用 MinIO 不在试点范围。
- **48h 门拖长试点排期**：金丝雀消耗真实坐席额度且需用户配合观察。缓解：门本身就是 Virgo 准入要求（验收 #18），任务全部标 BLOCKED-ON-用户批准，烧额度时机由用户掌握；技术演练（取消/drain/杀 Pod）可与 add-seat-dispatch 现场轮次合并减少重复登录。
- **并行草案未合并导致任务返工**：四个 change 同改调度/部署面。缓解：本 change 只在目录内立项，任务显式标注依赖与 rebase 点，不提前改代码。

## Migration Plan

M5.1 无数据库 schema 变更、无不可逆操作：

1. 前置 change 按 M5.0 顺序合并部署（各自有回滚路径）。
2. 部署面：渲染新 seat-agent 模板（StatefulSet 名保持 `seat-agent`，Service 兼容；若从旧 Deployment 切换，先 `kubectl delete deployment seat-agent`（其身份卷在旧 hostPath/新 emptyDir 模式下均无集群外状态损失，权威备份在 MinIO）再 apply StatefulSet；该删除属真机写操作，列入 tasks 4.1 并需批准）。
3. 配置面：seat-router ConfigMap 增 `SEAT_AGENT_OWNER_MAP`、`SEAT_AGENT_POD_URL_TEMPLATE`、`SLOT_CAPACITY_PODS` 与 `POD_ID` 语义保留；滚动 seat-router。
4. 数据面：身份按属主表在指定 Pod start；MinIO 已有初灌前缀（identity-state-store 前置）。
5. 回滚：seat-router 配置清空新增键即回退单一 `SEAT_AGENT_URL` 模式（但多 Pod 下该模式会重现随机分摊，故回滚应同时把 seat-agent 缩为 1 副本或回退模板到单副本 Deployment）；镜像回退用不可变 tag；无 DB 回滚需求。
6. 归档走 openspec-archive-change，规格合入 `openspec/specs/pool-cluster-scaling/`；README 验证状态节按真机结论更新，未实测项保持标注。

## Open Questions

- M5.1 工作负载最终选 StatefulSet（D1 推荐）还是 Deployment + 每 Pod Service：apply 评审结合现场对 kind 变更的接受度裁决，tasks 1.1 留了二选一记录点。
- 属主映射是否需要 seat-router 管理面代理 start/放置 API（M5.1 默认 ConfigMap + 带外 start）：若现场手工 port-forward 成本过高，提前到 M5.1 则需补鉴权与审计设计，并与 complete-console-operations 的控制台放置页协调。
- `state.pod` 语义切换与 harden-dispatch-state-machine 心跳/对账的具体合并形态：字段拆分（routerPodId/ownerPod）还是复用单字段 + 双健康源，待该 change 评审与合并顺序确定后在 apply 期定。
- MinIO PVC 容量起草值（建议 20Gi）与是否固定 cpu-worker-1：待 tasks 0.7 只读磁盘事实与 E1 单身份体积取样后填实。
- 维护窗口「容量降为 1 副本」是否可接受，还是 M5.1 就要求三 worker（现网仅两 worker，新增节点属集群扩容，超出本 change）：需用户在立项评审确认。
- 轨迹库是否落在身份根目录（#16/E1）：决定是否需要额外 HOME emptyDir 挂载，E1 前不预先改模板。
