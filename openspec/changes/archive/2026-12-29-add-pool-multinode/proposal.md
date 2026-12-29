# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过（ge-refresh 第 0 组路线裁决、payg 第 6 组真实付费门、multinode 现场验收均未解除）；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

九江试点目标是 40 个池身份、约 100 名员工、1 到 2 个月长跑（Virgo 生产设计篇试点准入）。当前 seat-agent 部署形态是单副本 Deployment（`replicas: 1`、`strategy: Recreate`、nodeSelector 绑一个池节点；身份授权态原走节点本地 hostPath，已由 add-identity-state-store 于 8896d20 改为 emptyDir + MinIO 拉取/回写），集群现状（2026-12-28 记忆 jiujiang-cluster-environment）是 3 control-plane + 2 worker（cpu-worker-1/2，192.169.33.5/6，各 72C/125Gi），seat-agent 尚未首次部署。单节点形态有三个不能支撑长跑的问题：

1. 单点：池节点维护、故障或升级期间全部身份与在途回合中断；40 身份规模下重启与漂移没有第二节点承接。
2. 存储绑定：hostPath 把 Pod 钉死在节点本地、Pod 漂移后授权态丢失的问题，已由 add-identity-state-store 在模板层解除（commit 8896d20 已合并 master：身份卷 hostPath → emptyDir + MinIO 备份恢复式拉取/回写模板就位；剩 bucket/key 现场初灌与其 5.1/5.2 真机验证）。本 change 消费其成果；其 Non-Goals 明确把「DaemonSet 化与多池节点扩容本体」留给本 change，并声明跨身份分布式写锁不做。
3. 多副本调度环缺失（本 change 核对 master 代码后的发现）：seat-router 的 `HttpSeatAgent` 只有一个静态 `SEAT_AGENT_URL`（ClusterIP Service），多 seat-agent 副本时回合会被 kube-proxy 随机分摊；seat-agent 的 rounds 路由对本 Pod 注册表中不存在的 identityId 直接 404 `identity_not_found`，不自动拉起实例；`IdentityStateStore` 虽有 `pod` 归属字段，但 `DispatchService` 写入的是 seat-router 自身经 Downward API 注入的 `POD_ID`（router 副本名），不是执行身份进程的 seat-agent Pod 名。Redis 原子占用槽（`acquireInflightSlot`，按 identityId 全局计数）能保证同一身份的在途回合不超过其并发上限，但不保证回合落到同一执行 Pod，也不定义跨 Pod 属主切换的围栏（fencing）顺序。

本 change 把试点形态从「单池节点 + 单 seat-agent」扩展为「两 worker 节点各一个 seat-agent 副本、身份跨节点唯一属主、节点维护可排空、版本可金丝雀回滚」的集群化坐席池（Virgo 部署设计篇的 M5，该篇明确 M5 不在其范围内），并把更大规模的 DaemonSet 形态列为 M5.2 后置门。

## What Changes

- 拓扑选型与分阶段落地：M5.1 先在 cpu-worker-1/2 上部署 N=2 的反亲和工作负载（推荐 StatefulSet + headless Service 以获得稳定 Pod 名与每 Pod DNS，等价的 Deployment + 每 Pod Service 方案在 apply 评审二选一），配 `podAntiAffinity`（拓扑键 `kubernetes.io/hostname`）与 `topologySpreadConstraints`（maxSkew=1、DoNotSchedule），nodeAffinity 用自带标签 `kubernetes.io/hostname In [cpu-worker-1,cpu-worker-2]`，不新建专用池标签、不给 master 打标签或污点；DaemonSet 形态（每池节点一个 Pod）待 add-identity-state-store 的回写与单属主假设经 E1 真机验证、且节点数超过 2 后在 M5.2 评审。
- 身份唯一属主与亲和路由（调度层补齐）：复用 Redis 既有原子占用槽作为跨 seat-router 副本的并发围栏；新增「identityId → 执行属主 seat-agent Pod」解析（M5.1 用 ConfigMap 静态属主映射 + 每 Pod 基址模板，缺省回退现有单 Service URL 以兼容单节点阶段），`DispatchService` 把回合定向到属主 Pod，状态条目的 `pod` 字段语义修正为 seat-agent 属主名（不再写 router 自身 POD_ID）；无属主或属主不可达时 fail closed 返回 503，不随机改派。属主切换（planned failover）必须遵守「容量排空 → 在途结束 → SIGTERM 排空与最终回写 → 旧 Pod 确认终止 → 新 Pod 拉取启动」的顺序；不引入 MinIO 分布式锁（与 add-identity-state-store Non-Goal 衔接），M5.2 再评估 Redis 属主租约/心跳自动故障转移。
- 容量对齐：池实例容量公式 `C = N(seat-agent 副本数) × AGENT_MAX_INSTANCES（缺省 4，来自 harden-agy-runtime）`，M5.1 为 2×4=8；`SLOT_CAPACITY_PODS` 逐 Pod 配置同值（`seat-agent-0:4,seat-agent-1:4`），与容量视图和 `jupiter_slot_capacity` 对齐；身份级并发仍由每身份 `maxConcurrency` 与 Redis 占用槽约束，两条容量轴不混算。
- 排空与 PDB：节点维护走「capacity pod drain（DrainExclusionSelector 排除新回合）→ 等在途与粘滞收尾 → kubectl 驱逐/删除 → preStop 摘流 → harden-agy-runtime SIGTERM 有界排空（10s + 300s + 约 7s < 360s 宽限）→ identity-state-store sidecar preStop 最终回写 MinIO → 他节点重建并拉取」完整顺序；新增 seat-agent 专属 PodDisruptionBudget（`maxUnavailable: 1`）作为自愿驱逐的并发上限，PDB 不替代容量排空；capacity drain 超时只告警不强杀。
- 升级金丝雀与回滚：agy 继续内置 seat-agent 镜像（ed23fce 后的 ARG + sha256 收据模式，升级 = 改 `AGY_*` ARG 重建不可变 git-sha tag 镜像，禁 latest）；StatefulSet 用 rolling `partition` 先滚一个金丝雀 Pod 并放置至少一个金丝雀身份，按 Virgo 验收 #18 跑 48 小时回归（流式、取消、多轮、/metrics 与轨迹库、RSS 观察）后全量；回滚 = 镜像 tag 回退（必要时配合 partition 回退），不触碰通道一 adapter 链路。
- 网络与可观测：seat-router → 多 seat-agent 的访问仍走 8790 与同一 NetworkPolicy（命名空间 + podSelector，不放宽）；headless/ClusterIP 双 Service 分工（稳定每 Pod DNS 与抓取/兼容入口）；指标按 Prometheus 抓取元数据的 pod/node 标签区分，日志关联 identityId、correlationId/roundId、ownerPod、node（Downward API 注入 Pod 名/节点名）；看板、告警与监控栈部署归 add-observability-stack，本 change 只定维度与关联要求。
- 存储规划：MinIO PVC 沿用 local-path（WaitForFirstConsumer），容量按 40 身份授权态 + 14 天轨迹保留在 E1 实测的单身份体积上估算，模板用 `<MINIO_PVC_STORAGE>` 占位并建议 nodeAffinity 固定到 worker，避免 MinIO 落在 master；轨迹库实际落盘路径是 harden-agy-runtime #16 的 E1 验证项，确认前先保证可写挂载与 mtime 清理（harden-agy-runtime #24）生效。
- 真机验收全部 BLOCKED-ON-现场：add-seat-dispatch 4.2-5.5 首轮单节点闭环、E1 三项（容器内登录、20 身份/100 交错隔离、代理生效）、add-identity-state-store 合并部署与单节点漂移验证、harden-agy-runtime 排空/上限/指标合并、complete-capacity-runtime 排空选择器接线，共同构成两节点验收前置；验收项含两节点分布、跨节点粘滞、杀 Pod 漂移恢复、节点 drain 不中断在途、金丝雀与回滚演练、40 身份规模资源校准。

## Non-goals

- 不实现 MinIO/state-sync 同步机制本身（init 拉取、sidecar 回写、凭据初灌、MinIO 部署）：归 add-identity-state-store；本 change 只消费其成果并规定多节点操作顺序。
- 不做自动扩缩容算法、E4/E7 阈值校准与 HPA/编排平台对接：归 add-capacity-control 自动组（仍 BLOCKED-ON-E4/E7）；本 change 只给静态副本与容量公式。
- 不做额度策略、轮换打分、daily_cap 与均衡出票（E3/E8）：归 add-seat-pool-scheduling 第 5 组。
- 不部署监控栈、Grafana 看板与告警规则：归 add-observability-stack；本 change 不新增告警规则。
- 不做通用 PodDisruptionBudget 基线与镜像 digest 固定：归 harden-delivery-baseline（脚手架已建）；本 change 只给 seat-agent 池化特例 PDB。
- 不实现 M5.2 的 DaemonSet 化、Redis 属主租约/心跳自动故障转移、MinIO 写锁或 seat-agent 直连 Redis：M5.1 用静态属主 + 运维围栏，动态化待 E1 与并行可靠性 change 落地后另评。
- 不做控制台页面与 web/ 改动：容量/排空页面归 complete-console-operations。
- 不执行任何真机 kubectl/SSH 写操作、镜像推送之外的集群动作或烧额度验收：立项评审已通过（2026-12-28，见本目录 review-notes.md）但全部真机项仍标 BLOCKED-ON-现场/用户，执行需用户逐次批准。

## Dependencies

强依赖链（均只读其工件，不在本 change 修改）：

- `add-seat-dispatch`：代码组 1-3 已勾选（真实 SeatAgentClient、路由接线、ClusterIP Service），现场组 4.2-5.5 未完成。其单节点首轮真实闭环（含 4.3 seat-agent apply、4.5 身份注册、5.1 冒烟）是多节点验收的硬前置；其 proposal 明确把「多池节点扩容与 DaemonSet 化」列为 Non-Goal。
- `add-identity-state-store`（模板层已合并 master，commit 8896d20；tasks 6/10 已勾选，剩 4.2/4.3 收尾与 5.1/5.2 九江真机项）：MinIO in-cluster + state-sync 镜像、身份卷 hostPath → emptyDir + initContainer 拉取 + sidecar/preStop 回写已在 master 就位，本 change 直接消费其成果；剩 bucket/key 现场初灌与其 5.1/5.2 真机验证。其 design D5 单属主保证写明「跨节点漂移只发生在原 Pod 消失后，派发侧身份租约（Redis CAS）兜底运行期互斥；v1 不引入对象存储写锁，靠部署形态 + 租约组合」；本 change 补齐「部署形态」的多副本部分与派发侧属主路由。
- `harden-agy-runtime`（并行草案）：`AGENT_MAX_INSTANCES` 缺省 4 与 503 `instance_limit_reached`、SIGTERM 完整排空编排（`AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS` 缺省 300000、360s 宽限预算）、`GET /metrics`、轨迹库 14 天 mtime 清理、tini。
- `add-capacity-control`（manual 组已合并）与 `complete-capacity-runtime`（并行草案）：`SLOT_CAPACITY_PODS` 静态槽位源、capacity pod drain 与 `collectPodPending`（按 `state.pod === targetId` 匹配）、`DrainExclusionSelector` 接线（complete-capacity-runtime #32/#2.7，当前代码中该选择器零生产引用）、排空超时不强杀语义。
- `harden-dispatch-state-machine`（并行草案）：seat-router 副本 Redis 心跳健康集合、死节点 `state.pod` 归属重置（四重安全条件）、回合租约续期。其心跳平面是 router 副本；本 change 要求把「router 派发副本」与「seat-agent 执行属主 Pod」两个平面在状态字段与设计文档中区分，合并顺序需串行协调。
- `harden-delivery-baseline`、`add-observability-stack`：均已立项完整四工件（tasks 分别 24/42 项，尚未实施）；通用 PDB/交付基线与监控看板分别归它们，本 change 只写池化特例与维度要求，不预填其工件。
- `add-seat-pool-scheduling`（core 组合并）：Redis 七态状态、原子占用槽、粘滞与候选过滤是本 change 复用的既有机制；其 5.x 额度策略仍 BLOCKED-ON-E3/E8。
- 知识库（只读）：Virgo `seat_pool_deployment_design.md` 组件副本矩阵（seat-agent 按池节点一组、seat-router 2 副本状态外置）与「M5 不在本篇范围」声明；`seat_pool_production_design.md` 试点准入 E1-E8、金丝雀策略（新版本先在金丝雀 Pod 跑 48 小时回归，通过后才进镜像）与验收 #18。
- 集群事实（记忆 jiujiang-cluster-environment，2026-12-28）：仅 local-path 存储类（WaitForFirstConsumer）；master 无 NoSchedule taint 且测试 Pod 曾落 master-3；master-1 解析不了 worker 主机名，跨节点操作走 192.169.33.5/6 IP；本机无 kubeconfig，集群操作经 `ssh 192.169.33.2 "kubectl -n jupiter ..."`；当前 jupiter 命名空间 seat-agent 尚未部署。

## Capabilities

### New Capabilities

- `pool-cluster-scaling`: 坐席池多节点集群化的部署与调度契约——池节点反亲和分布与主节点排除、跨节点身份唯一属主与亲和路由、Pod 漂移后依赖共享存储的状态恢复与双写防护、节点维护按「容量排空 → 进程排空 → 最终回写 → 驱逐重建」顺序不中断在途、每节点实例上限与池容量公式对齐、滚动金丝雀 48 小时回归门与不可变 tag 回滚、多节点 pod/node 维度可观测与网络边界。

### Modified Capabilities

（无。）`k8s-deployment` 主 spec 的在途 delta 正被未归档的 add-seat-dispatch 修改（部署顺序/字段替换），本 change 不叠加 MODIFIED delta 以避免并行冲突；所有部署物变更（StatefulSet、headless Service、PDB、反亲和、README 多节点章节）以 tasks.md 实施任务承载，行为性要求全部收敛在新 capability `pool-cluster-scaling` 内。

## Impact

- 代码面（apply 期，用户批准后才动）：预计仅 `services/seat-router/`——新增属主解析与每 Pod 客户端目录（`SEAT_AGENT_OWNER_MAP`、`SEAT_AGENT_POD_URL_TEMPLATE` 等配置）、`DispatchService`/`HttpSeatAgent` 定向派发与 `state.pod` 属主语义修正、对应单元/集成测试；`services/seat-agent/` 预期零服务代码改动（仅部署 env/注释；若 apply 评审确认需要启动引导清单或属主自注册，另立任务并与 harden-agy-runtime 串行）。
- 部署面（apply 期）：`deploy/k8s/seat-agent.yaml`（Deployment → StatefulSet 或并存方案、replicas=2、headless Service、反亲和/拓扑分布/nodeAffinity、PDB、Downward API Pod/节点名 env、资源注释）、`deploy/k8s/seat-router.yaml`（属主映射/每 Pod URL 模板、`SLOT_CAPACITY_PODS`）、`deploy/k8s/README.md`（多节点拓扑、占位符、排空与漂移 runbook、金丝雀/回滚、容量公式、验证状态）。与 add-identity-state-store、add-seat-dispatch、harden-agy-runtime 同占 `seat-agent.yaml`/README，MUST 串行合并、后合并方 rebase 并保留他方占位与现场修订。
- 契约面：默认不新增指标/错误码名（复用 harden-agy-runtime 登记的 `jupiter_agy_*`、complete-capacity-runtime 的容量 gauge 与既有 `model_dispatch_unavailable`）；若属主平面确需新 Redis 键或指标，MUST 先扩展 `shared/contracts` 正本并重新生成工件，禁止私自定义。
- 数据面：M5.1 无数据库 schema 迁移（静态属主映射走 ConfigMap）；M5.2 若做 Redis 属主租约或 PG 属主列，另评迁移与契约。
- 验证边界：本地可做模板渲染、YAML 语法、单元测试与 `openspec validate --strict`；真机两节点验收、48h 金丝雀与 40 身份规模观察全部 BLOCKED-ON-现场与用户烧额度批准，未实测项不得在文档或验收报告中冒充已验证。
