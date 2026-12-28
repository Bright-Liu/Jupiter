# Design

## Context

- 调度侧主干已合并：`services/seat-router/src/scheduling/dispatch-service.ts` 完成「准入后 → 选身份 → 粘滞 → 占用 → 派发 → 释放」全链路，唯一注入桩是 `FakeSeatAgent`（`scheduling/seat-agent.ts`）。
- 执行面已交付：seat-agent（`POST /v1/identities/:identityId/rounds` 透传 agy-shell OpenAI 兼容接口，SSE 直通、取消、排空、Bearer 服务令牌）与 agy-shell（每身份独立 agy 进程、ACP 流式）在 add-agy-runtime 归档交付，本 change 零改动。
- 部署物已交付但未上线：`deploy/k8s/seat-agent.yaml`（Secret + Deployment，hostPath 身份卷、initContainer 灌运行树；agy 二进制原设计 hostPath 供给，apply 期改为镜像内置见 D7）、`deploy/scripts/buildx-push.sh`（linux/amd64 交叉构建）、网络策略已含 `allow-seat-router-to-seat-agent`（8790）。
- 已知落地偏差：`seat-agent.yaml` 缺 Service 对象（其余五个组件模板均有，k8s-deployment 既有规格本就要求 Deployment 与 Service 模板成对）。
- 推理路由现状：`server.ts:182` 只挂 501 占位；FaultHandler/classifier 已实现未接线（add-seat-pool-scheduling tasks.md:24 显式遗留，指明「接线归后续 seat-agent 真实客户端接入任务」，即本 change）。
- 生产约束：通道一「璇助理」走 adapter 独立链路，与本 change 全隔离，任何回滚不影响其可用性。

## Goals / Non-Goals

**Goals:**

- seat-router 内完成 FakeSeatAgent → HTTP 真实客户端的替换，端口扩展内容面。
- `/v1/chat/completions` 端到端真实回合，流式与非流式都可用。
- seat-agent 在九江集群首次上线并完成通道二真实回合冒烟。

**Non-Goals:**

- 不改组5 额度策略与容量自动扩缩容（各自 blocked-on-E3/E8、E4/E7）。
- 不改 seat-agent 与 agy-shell 代码。
- 不接 `/v1/responses`、`/v1/messages`。
- 不做多池节点与 DaemonSet 化。

## Decisions

### D1 端口扩展：dispatch 携带内容面，回程返回流或完整响应

`SeatDispatchRequest` 增加 `messages`、`stream` 与 `sessionKey`；`SeatDispatchResult` 成功分支增加内容回程——非流式返回上游 JSON 体，流式返回上游字节流句柄（undici 响应体直接交给 Fastify 回程，不缓冲整包）。理由：占用、粘滞、事件结算必须与内容往返在同一条链路完成，独立旁路内容面会把结算拆到两条路径。替代方案（seat-router 直接调 agy-shell、绕过 seat-agent）否决：身份生命周期与状态机在 seat-agent，绕行会破坏七态与排空语义。

### D2 端点映射沿用 seat-agent 既有契约

dispatch → `POST /v1/identities/:identityId/rounds`，体为 `{correlation_id, attempt_id, session_key, model, messages, stream}`；cancel → `POST /v1/rounds/:roundId/cancel`（roundId = attempt_id，seat-agent 既有口径）。转发体白名单天然丢弃 tools 等未支持参数，无需复刻通道一的丢弃开关。上游会话标识取自 agent 返回值，用于粘滞重绑定。

### D3 路由替换范围与错误映射（apply 期修订：错误码落统一注册表）

`registerInferenceRoutes` 拆分：chat completions 接 DispatchService + FaultHandler；其余两个入口维持 501 占位原样。FaultHandler/classifier（组3 已实现）接入 outcome → 错误码/状态码映射：无可用身份 → 503 `model_dispatch_unavailable` + Retry-After；上游失败 → 502 `model_dispatch_upstream_error`（seat-agent 400 透传为调用方 400）；超时 → 504 `model_dispatch_timeout`。三个新码按 `model_dispatch_not_implemented` 先例进 @jupiter/admission 统一注册表（两处字面量同步、钉子测试补键）——不使用 contracts draft 码 `identity_unavailable`（调度侧纪律：draft 码转正前不进 HTTP 映射，见 scheduling-errors.ts）。

### D4 配置注入（apply 期补充 POD_ID 与装配开关）

`config.ts` 新增 `seatAgentUrl`（env `SEAT_AGENT_URL`）、`seatAgentToken`（env `SEAT_AGENT_SERVICE_TOKEN`，Secret 注入）、`dispatchRoundTimeoutMs`（env `DISPATCH_ROUND_TIMEOUT_MS`，默认 90 秒，须小于并发租约 TTL 120 秒）与 `podId`（env `POD_ID`，缺省 HOSTNAME；部署模板经 Downward API `metadata.name` 注入）。`seat-router.yaml` 模板与 README 占位符清单同步补字段。三要素（URL/TOKEN/POD_ID）任一缺省时派发栈不装配，`/v1/chat/completions` 维持 501 占位——部署顺序与回滚除镜像回退外多一个纯配置开关。

### D5 部署顺序与回滚

顺序：镜像（`buildx-push.sh`，git-sha tag）→ 补 seat-agent Service 并应用（Secret 实值、池节点前置）→ seat-router 滚动更新（带新配置）→ 注册 ≥1 身份 → 冒烟。回滚：seat-router Deployment 回退上一镜像 tag，或仅清掉派发三要素配置（回落 501 占位）；seat-agent 可独立缩容 0；两者均不触碰通道一 adapter 链路。

### D6 健康 Pod 集合与副本标识的 v1 口径（apply 期补充）

- `healthyPods`（候选过滤规则 9 依赖）此前只有测试桩，无生产实现。v1 由身份状态扫描派生：遍历身份库，收集 warm_idle/busy 状态上的 distinct pod。单池节点试点下冷池自然可用（无状态条目时规则 9 不触发）；死节点残留 busy 的误判窗口由上游失败处置兜住，权威健康判定归 E4/E7 容量波扩展。
- `POD_ID` 经 k8s Downward API `metadata.name` 注入（见 D4），DispatchService 写身份状态 busy 的归属值与 SLOT_CAPACITY_PODS 的 pod 名段同口径。

### D7 agy 发布物内置于 seat-agent 镜像（apply 期修订，2026-12-28 用户拍板）

原部署设计要求池节点主机在 `/opt/agy` 预放 agy 二进制与安装收据（hostPath 挂载）。用户否决该方案，改为镜像内置：升级 agy = 改 Dockerfile `AGY_*` ARG 重建镜像滚动，主机零预置。

- Dockerfile 新增 `agy-install` 阶段：按 ARG 指定的 URL 下载 linux-x64 发布物，`sha256sum` 对 tar 包强校验，解包单文件 `antigravity` 到 `/opt/agy`，并对解包后二进制算摘要写收据 `/opt/agy/receipt.json`（与 version-pin `writeReceipt` 同构：`{version, sha256, installed_at}`）。收据摘要必须是解包后二进制的摘要——`verifyAgyBinary` 启动校验算的是磁盘文件本身，不是 tar 包。
- 默认发布物取自知识库 paseo-agy-acp `ensure-managed-kernel.ts` 记录：版本 `1.6.2-5702762789470208`，sha256 `5d27b2b2…190736a`（知识库正文写的 1.5.29 已过时，以 OSS 仓库源码为准）。
- `deploy/k8s/seat-agent.yaml` 删除 `agy-bin` hostPath 卷与挂载，`AGY_AGENT_AGY_BIN=/opt/agy/antigravity`、`AGY_AGENT_RECEIPT_PATH=/opt/agy/receipt.json` 直接用镜像内路径；身份授权态后续由 add-identity-state-store 改为「emptyDir 工作集 + 共享 MinIO 备份恢复式」（同日用户拍板），`/data/identities` hostPath 一并废除。
- 取舍：镜像变大（解包后约 670MB），换主机零预置与版本随镜像可追溯；出海下载只发生在构建机，集群侧零外网需求。

## Risks / Trade-offs

- [agy-shell 运行树灌入与真实 agy 链路未经端到端实测（模板与 k8s-deployment 规格均如实标注）] → 首次部署按 README 冒烟逐项验证；失败走 runbook §9 回退（运行树打进 seat-agent 镜像）。
- [Secret 中 agy 授权键键名与取值待 E8 核对] → 相关键保持 optional；冒烟失败时把实机事实回写知识库与 runbook，不猜测取值。
- [身份凭据灌入是池节点手工步骤，凭据明文不进仓库] → README 步骤化；Agent 只操作集群对象与登记 API，凭据由用户提供并现场准备。
- [与 add-seat-pool-scheduling、add-capacity-control 同占 services/seat-router/] → 串行合并纪律；两者剩余任务全在 blocked，实际无并行改动。
- [流式直通的连接占用] → 不缓冲直通；并发租约天然限制在途回合数。
- [渠道测试判据从 501 变为真实回合] → 单次冒烟消耗一个注册身份的坐席额度（通道二身份独立池）；何时烧由用户掌握。

## Migration Plan

见 D5。迁移无数据结构变更，无 schema 迁移。上线后 501 判据历史记录保留在 add-platform-foundation `e6-verification.md`，新判据记录于本 change 验证报告。

## Open Questions

- ~~上游会话 id 在 agy-shell 响应中的具体承载字段~~（apply 期已核：agy-shell 响应头仅关联字段，无会话号；v1 客户端读 `x-agy-session` 头、实况为 null，粘滞连续性由 session_key 确定性派生保证，见 D2）。
- New API 渠道测试的实际请求形态（非流式单轮为预期）：冒烟时以实际请求为准。
