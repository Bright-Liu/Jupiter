# 评审记录（2026-12-28）

- 评审方式：受用户委托代评（平台门控域组）；默认安全姿态与用户门完备性核实通过（无可被自动化误执行的真实付费/凭据路径）。
- 结论：⚠️ 通过但需修 → P1/P2 逐条（已修落点/记录保留）。
- 实施放行：闸门已撤；BLOCKED-ON-现场/用户（前置依赖门、现场验收、烧额度批准）仍是硬门；不 push；真实外部调用 mock。

## 事实基线核实（评审前置）

- add-identity-state-store 存储绑定已解除：commit 8896d20（feat(deploy): seat-agent 授权态改共享 MinIO 备份恢复式供给）已合并 master；master `deploy/k8s/seat-agent.yaml` 已无身份 hostPath，emptyDir + state-sync init 拉取/sidecar 回写模板就位。
- 其 tasks 6/10 已勾选（1.1/1.2/2.1/3.1/3.2/4.1），剩 4.2/4.3 收尾与 5.1/5.2 九江真机项（bucket/key 现场初灌、漂移恢复抽验）。
- add-observability-stack 与 harden-delivery-baseline 均已立项完整四工件（tasks 分别 42/24 项，尚未实施）。

## P1（阻断级，已修）

- P1-8 identity-state-store 依赖表述过期（「0/11 任务，尚未合并」、以「hostPath 钉死」论证现状）：已按 8896d20 实况改写——存储绑定已在模板层解除（emptyDir + MinIO 备份恢复就位，剩 bucket/key 现场初灌与 5.1/5.2 真机），本 change 消费其成果。落点：proposal.md Why 第 2 点与 Why 段首现状描述、proposal.md Dependencies 对应条、design.md Context「部署物现状」两条。
- P1-9 属主映射语义三处矛盾（spec「无属主映射 fail closed」场景 vs design D4「未配置即回退」vs tasks 2.2/2.4）：已定义两态——`SEAT_AGENT_OWNER_MAP` 整体未配置=单节点兼容回退，仅限 seat-agent 副本数为 1；多副本下未配置完整 map 禁止进入多节点模式（由部署/启动校验拒绝该组合）。map 已配置但某身份缺条目=fail closed 返回 503 且不发起 agent 调用。落点：specs/pool-cluster-scaling/spec.md Requirement 正文改写并拆成两条场景（「属主映射整体未配置时单节点兼容回退」「映射缺条目或属主不可达时 fail closed」）；design.md D4 回退分支补 replicas 门与「多副本不进入多节点模式」约束；tasks.md 2.2 两态区分、2.4 测试名分列（`owner_map_unconfigured_fallback` 与 `owner_map_missing_entry_fail_closed` 两条独立用例）。

## P2（建议级，已修）

- P2-10 spec 正文硬编码节点名：Requirement 正文改为「两个池 worker 节点（M5.1 为 cpu-worker-1/2，具体节点清单以 tasks 与部署 README 为准）」，master 排除同样去实名；M5.1 验收场景保留实名以便现场核对。
- P2-11 add-observability-stack 过期表述（「空脚手架」）：proposal.md Dependencies 条（连同 harden-delivery-baseline 实况：亦已立项四工件 24 项任务）、design.md D9 看板/告警边界括注已按实况改写。

## 保留的硬门（未解除）

- tasks 0.2-0.7 前置依赖门未解除：add-seat-dispatch 4.2-5.5 现场首轮闭环、E1 三项结论、identity-state-store 5.1/5.2、harden-agy-runtime 合并、complete-capacity-runtime 接线、现场只读巡检。
- tasks 0.1 已收窄：worktree 与组 1-3 本地工件/代码任务可开始；进入 apply（改 `deploy/` 部署物并上集群）与第 4 组真机验收仍需用户书面批准 M5.1 范围（含「维护窗口 seat-agent 降为 1 副本」的取舍）。
- 真机项与烧额度动作需用户逐次批准；实施会话不 push；真实外部调用一律 mock。
