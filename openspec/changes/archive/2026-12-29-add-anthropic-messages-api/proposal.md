# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

需求来自 Virgo 三族设计（`~/07.obsidian/Virgo/02_wiki/06_projects/202612_reverse_antigravity/02_architecture/seat_entitlement_newapi_three_family_design.md`）§11.2 验收清单第 7 条：「Claude Code 经 `/v1/messages` 完成一轮对话」。

现状有两个缺口。第一，seat-router 虽已把 `/v1/messages` 列入 `INFERENCE_ROUTE_PATHS`（`services/seat-router/src/app.ts:60` 附近），但它与 `/v1/responses` 一样恒挂占位处理器，通过准入链后抛 `model_dispatch_not_implemented`，HTTP 501（`services/seat-router/src/errors.ts:38`，`shared/contracts/src/error-codes.ts:113-120` 描述为「规划内占位」）。第二，Claude Code 默认发送 `x-api-key` 与 `anthropic-version` 头，而现有准入钩子 `createCallerAuthHook` 只解析 `Authorization: Bearer`（`shared/admission/src/auth/caller-auth.ts:141-145`），即使占位路由也会先在鉴权层返回 401。

`add-seat-dispatch` 正在把 `/v1/chat/completions` 接到 `DispatchService → SeatAgentClient → seat-agent` 真实派发链（含准入、限流、并发租约、取消传播、错误分类与会话粘滞）。本 change 在其合并到 main 后 rebase，复用同一条派发链补 Anthropic Messages API 兼容面，不另建派发链、不复制准入逻辑。

## What Changes

- 新增 `POST /v1/messages` Anthropic Messages API 兼容面（请求子集）：`model`、`messages`（user/assistant 多轮，content 为字符串或块数组）、`system`（字符串或 text 块数组）、必填的 `max_tokens`（缺失返回 400 `invalid_request_error`）、`stream`、`temperature`、`top_p`、`stop_sequences`；识别但不强制 `anthropic-beta`。
- 双头凭据兼容：`x-api-key` 与 `Authorization: Bearer` 均可，经一个前置归一钩子并入既有 `callerAuth`，不新增密钥体系。
- 协议转换：Anthropic 消息模型与内部 canonical messages（与 chat completions 共用的 OpenAI 形状）双向映射；`system` 提升为首条 system 消息；`tool_use`/`tool_result` 历史块一期降级为确定性文本占位；`image` 等无法安全降级的块返回 400 `unsupported_content`（新增正式错误码，contracts 目录、seat-router 字面量、@jupiter/admission 运行时注册表三处锁步）。
- 非流式响应返回 Anthropic Message 信封（`id` 为 `msg_` 前缀，`type:"message"`，`content:[{type:"text",text}]`，`stop_reason`/`stop_sequence`/`usage` 齐全）。
- 流式响应严格按 Anthropic 事件序列输出 SSE：`message_start` → `ping` → `content_block_start` → 多个 `content_block_delta` → `content_block_stop` → `message_delta` → `message_stop`，用 fastify inject 快照固定。
- 用量诚实映射通道二回传的五项（input/output/thinking/cache_read/total）到 Anthropic `usage` 字段与扩展字段；上游缺失时给 0 或省略，不伪造。
- 错误响应使用 Anthropic 信封 `{type:"error",error:{type,message}}`，并定义平台错误码/HTTP 状态到 Anthropic error type 的完整映射表（401 authentication_error、403 permission_error、400 invalid_request_error、429 rate_limit_error 带 Retry-After、503 overloaded_error、5xx api_error）。
- 关联与取消：保留 `X-Request-Id`/`x-oneapi-request-id` 并新增 Anthropic 侧 `request-id` 响应头；客户端断连的 AbortSignal 复用 add-seat-dispatch 取消链；RPM、并发、租约、粘滞语义与 chat completions 完全一致，不得绕过。
- 测试：fastify inject + FakeSeatAgent 覆盖非流式、流式序列、双头鉴权、版本头、错误信封、取消、多轮 system 与工具降级；契约侧保持错误码一致性测试全绿；真机 Claude Code/New API 联调标 BLOCKED-ON add-seat-dispatch 4.2-5.5 与用户烧额度确认。
- 文档仅在实施阶段补：`services/seat-router/README.md` 与 `deploy/k8s/README.md` 增加 Claude Code 接入片段（`ANTHROPIC_BASE_URL` 指向 New API 或 seat-router，`ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` 使用 sk-seat key）。

## Non-goals

- 不做 `/v1/responses`（归 `add-openai-responses-api`；两者交集为 `app.ts` 推理路由装配段、shared/admission 错误信封与 `services/seat-router/` 串行合并纪律——本 change 先合并 main，responses change rebase 后合并，评审 2026-12-28 裁定）。
- 不做通道一 adapter 的工具模拟（归 `add-adapter-tool-simulation`）；通道二 agy 自身工具循环与真正的 Claude Code 服务端工具透传是后续独立工作，本 change 只保证工具历史不把多轮请求打崩。
- 不做 Anthropic 服务端工具、批处理（Message Batches）、`/v1/messages/count_tokens`、Files API 等其他端点。
- 不做多模态图像输入：`image` 块依赖 `add-multimodal-image-input`，一期显式 400 拒绝而非静默丢图。
- 不改 `/v1/chat/completions` 的字节直通回程与既有准入语义；唯一允许的链路增量是为流式用量增加可选 `stream_options.include_usage` 透传（仅 messages 流式注入，chat 路径行为不变，详见 design D6）。
- 本立项阶段不修改 `services/`、`web/`、`deploy/` 任何文件，不操作集群与凭据。

## Capabilities

### New Capabilities

- `anthropic-messages-api`：seat-router 面向 Anthropic Messages API 兼容客户端（首期目标 Claude Code）的 `/v1/messages` 协议面，覆盖双头鉴权、请求子集与 canonical 转换、非流式与 SSE 响应信封、错误映射、用量映射、工具块分期降级，以及与 seat-dispatch 共用的准入、取消、限流、租约和关联语义。

## Dependencies

- `add-seat-dispatch`（未归档；tasks 1-3 代码项已勾选，4.2-5.5 集群上线与真机验收未完成）：本 change 复用其 `DispatchService`、`SeatAgentClient`、sink 回程端口、AbortSignal 取消链、FaultHandler 错误分类与 `server.ts` 装配模式。apply MUST 在该 change 合并 main 后 rebase，并遵守 seat-router 串行合并纪律。
- `add-platform-contracts` / `shared/contracts`：错误码目录与 `shared/contracts/test/error-codes.test.ts` 的非 draft 集合/状态/Retry-After 三方一致性；新增错误码必须同时更新 `services/seat-router/src/errors.ts` 字面量与 `shared/admission/src/errors.ts` 运行时注册表，并保持 `shared/admission/test/sync-with-seat-router.test.ts` 绿。
- 需求验收：Virgo 三族设计 §11.2 第 7 条；真机冒烟还依赖 add-seat-dispatch 4.2-5.5 的九江集群、身份池与 New API 渠道就绪，以及用户对烧额度的明确确认。

## Impact

- 代码（apply 期）：主要在 `services/seat-router/src/routes/` 新增 Anthropic 转换、翻译 sink、双头归一钩子与 Anthropic 错误处理器；`app.ts` 调整 `/v1/messages` 注册方式（路径常量与占位/装配开关语义保留），`server.ts` 复用同一准入与派发装配；`shared/contracts` 与 `shared/admission` 各加一个错误码键；可能对 `services/seat-agent/src/server.ts` 做一个可选字段（`stream_options`）的 additive 透传。
- 部署：无数据结构变更、无迁移；`deploy/k8s/` 模板本期不改，仅在实施阶段改 README 接入说明。
- 额度：真机 Claude Code/New API 冒烟消耗通道二注册身份的坐席额度，何时烧由用户掌握。
- 回滚：移除 `/v1/messages` 路由注册或回退 seat-router 镜像即可；错误码新增为 additive 变更，不影响 chat 与既有准入链路。
