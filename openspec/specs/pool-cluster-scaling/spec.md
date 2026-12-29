# pool-cluster-scaling Specification

## Purpose
定义 Jupiter 坐席池从单池节点试点扩展到九江两 worker 节点、多 seat-agent 副本的集群化形态（M5.1）的行为契约：池节点反亲和分布与主节点排除、跨节点身份唯一属主与亲和路由、Pod 漂移后依赖集群共享存储的状态恢复与双写防护、节点维护按安全顺序排空且不中断在途回合、每节点实例上限与池容量公式对齐、单 Pod 金丝雀与 48 小时回归门及不可变 tag 回滚、多节点 pod/node 维度可观测与网络边界。DaemonSet 化、自动属主租约与自动扩缩容不在本规格范围。

## Requirements

### Requirement: 池节点反亲和分布与主节点排除

seat-agent 多副本工作负载 SHALL 以硬节点反亲和与拓扑分布约束保证同一时刻每个池节点至多运行一个副本。M5.1 副本数 MUST 固定为 2，并经 `requiredDuringScheduling` 的 `podAntiAffinity`（拓扑键 `kubernetes.io/hostname`）与 `topologySpreadConstraints`（maxSkew=1、whenUnsatisfiable=DoNotSchedule）把两个 Pod 分散到两个池 worker 节点（M5.1 为 cpu-worker-1/2，具体节点清单以 tasks 与部署 README 为准）。节点选择 SHALL 用 nodeAffinity 枚举自带标签 `kubernetes.io/hostname`，MUST NOT 依赖尚未创建的专用池标签；seat-agent Pod MUST NOT 被调度到 master 节点。在专用池标签与污点经用户批准前，系统 MUST NOT 自动给 master 或 worker 打标签或污点。

#### Scenario: 两副本分散到两个 worker

- **WHEN** 渲染并应用两副本 seat-agent 模板，且 cpu-worker-1 与 cpu-worker-2 均可调度
- **THEN** 两个 Pod 均 Ready，`kubectl get pod -o wide` 显示二者分属 cpu-worker-1 与 cpu-worker-2，同一节点不存在第二个 seat-agent 副本

#### Scenario: master 节点被排除

- **WHEN** 检查任一 seat-agent Pod 的 nodeName 与模板节点选择规则
- **THEN** Pod 只落在两个 worker，master-1/2/3 无 seat-agent Pod，且模板不含自动打标签或污点的 Job/脚本

#### Scenario: 单节点故障后的分布约束

- **WHEN** cpu-worker-1 故障，其上 seat-agent Pod 被删除或驱逐
- **THEN** 替代 Pod 仅在 cpu-worker-2 有容量且满足反亲和时调度，否则保持 Pending 并给出调度事件，MUST NOT 与现存副本挤在同一节点

#### Scenario: 分布规则可审计

- **WHEN** 审查部署模板与 README
- **THEN** nodeAffinity、硬反亲和、topologySpread 三段规则与「M5.1 两节点、DaemonSet 待 M5.2 门」的注释可查，副本数与容量公式、PDB 配置互相一致

### Requirement: 跨节点身份唯一属主与亲和路由

系统 SHALL 保证同一 identityId 的回合在任一时刻只被派给一个 seat-agent 执行属主 Pod。调度层 MUST 以 Redis 原子占用槽（跨全部 seat-router 副本全局生效）限制同一身份的在途回合数，并把每个回合定向到执行属主 Pod 的稳定基址，MUST NOT 经单一 ClusterIP 在多副本间随机分摊。执行属主 MUST 记录在身份状态 `pod` 字段（语义为 seat-agent Pod 名），seat-router 自身 POD_ID MUST NOT 写入该字段。属主解析 SHALL 区分两态：`SEAT_AGENT_OWNER_MAP` 整体未配置=单节点兼容回退，仅限副本数为 1，多副本未配完整映射 MUST NOT 进入多节点模式；映射已配置但身份缺条目或属主不可达=MUST fail closed 返回可重试 503 且不发起 agent 调用，MUST NOT 改派造成双活。

#### Scenario: 跨副本并发抢槽唯一

- **WHEN** 两个 seat-router 副本同时向同一身份派发回合，且该身份仅剩一个并发名额
- **THEN** 恰一个请求占用成功并发起 seat-agent 调用，另一个返回无可用身份错误且不调用任何 agent Pod

#### Scenario: 回合定向到属主 Pod

- **WHEN** 身份 identity-a 的属主解析为 seat-agent-0，一个派发回合占用成功
- **THEN** HTTP 请求发往 seat-agent-0 的稳定每 Pod 基址，Redis 状态 busy 条目的 `pod` 等于 seat-agent-0，不出现对 seat-agent-1 的回合调用

#### Scenario: 属主映射整体未配置时单节点兼容回退

- **WHEN** `SEAT_AGENT_OWNER_MAP` 整体未配置且 seat-agent 副本数为 1
- **THEN** 回退单一 `SEAT_AGENT_URL` 与不区分属主的既有单节点行为，已验收派发路径不被破坏；该回退仅限 replicas=1，多副本下映射未配置的组合被部署/启动校验拒绝，不进入多节点模式

#### Scenario: 映射缺条目或属主不可达时 fail closed

- **WHEN** `SEAT_AGENT_OWNER_MAP` 已配置但请求身份缺条目，或属主 Pod 不在就绪端点
- **THEN** seat-router 返回 503 `model_dispatch_unavailable` 与 Retry-After 且不发起 agent 调用，不随机选择其他 seat-agent Pod，也不产生跨 Pod 的同一身份双进程

#### Scenario: 归属字段语义为执行 Pod

- **WHEN** 任一 seat-router 副本完成一次派发并写入或更新身份状态
- **THEN** Redis 状态的 `pod` 值是解析出的 seat-agent 属主名而非该 router 副本名，capacity 的 scope=pod 排空可按该名匹配到身份

### Requirement: Pod 漂移状态恢复与双写防护

seat-agent Pod 漂移或重建时，系统 SHALL 依赖 identity-state-store 的备份恢复链：新 Pod 的 initContainer MUST 先从 MinIO 拉取该身份前缀到 emptyDir 工作集，拉取失败时 Pod MUST fail-fast 不启动主容器；主容器启动后身份实例 MUST 经显式 start（M5.1 为运维按属主表调用，或经批准的启动引导清单）恢复。同一身份在旧属主 Pod 未确认终止、最终回写未完成前 MUST NOT 在新 Pod 启动，防止两个 Pod 并发回写同一身份前缀。当崩溃落在回写间隔内导致 refresh_token 轮换丢态时，运维规程 SHALL 要求按重新初灌处理并先停用或冻结该身份直至恢复，MUST NOT 把该风险表述为已被强一致解决。

#### Scenario: 杀 Pod 后跨节点恢复

- **WHEN** seat-agent Pod 被删除并在另一 worker 重建，initContainer 从 MinIO 拉取成功，运维在新 Pod 重新 start 该身份
- **THEN** 授权态完整可用，随后真实流式回合成功，无需用户重新灌入凭据

#### Scenario: 拉取失败不携带空工作集服务

- **WHEN** MinIO 不可达或身份前缀拉取持续失败
- **THEN** Pod 停留在 Init 失败与重试状态，seat-agent 主容器不启动，不接收任何回合流量

#### Scenario: 旧 Pod 未终止不启动双活

- **WHEN** 节点失联且旧 seat-agent 进程可能仍在运行，运维尝试在幸存节点启动同一身份
- **THEN** 先经带外通道确认旧节点或旧容器终止；无法确认时按疑似脑裂处置（含凭据侧轮换），确认前不得在新 Pod start 同一身份

#### Scenario: 令牌轮换丢态有恢复规程

- **WHEN** 崩溃撞上周期回写窗口，refresh_token 轮换的最近变更丢失导致授权失效
- **THEN** runbook 给出身份停用、用户重新初灌 MinIO 前缀、再启动恢复的完整步骤，文档如实标注回写损失窗口而非声称零丢失

### Requirement: 节点维护排空顺序与在途保护

节点维护 SHALL 按固定顺序排空：先经容量域对目标 seat-agent Pod 提交 scope=pod 排空，由 DrainExclusionSelector 把该 Pod 上的身份移出候选使新回合不进入；再等待在途回合与粘滞会话收尾；随后 k8s 驱逐或删除触发 preStop 摘流、seat-agent SIGTERM 有界排空与身份态最终回写；最后才允许 Pod 在可用节点重建。排空期间在途回合 MUST NOT 被强制中断，粘滞绑定 MUST NOT 因 draining 被迁移或重绑定。seat-agent 工作负载 MUST 配置 PodDisruptionBudget 且 `maxUnavailable` 为 1，把自愿驱逐限制为一次一个 Pod；PDB MUST NOT 替代容量排空顺序。容量排空超时 MUST 只记录 timeout 与未完成清单并告警，MUST NOT 由容量域强杀在途回合。

#### Scenario: 完整维护顺序演练

- **WHEN** 对承载 seat-agent-0 的 worker 执行节点维护
- **THEN** 先出现 pod drain 记录与候选排除，在途回合正常结束，随后 Pod 终止并完成最终回写，替代 Pod Ready 后恢复服务，全程无新回合分配给 draining Pod

#### Scenario: 在途回合与粘滞会话受保护

- **WHEN** drain 期间存在进行中的流式回合或带粘滞绑定的会话
- **THEN** 在途回合跑完不被中断，后续粘滞请求按无可用身份拒绝且原绑定保留，不重绑定到其他身份或其他 Pod

#### Scenario: PDB 限制并发自愿驱逐

- **WHEN** 两个 seat-agent Pod 同时收到驱逐或节点 drain 请求
- **THEN** PDB 只允许其中一个被自愿驱逐，另一个的驱逐请求被 API 拒绝或排队，保证至少一个副本可用

#### Scenario: 排空超时不强杀

- **WHEN** 在途回合超过容量排空截止时间仍未结束
- **THEN** drain 任务落 timeout 终态、pending 清单与告警事件，容量域不强制结束回合；后续 Pod 终止的 SIGTERM 排空仍受 300 秒进程上限与 360 秒宽限预算约束并记录退出语义

### Requirement: 每节点实例上限与池容量对齐

系统 SHALL 以每个 seat-agent Pod 的 `AGENT_MAX_INSTANCES`（缺省 4，计数包含启动中实例）作为节点身份实例槽上限，池实例容量 MUST 满足公式 `C = seat-agent 副本数 N × AGENT_MAX_INSTANCES`（M5.1 为 2×4=8）。seat-router 的 `SLOT_CAPACITY_PODS` MUST 逐 Pod 声明相同槽位数（形如 `seat-agent-0:4,seat-agent-1:4`），使容量视图的槽位总和与工作负载实际上限一致。身份级在途并发 MUST 继续由该身份的 `maxConcurrency` 与 Redis 占用槽约束，MUST NOT 与 Pod 实例槽混算。达到每 Pod 上限的 start MUST 返回 503 `instance_limit_reached`；调整副本数或实例上限时，模板、`SLOT_CAPACITY_PODS` 与 README 容量公式 MUST 在同一变更中同步。

#### Scenario: 容量公式与槽位声明一致

- **WHEN** N=2、`AGENT_MAX_INSTANCES=4` 且 `SLOT_CAPACITY_PODS=seat-agent-0:4,seat-agent-1:4`
- **THEN** 容量视图与 `jupiter_slot_capacity` 的槽位总和为 8，与公式 C=2×4 一致

#### Scenario: 超过每 Pod 实例上限

- **WHEN** 某 Pod 已有 4 个非 stopped 实例（含启动中），再收到新 identityId 的 start
- **THEN** 返回 503 `instance_limit_reached`，不 spawn 新的 agy 进程，已有实例不受影响

#### Scenario: 身份并发槽与实例槽分离

- **WHEN** 同一身份的 `maxConcurrency` 大于 1 且存在多个并发在途回合
- **THEN** 这些回合全部落在该身份的唯一属主 Pod 并受 Redis 占用槽约束，实例计数仍只占该 Pod 的一个身份槽

#### Scenario: 扩容时配置同步

- **WHEN** 副本数增加到 3 或 `AGENT_MAX_INSTANCES` 被调整
- **THEN** 反亲和拓扑、`SLOT_CAPACITY_PODS`、资源注释与 README 公式同步更新，占位符清单与 strict 校验无漂移

### Requirement: 滚动金丝雀、48 小时回归门与回滚

agy 运行时 SHALL 继续以内置不可变镜像 tag 分发：升级 agy MUST 经 Dockerfile 的 `AGY_*` ARG 修改版本与 sha256 摘要，并由构建机推送 git-sha 不可变 tag 镜像，MUST NOT 使用 latest 标签。多节点 rollout SHALL 先只更新一个金丝雀 Pod（StatefulSet partition 或等价的单 Pod 滚动机制），并把至少一个金丝雀身份放置到该 Pod；新版本 MUST 完成不少于 48 小时的回归观察（流式回合、取消、多轮会话、指标与轨迹库、资源与回写状态）并经用户确认后才允许全量。回滚 SHALL 以前一不可变镜像 tag 回退工作负载；若新版本改写了身份目录或轨迹库格式，回滚规程 MUST 明示 MinIO 前缀恢复点与可能的重新初灌代价。

#### Scenario: 单 Pod 金丝雀滚动

- **WHEN** 两副本 StatefulSet 模板更新且 rolling partition 设为 1
- **THEN** 仅序号 1 的 Pod 滚动到新版本，序号 0 保持旧版本，金丝雀身份的回合只由新版本 Pod 服务

#### Scenario: 48 小时门未通过不全量

- **WHEN** 观察期内出现流式或取消缺陷、多轮状态异常、指标/RSS 异常、持续回写失败或条款类 403
- **THEN** 暂停全量并回退金丝雀 Pod，缺陷与观察结论回填验证报告，未达门限的版本不推送全量

#### Scenario: 镜像不可变与收据可核对

- **WHEN** 审查构建脚本、部署清单与运行中镜像
- **THEN** 镜像 tag 为 git sha 而非 latest，容器内 `/opt/agy/receipt.json` 记录 agy 版本与解包二进制摘要并通过启动校验

#### Scenario: 回滚演练

- **WHEN** 执行镜像 tag 回退或 partition 回退
- **THEN** seat-agent 恢复上一已知良好版本且真实回合恢复成功，通道一 assistant-adapter 链路不受影响；存在格式不兼容时按 runbook 从 MinIO 快照恢复身份前缀

### Requirement: 多节点可观测维度与网络边界

系统 SHALL 让 seat-agent 指标与日志可按 Pod 和节点区分：`GET /metrics` 暴露的 agy 与运行时样本 MUST 能经 Prometheus 抓取元数据中的 pod、node 标签区分来源；seat-agent 日志 SHALL 在有身份上下文时携带 identityId、回合或关联标识、属主 Pod 名与节点名（Pod 名与节点名经 Downward API 注入）。看板、告警规则与监控栈部署归 add-observability-stack，本规格只规定可采集维度与关联要求。seat-agent 的入站 NetworkPolicy MUST 维持仅命名空间内 seat-router 工作负载经 8790 端口访问的口径，多副本与 headless Service MUST NOT 放宽来源或端口；到 MinIO 的访问策略随 identity-state-store 模板按 podSelector 交付。

#### Scenario: 指标按节点与 Pod 聚合

- **WHEN** 采集器分别抓取两个 seat-agent Pod 的 `/metrics`
- **THEN** 样本携带各自 pod 与 node 标签，可按节点或 Pod 聚合回合耗时、取消、RSS、实例数与排空状态，来源不混淆

#### Scenario: 日志跨组件关联

- **WHEN** 同一回合经过 seat-router 与 seat-agent 并产生日志
- **THEN** 可用 correlationId 或 roundId 与 identityId 串联两端记录，seat-agent 日志含 ownerPod 与 node 字段，且不出现服务令牌或 ADC 明文

#### Scenario: 多副本不放宽网络策略

- **WHEN** 审查 NetworkPolicy 与新增 headless Service
- **THEN** 仅 seat-router Pod 到 seat-agent 的 TCP 8790 被放行，其他命名空间与工作负载默认拒绝，headless Service 不附带额外入站规则

#### Scenario: 监控栈未就绪时的边界

- **WHEN** add-observability-stack 尚未部署、无 Prometheus 抓取配置
- **THEN** 本 change 仅保证 `/metrics` 端点存在且维度可经手工抓取验证，看板与告警任务保持 BLOCKED 并引用该 change，不把看板缺失判定为本能力不合规
