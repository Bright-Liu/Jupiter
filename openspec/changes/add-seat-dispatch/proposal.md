# Proposal

## Why

通道二「璇坐席」渠道的上游是 seat-router，其推理路由目前是 501 占位（`model_dispatch_not_implemented`），渠道测试永远失败。派发调度侧代码（DispatchService，含候选过滤、粘滞、占用、释放）已随 add-seat-pool-scheduling 组2-4 合并；seat-agent 与 agy-shell 服务本体已由 add-agy-runtime 交付；k8s 部署模板已由 add-k8s-deployment 交付。缺的只有三件事：真实 SeatAgentClient、推理路由接线、集群上线。本 change 把三件事收口，让「璇坐席」渠道测试变绿，通道二达到可用闭环。

## What Changes

- seat-router 新增真实 SeatAgentClient：HTTP 调 seat-agent `POST /v1/identities/:identityId/rounds`，Bearer 服务令牌认证，替换现有 FakeSeatAgent 注入位。
- SeatAgentClient 端口扩展内容面：dispatch 携带 OpenAI 请求面（model/messages/stream），回程支持 SSE 流式直通与非流式 JSON。
- 推理路由 `/v1/chat/completions` 从 501 占位替换为「准入 → DispatchService → 真实客户端 → 内容回程」；已实现未接线的 FaultHandler/classifier（tasks.md 组3 遗留）在本 change 接入运行链路。
- 取消传播：客户端断开经 AbortSignal 传到 seat-agent，上游 agy 回合随之终止。
- seat-router 配置新增 seat-agent 连接字段（服务 URL + 服务令牌），令牌经 Secret 注入。
- 部署收口：构建并推送 seat-agent 与 agy-shell 镜像、应用 `deploy/k8s/seat-agent.yaml`（池节点前置与 Secret 实值）、核对网络策略（`allow-seat-router-to-seat-agent` 已在模板）、经 `POST /admin/v1/identities` 注册最小身份池（≥1 身份）、九江渠道真实回合冒烟。
- `/v1/responses`、`/v1/messages` 维持 501 占位：本 change 只接通道二的 chat completions 入口。

不在本 change 内：

- 组5 额度策略（官方 usage 用完判据、轮换/常驻打分、daily_cap、均衡出票）：仍 BLOCKED-ON-E3/E8，归 add-seat-pool-scheduling。本 change 的候选序按 identityId 字典序（组2-4 已交付行为），不依赖 ledger 聚合。
- 容量自动扩缩容：仍 BLOCKED-ON-E4/E7，归 add-capacity-control。
- 控制台坐席池/调度页 live 接线：归 add-admin-console。
- seat-ledger 部署与台账聚合接线：绿路不依赖，留待后续 change。
- 多池节点扩容与 DaemonSet 化：k8s 模板已登记为遗留项。
- 通道二 OpenAI 参数透传扩展（tools 等）：seat-agent 转发体只保留 model/messages/stream，其余参数自然丢弃；若后续需要透传，另行立 change。

## Capabilities

### New Capabilities

- `seat-dispatch`: 通道二推理分发——seat-router 准入后按调度选身份并向 seat-agent 派发真实回合，OpenAI 兼容内容回程（流式与非流式）、取消与超时传播、错误分类回程映射、服务间认证客户端与渠道可验证行为。

### Modified Capabilities

- `k8s-deployment`: seat-router 配置模板新增 seat-agent 连接字段与服务令牌 Secret 注入；部署文档补 seat-agent 上线主机前置、身份目录凭据准备与通道二真实回合冒烟步骤。

## Impact

- 代码：仅 `services/seat-router/`（scheduling 真实客户端、server.ts 接线、config.ts 新配置、FaultHandler 接入）。`services/seat-agent/` 与 `services/agy-shell/` 零改动。
- 部署：`deploy/k8s/`（seat-router ConfigMap/Secret 加字段、README 补步骤）；seat-agent 首次上线，agy-shell 运行树灌入与真实 agy 二进制链路按 k8s-deployment 规格要求继续标注「未经端到端实测」，本 change 首次真机验证。
- 合并纪律：与 add-seat-pool-scheduling、add-capacity-control 同占 `services/seat-router/`，MUST 串行合并；两者剩余任务均在 blocked（E3/E8、E4/E7），无并行改动风险。
- 契约：错误回程映射只用 platform-contracts 已冻结与 draft 错误码（如 `identity_unavailable`），不新增契约条目。
- 额度：变绿验证消耗注册身份的坐席额度（通道二各身份独立池，与通道一 lkaixin875 Assistant 日池无关）。身份凭据由用户提供并在池节点准备，本 change 不经手凭据明文。
- 外部依赖（九江现场）：池节点主机前置（`/data/identities` 属主 uid 1000 权限 0700；agy 发布物改为内置于 seat-agent 镜像，主机无需预置，2026-12-28 用户拍板）、身份目录 agy 授权态灌入、Secret 中 agy 授权键按 E8 结论核对。
- E6 判据演进：add-platform-foundation `e6-verification.md` 8.1 的「501 即通过」是历史判据，记录保留原样；本 change 的验证报告记录新判据（渠道真实回合成功）。
