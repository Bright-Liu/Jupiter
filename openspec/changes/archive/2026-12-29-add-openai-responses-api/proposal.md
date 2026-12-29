# Proposal

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## Why

OpenAI Responses API 是 OpenAI 较新的有状态响应 API，New API 等接入方的新渠道形态开始以 `POST /v1/responses` 为推理入口。seat-router 已在 `INFERENCE_ROUTE_PATHS` 登记该路径（`services/seat-router/src/app.ts:60-64`），但 `/v1/responses` 与 `/v1/messages` 共用 `placeholderHandler`，通过完整准入链后返回 501 `model_dispatch_not_implemented`（`app.ts:79-85`、`app.ts:91-98`）；目前只有 `/v1/chat/completions` 在 add-seat-dispatch 中接上真实 `DispatchService` 处理器。

本 change 在 seat-router 内新增 Responses 协议适配层：把 Responses 请求归一为 canonical chat messages，复用 add-seat-dispatch 已交付的 DispatchService、`SeatDispatchRequest` 白名单（model/messages/stream/sessionKey）、准入链、取消链与 FaultHandler，不另建派发链；回程把 chat completion JSON 与 `chat.completion.chunk` SSE 翻译为 Responses 对象与严格事件序列。一期只做无服务端状态的文本子集：不存 response、不提供 GET、不支持 `previous_response_id` 服务端续接。`/v1/messages` 由并行脚手架 add-anthropic-messages-api 承接，本 change 不触碰。真机验收 BLOCKED-ON add-seat-dispatch 九江现场轮与用户烧额度确认。

## What Changes

- 新增 Responses 请求归一模块：`input`（字符串或 input item 数组，message item 的 content 为字符串或 `input_text`/`output_text` parts）归一为 canonical chat messages；`instructions` 提升为首条 system 消息，`developer` 角色归一为 `system`；多轮历史由客户端在 `input` 全量携带。
- 新增 `/v1/responses` 处理器并替换 501 占位：与 chat completions 共用同一 preHandler 准入链与 `DispatchService.dispatchRound`；新增 Responses 回程翻译器，非流式把 chat completion JSON 翻译为 Responses 对象（`resp_`/`msg_` ID、`output[].content[].output_text`、usage），流式把 chat chunk SSE 翻译为严格的 Responses 九段事件序列。
- 无状态裁决落地：`store` 缺省或 `false` 按无状态处理并回显 `store:false`；显式 `store:true` 与非空 `previous_response_id` 在派发前 400 拒绝，错误 message 说明无状态子集，不静默丢字段；不新增 response 存储与 GET/列表/删除端点。
- 高级字段边界：`tools`/`tool_choice`/`reasoning`/`text.format`/`include` 一期识别但不执行；默认严格 400 并以 `param` 点名，提供显式兼容丢弃开关（默认严格）与 `x-jupiter-dropped-fields` 头；内置工具与非文本 input part 不支持。
- 用量诚实映射：通道二五项用量（prompt/candidates/thoughts/cached/total）与回程 OpenAI chat usage 统一映射到 Responses `usage`（含 `input_tokens_details.cached_tokens`、`output_tokens_details.reasoning_tokens`）；上游缺量时 `usage:null`，不填零伪造。
- 错误信封对齐 OpenAI：`{error:{message,type,code,param,request_id}}`，补 `param` 字段与 `authentication_error`/`rate_limit_error` 类型推导；平台码映射沿用既有注册表，draft 码 `identity_unavailable` 不出口，无身份仍用 `model_dispatch_unavailable`（503）。信封细化在 `/v1/responses` 路由级 errorHandler 作用域内实现，不改 shared/admission 全局信封（见 Non-goals 与 design D8）。
- 测试：归一化单测、SSE 事件序列黄金快照、fastify inject + FakeSeatAgent 集成（非流式/流式/400 子集越界/401/403/429/取消/关联头）；真机冒烟列入任务但 BLOCKED-ON 现场与用户确认。

## Non-goals

本 change 的能力边界是「无服务端状态的文本子集」，以下事项明确不做：

- 服务端 response 存储，以及 `GET /v1/responses/:id`、response 列表、`DELETE /v1/responses/:id` 端点。
- `previous_response_id` 服务端状态续接；多轮对话一律由客户端在 `input` 携带完整历史。
- 内置工具：`web_search`、`file_search`、`computer_use`、`code_interpreter`，以及任何工具执行循环。
- 函数/自定义工具的执行与工具结果回填；通道一工具仿真归 add-adapter-tool-simulation，通道二工具透传/执行归后续独立 change。
- `reasoning` 项的完整加密回放（`reasoning.encrypted_content`）与跨轮思维链续接；上游 `reasoning_content` 分片不转写为 Responses reasoning item。
- 图片、音频、文件等非文本 input part：归 add-multimodal-image-input 等后续 change。
- `/v1/chat/completions`（已由 add-seat-dispatch 交付）与 `/v1/messages`（归 add-anthropic-messages-api）的行为修改。明确承诺：chat 路径的错误映射与字节直通保持原样，shared/admission 全局错误信封零改动（不新增 `param` 键、不改默认 type 推导）；401 `authentication_error`/429 `rate_limit_error` 信封细化仅经 `/v1/responses` 路由级 errorHandler 在本路由作用域内生效。
- 采样参数（temperature、max_output_tokens、stop 等）向 seat-agent/agy-shell 的端到端透传：转发白名单冻结于 add-seat-dispatch，透传扩展另立 change；本 change 只做校验与诚实标注。
- 九江集群部署变更与真实额度消耗：本 change 交付本地单测/fake 集成与产物，真机验收等 add-seat-dispatch 现场轮。

## Capabilities

### New Capabilities

- `openai-responses-api`: seat-router 对 OpenAI Responses API 的无状态文本兼容子集——请求归一（input 多形态、instructions 提升）、复用通道二 DispatchService 派发、Responses 非流式对象与严格 SSE 事件序列回程、无状态 store/previous_response_id 拒绝语义、高级字段边界、OpenAI 错误信封与平台码映射、准入/租约/取消/关联复用、用量诚实映射。

## Dependencies

- `add-seat-dispatch`（未归档，真机任务仍 BLOCKED-ON 九江现场）：提供 DispatchService、`DispatchRoundRequest`/`SeatDispatchRequest` 白名单（model/messages/stream/sessionKey）、`ReplyContentSink` 直通模式、FaultHandler 错误分类、seat-agent HTTP 客户端与取消链。本 change 只在 seat-router 内新增协议适配层并复用这些接缝，MUST NOT 另建派发链或修改白名单语义。
- `add-anthropic-messages-api`（同日立项，评审已通过）：交集为 `app.ts` 装配段（推理路由注册与处理器选路）、shared/admission 错误信封消费与 `services/seat-router/` 同目录文件，apply 期 MUST 串行合并——messages change 先合并 main，本 change rebase 后合并（评审 2026-12-28 裁定）。双方错误信封差异各自在路由作用域内实现，均不改 shared/admission 全局 error-handler。
- `add-adapter-tool-simulation`（通道一工具仿真，仅有脚手架）：工具能力边界在 design D7 写清，两边互不实现对方链路。
- `add-multimodal-image-input`（仅有脚手架）：非文本 input part 的归属 change；本 change 对图片/文件 part 一律 400。
- `add-contracts-neutral-artifacts`（已归档）：OpenAPI 中立工件与路由一致性测试机制；本 change 一期不登记推理面 OpenAPI，若 apply 期决定登记，须按该 change 的双向一致性测试模式补测试并更新 OpenAPI 文件集合断言。

## Impact

- 代码主落点：`services/seat-router/src/` 新增 `routes/responses-dispatch.ts`（处理器与翻译 sink）、`protocol/responses-normalize.ts`（请求归一与字段策略）、`protocol/responses-translate.ts`（对象/SSE 翻译与事件状态机）及对应 `test/unit`、`test/integration`；`app.ts` 的 `InferenceRouteDeps` 与 `registerInferenceRoutes` 增加 responses 处理器选路，`server.ts` 装配一处。
- 共享包：本 change 默认不修改 `shared/admission`（见 design D8，2026-12-28 评审裁定路由级 errorHandler 为默认方案），401/429 `type` 细化与 `param` 字段仅在 `/v1/responses` 路由作用域内生效，chat 路径与 assistant-adapter 既有信封零影响；shared/admission 全局信封增量（`param` 键、默认 type 细化）从本期移除，登记为后续可选任务。
- 配置：新增可选 `RESPONSES_COMPAT_DROP_UNSUPPORTED`（默认 false 严格）；默认部署行为不变，`deploy/` 模板仅在需要暴露开关时加可选 env，无强制部署变更。
- 契约：不新增平台错误码，不新增台账事件/指标/关联头；`param` 是 OpenAI 信封既有字段的补齐，`x-jupiter-unapplied-params`/`x-jupiter-dropped-fields` 是响应头增量（沿用 assistant-adapter `x-jupiter-dropped-params` 先例）。
- 验收：本地 `openspec validate add-openai-responses-api --strict`、seat-router vitest 全绿、shared/admission 与 assistant-adapter 回归（默认零改动通过）；真机 Responses 冒烟 BLOCKED-ON add-seat-dispatch 5.2 通过（New API 渠道「璇坐席」真机绿）与用户明确批准烧额度。
