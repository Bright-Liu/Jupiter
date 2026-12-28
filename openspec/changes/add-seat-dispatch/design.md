# Design

## Context

- 调度侧主干已合并：`services/seat-router/src/scheduling/dispatch-service.ts` 完成「准入后 → 选身份 → 粘滞 → 占用 → 派发 → 释放」全链路，唯一注入桩是 `FakeSeatAgent`（`scheduling/seat-agent.ts`）。
- 执行面已交付：seat-agent（`POST /v1/identities/:identityId/rounds` 透传 agy-shell OpenAI 兼容接口，SSE 直通、取消、排空、Bearer 服务令牌）与 agy-shell（每身份独立 agy 进程、ACP 流式）在 add-agy-runtime 归档交付，本 change 零改动。
- 部署物已交付但未上线：`deploy/k8s/seat-agent.yaml`（Secret + Deployment，hostPath 身份卷与 agy 二进制、initContainer 灌运行树）、`deploy/scripts/buildx-push.sh`（linux/amd64 交叉构建）、网络策略已含 `allow-seat-router-to-seat-agent`（8790）。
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

### D3 路由替换范围与错误映射

`registerInferenceRoutes` 拆分：chat completions 接 DispatchService + FaultHandler；其余两个入口维持 501 占位原样。FaultHandler/classifier（组3 已实现）接入 outcome → 错误码/状态码映射：`identity_unavailable`（本地无候选）→ 503；上游 5xx/超时/不可达 → 对应 5xx 结构化错误；401 服务令牌错误 → 不可重试上游认证错误。错误码只用 platform-contracts 冻结与 draft 码。

### D4 配置注入

`config.ts` 新增 `seatAgentUrl`（env `SEAT_AGENT_URL`，默认 `http://seat-agent.<ns>.svc:8790`）与 `seatAgentToken`（env `SEAT_AGENT_SERVICE_TOKEN`，Secret 注入）。`seat-router.yaml` 模板与 README 占位符清单同步补字段。

### D5 部署顺序与回滚

顺序：镜像（`buildx-push.sh`，git-sha tag）→ 补 seat-agent Service 并应用（Secret 实值、池节点前置）→ seat-router 滚动更新（带新配置）→ 注册 ≥1 身份 → 冒烟。回滚：seat-router Deployment 回退上一镜像 tag 即恢复 501 占位行为；seat-agent 可独立缩容 0；两者均不触碰通道一 adapter 链路。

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

- 上游会话 id 在 agy-shell 响应中的具体承载字段（响应头或结束事件）：接线时以实测为准，只影响客户端解析细节。
- New API 渠道测试的实际请求形态（非流式单轮为预期）：冒烟时以实际请求为准。
