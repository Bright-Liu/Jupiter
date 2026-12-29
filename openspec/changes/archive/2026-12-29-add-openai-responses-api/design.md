# Design

## Context

- 路由现状：`services/seat-router/src/app.ts:60-64` 的 `INFERENCE_ROUTE_PATHS` 已登记 `/v1/responses`；`app.ts:79-85` 的 `placeholderHandler` 对全部路径抛 501 `model_dispatch_not_implemented`；`app.ts:91-98` 的 `registerInferenceRoutes` 只对 `/v1/chat/completions` 且 `deps.dispatch` 存在时挂真实处理器，`/v1/responses` 与 `/v1/messages` 恒为占位。
- 可复用派发链：`routes/chat-dispatch.ts:167-274` 的 `createChatCompletionsHandler` 已实现 caller 守卫、`resolveSessionKey` 会话键、三信号 AbortController、`DispatchService.dispatchRound` 调用与 completed/cancelled/timeout/upstream_error 终态映射；`scheduling/dispatch-service.ts:96-118` 的 `DispatchRoundRequest` 内容面只有 `model/messages/stream` 加调度字段；`scheduling/seat-agent.ts:24-55` 的 `SeatDispatchRequest` 同构。
- 上游转发白名单冻结：seat-agent `src/server.ts:373-378` 转发 agy-shell 的请求体仅 `{model, messages, stream}`（关联字段走 header），temperature/tools/stream_options 等均不转发。add-seat-dispatch proposal 已明确「通道二 OpenAI 参数透传扩展（tools 等）若后续需要，另行立 change」。
- 上游回程事实：agy-shell `src/openai-translate.ts:198-220` 的 `toOpenAiUsage` 产出 chat usage（`prompt_tokens`/`completion_tokens`/`total_tokens` 与可选 `prompt_tokens_details.cached_tokens`、`completion_tokens_details.reasoning_tokens`）；流式 usage 帧仅在请求带 `stream_options.include_usage:true` 时写入 SSE（`openai-translate.ts:261,303-307,326`），而 seat-agent 白名单不传该字段，因此**一期流式生产回程通常无 usage**；非流式 JSON 在 `result.usage` 存在时带 usage（`agy-shell/src/server.ts:427-441`）。
- 通道二用量权威口径：`shared/contracts/src/ledger-event.ts:72-80` 的 channel2Usage 五项 token 字段为 `prompt_tokens`、`candidates_tokens`、`thoughts_tokens`、`cached_tokens`、`total_tokens`（外加 `quotatype`）；agy `src/usage.ts` 已有「缺量返回 missing、不填零」纪律。
- 错误信封现状：`shared/admission/src/error-handler.ts:50-57` 输出 `{error:{message,type,code,request_id}}`，无 `param`；`shared/admission/src/errors.ts:84-87` 默认 type 按状态推导（<500 为 `invalid_request_error`，否则 `service_error`），故 401/429 当前也落 `invalid_request_error`。`identity_unavailable` 是 `shared/contracts/src/error-codes.ts:138` 的 draft 码，add-seat-dispatch D3 已裁决 HTTP 出口不使用它，无身份用注册码 `model_dispatch_unavailable`（503）。
- 测试基座：`test/unit/chat-dispatch.test.ts` 用 `buildApp()` + `registerInferenceRoutes` + stub admission + stub `ChatDispatchPort` + 手动驱动 sink，不依赖 PG/Redis；fastify `app.inject` 可直接断言 SSE 文本与响应头。

## Goals / Non-Goals

**Goals:**

- `/v1/responses` 在 seat-router 内完成 Responses 协议适配，复用同一准入链、DispatchService、会话键、取消与租约生命周期，不另建派发链。
- 交付无服务端状态文本子集的非流式对象与严格九段 SSE 事件序列，含可快照的确定性输出。
- 对无状态边界、高级字段、用量缺失、错误映射给出可测试的明确裁决，不静默丢字段、不伪造计量。

**Non-Goals:**

见 proposal.md `## Non-goals`。设计上额外明确：不修改 seat-agent 与 agy-shell 代码（流式 usage 缺口以诚实 null 处理并记录后续 change）；不做响应存储；不改 `/v1/chat/completions` 既有字节直通与错误映射。

## Decisions

### D1 总体形态：seat-router 内的协议适配层

新增三个模块与一个处理器工厂：

- `src/protocol/responses-normalize.ts`：请求归一、字段策略、校验与 `param` 定位。
- `src/protocol/responses-translate.ts`：chat completion JSON → Responses 对象；chat chunk SSE → Responses 事件状态机；usage 映射。
- `src/routes/responses-dispatch.ts`：`createResponsesDispatchHandler(deps)`，装配归一、会话键、AbortController、sink 与终态映射。

数据流：

```
client (OpenAI Responses 线)
  → correlationHook（全局）
  → admission preHandler（callerAuth → modelAuth → RPM → concurrency，同一实例）
  → responses handler
      normalizeResponsesRequest(body) → { messages, stream, unappliedParams, droppedFields }
      resolveSessionKey(...)（复用）
      dispatchRound({ callerId, model, correlationId, session, attemptId,
                      messages: canonical, stream, signal, timeoutMs, sink })
        → DispatchService → HttpSeatAgent → seat-agent → agy-shell
      回程：
        stream:false → BufferingSink 收完整 JSON → chatCompletionToResponses → reply.send
        stream:true  → ResponsesStreamSink 解析 chat SSE → 状态机写 Responses SSE
  → 租约由既有 onResponse/onError/onRequestAbort 钩子释放
```

`app.ts` 的 `InferenceRouteDeps` 增加可选 `responses` 处理器；`registerInferenceRoutes` 对 `/v1/responses` 优先挂它，缺省维持 501 占位。`server.ts` 用同一个 `DispatchService` 装配 responses 处理器。MUST NOT 新建第二套调度客户端、准入钩子或取消端点。

### D2 请求归一化（input normalization）

归一算法（纯函数，禁止修改入参）：

1. 取 `model`（字符串，缺失由准入 modelAuth 以 403 拒绝，处理器不重复鉴权）。
2. `input` 为字符串：生成单条 `{type:'message', role:'user', content:[{type:'input_text', text}]}` 中间 item，再走 item 归一。
3. `input` 为数组：逐项处理。只接受 `type:'message'`（或缺省 type 但具备 role/content 的对象，按 message 宽容处理）；其余 item 类型（`reasoning`、`function_call`、`function_call_output`、`item_reference` 等）一期 400，`param:"input"`，message 点名 `input[i].type`。
4. message item 的 `role` 接受 `user/assistant/system/developer`；`developer` 归一为 `system`；未知 role 400 `param:"input[i].role"`。
5. `content` 为字符串：直接作为该消息文本。`content` 为数组：仅接受 `type:'input_text'` 与 `type:'output_text'` 的 part，取 `text`（字符串、非空白）按序以 `\n` 拼接；出现 `input_image`/`input_file`/其他 part 一律 400 `param:"input[i].content[j].type"`（归属 add-multimodal-image-input）。
6. `instructions` 为非空字符串时，在消息数组**最前**插入 `{role:'system', content: instructions}`；若 input 本身含 system/developer 消息，顺序为 instructions 首条、其余按原序。`instructions` 非字符串（null 除外）400 `param:"instructions"`。
7. 最终 canonical 消息为 `{role: 'user'|'assistant'|'system', content: string}`（文本拍平），与 `chat-dispatch.ts` 的 `contentText` 提取口径一致，agy-shell 对纯字符串 content 支持最稳。
8. 归一后消息数组为空或全部文本为空白 → 400 `param:"input"`。
9. 会话键：复用 `extractPromptFingerprint(canonicalMessages)` 与 `resolveSessionKey`；两段皆缺抛 `SchedulingInputError`（400 `invalid_scheduling_input`），与 chat 路径同输入同 digest。

归一输出除 `messages` 外还产出 `unappliedParams`（D3）与 `droppedFields`（D6），供处理器写响应头。

### D3 Responses ↔ canonical 字段映射

请求字段处置表：

| Responses 字段 | 一期处置 | 去向 / 理由 |
| --- | --- | --- |
| `model` | 接受，必填（准入兜底） | `dispatchRound.model`，响应回显 |
| `input` | 归一（D2） | canonical `messages` |
| `instructions` | 提升为 system | canonical `messages` 首条 |
| `stream` | 布尔校验，缺省 false | `dispatchRound.stream`，决定回程模式 |
| `temperature` `top_p` `max_output_tokens` `stop` `seed` `presence_penalty` `frequency_penalty` | 校验类型/范围；接受但**不转发** | 白名单冻结（Context）；进 `unappliedParams` 与 `x-jupiter-unapplied-params` 头 |
| `store` | 仅缺省/false 合法 | 见 D5 |
| `previous_response_id` | 仅 null/缺省合法 | 见 D5 |
| `tools` `tool_choice` `reasoning` `text.format` `include` `parallel_tool_calls` | 识别不执行 | 严格 400 或开关丢弃，见 D6 |
| `metadata` `user` `prompt_cache_key` 等未知/扩展字段 | 容忍忽略 | 不报错（OpenAI 前向兼容）、不转发、不进 unapplied 头；debug 日志只记键名不记值 |

采样字段校验要点：`temperature` 数值且 0≤t≤2；`top_p` 0≤p≤1；`max_output_tokens` 正整数；`stop` 非空字符串或非空字符串数组（元素为字符串）；`seed` 整数。非法一律 400 且 `param` 为字段名（嵌套错误取最外层字段）。

「接受但不生效」的诚实机制：响应头 `x-jupiter-unapplied-params` 列出本次实际出现且未透传的采样字段名（逗号分隔，排序稳定），并写一条结构化 info 日志（caller_id、字段名，不含值）。MUST NOT 把它们加进 `DispatchRoundRequest` 或 seat-agent 请求体。端到端透传（含 `max_output_tokens` 对截断的真实控制）留给后续参数透传 change。

非流式响应映射（`chatCompletionToResponses`）：

| Responses 字段 | 来源 |
| --- | --- |
| `id` | 新生成 `resp_<uuid>`（不透传 chatcmpl id） |
| `object` | 常量 `"response"` |
| `created_at` | 优先复用上游 `created`，缺失用注入时钟的秒级时间 |
| `status` | 由 `choices[0].finish_reason` 映射，见下表 |
| `model` | 请求 model（agy 回显值同口径） |
| `output[0].type/id/status/role` | `"message"` / `msg_<uuid>` / 与 response status 对齐 / `"assistant"` |
| `output[0].content[0]` | `{type:"output_text", text: choices[0].message.content ?? "", annotations:[]}` |
| `store` | 常量 `false` |
| `usage` | D7 映射；缺量为 `null` |
| `incomplete_details` | 仅 incomplete 时出现，见下表 |

finish_reason / 异常映射：

| 上游情况 | Responses 终态 |
| --- | --- |
| `stop`（含缺省正常结束） | `status:"completed"` |
| `length` | HTTP 200，`status:"incomplete"`，`incomplete_details:{reason:"max_output_tokens"}` |
| `content_filter` | HTTP 200，`status:"incomplete"`，`incomplete_details:{reason:"content_filter"}` |
| 未请求工具却出现 `tool_calls`、或 content 为 null/空且无正常 finish | 上游契约异常：非流式走 502 `model_dispatch_upstream_error`；流式已发头后发 `response.failed` |

### D4 SSE 状态机与事件对照表

每个回合生成一次 `responseId=resp_<uuid>` 与 `messageItemId=msg_<uuid>`，全部事件共用；时间戳由注入 `now()` 产生，测试注入固定值保证快照稳定。

懒启动时机：`ResponsesStreamSink.onHeaders` 被调用（上游 2xx 响应头到达）时，立即 `reply.hijack()`、写 200 与 SSE 头（经 `reply.getHeaders()` 带出 correlationHook 的两个关联头），并依次发射 `response.created`（response.status=`in_progress`）、`response.in_progress`、`response.output_item.added`（item：message/`in_progress`/空 content）、`response.content_part.added`（part：output_text/空串/annotations）。这样即使首个文本帧延迟或为空，事件序列前缀仍确定。

chat chunk → Responses 动作：

| 上游 chat SSE 信号 | Responses 动作 |
| --- | --- |
| 首个 `delta.role`（或首个 chunk） | 前缀四事件已在 onHeaders 发出，此处 no-op |
| `delta.content` 非空字符串 | 累积全文，发 `response.output_text.delta`（`delta` 为该片段） |
| `delta.reasoning_content` | 不转写为 reasoning item（无加密回放能力），仅忽略文本；其 token 仍由 usage 帧映射 |
| `delta.tool_calls` | 置 `toolSeen`；不产生 output item（一期未请求工具，见 D3 异常映射） |
| 独立 usage 帧（`chunk.usage`） | 保存为 `finalUsage`，不立即发事件 |
| finish chunk（`choices[0].finish_reason`） | 记录 finishReason；在 `[DONE]`/`end` 时收敛终态 |
| 错误帧 `{error:{message,code}}` | 已发头：发 `response.failed`（response.status=`failed`、error 摘要）后收尾；未发头：抛错走全局错误信封 |
| `data: [DONE]` 或 sink.end | 幂等收敛：发 `response.output_text.done`（全文）→ `response.content_part.done`（完整 part）→ `response.output_item.done`（completed/incomplete message）→ `response.completed` 或 `response.incomplete` |

happy path 事件序列（与 spec 场景一一对应）：

```text
event: response.created
data: {"type":"response.created","response":{"id":"resp_r1","object":"response","status":"in_progress", ...}}

event: response.in_progress
data: {"type":"response.in_progress","response":{...}}

event: response.output_item.added
data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_m1","type":"message","status":"in_progress","role":"assistant","content":[]}}

event: response.content_part.added
data: {"type":"response.content_part.added","item_id":"msg_m1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"","annotations":[]}}

event: response.output_text.delta
data: {"type":"response.output_text.delta","item_id":"msg_m1","output_index":0,"content_index":0,"delta":"你好"}

event: response.output_text.done
data: {"type":"response.output_text.done","item_id":"msg_m1","output_index":0,"content_index":0,"text":"你好"}

event: response.content_part.done
data: {"type":"response.content_part.done","item_id":"msg_m1","output_index":0,"content_index":0,"part":{"type":"output_text","text":"你好","annotations":[]}}

event: response.output_item.done
data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_m1","type":"message","status":"completed","role":"assistant","content":[{"type":"output_text","text":"你好","annotations":[]}]}}

event: response.completed
data: {"type":"response.completed","response":{"id":"resp_r1","object":"response","status":"completed","output":[...],"usage":{...}}}
```

分帧器必须处理：一次 write 含多帧、一帧跨多次 write（半包缓冲到 `\n\n`）、`\r\n\r\n` 兼容、注释/心跳行（以 `:` 开头）忽略、`data:` 多行按 SSE 规范拼接（agy 实际为单行 JSON）。终态收敛 MUST 幂等：`[DONE]` 与 sink.end 都可能触发，用 `settled` 标志保证 done/completed 只发一次；raw write 全部带 `writableEnded`/`destroyed` 防护，复刻 `ReplyContentSink`。

### D5 无状态裁决：store 与 previous_response_id

- 本 change 只支持 `store:false` 语义：服务端不写 response 存储，不提供 `GET/DELETE /v1/responses/:id` 与列表。
- `store` 缺省按 false 处理（OpenAI 官方缺省为 true，但本兼容子集只有一种模式；响应显式回 `"store":false` 做诚实告知）。显式 `store:true` → 400 `invalid_request`，`param:"store"`，message 明确「本端点为无状态文本子集，仅支持 store:false，多轮请在 input 携带完整历史」。
- 非空 `previous_response_id`（字符串且 trim 后非空）→ 400，`param:"previous_response_id"`，message 说明不支持服务端续接及全量重放替代；`null`/缺省放行。
- 这两个字段**不在**兼容丢弃开关的可丢弃名单：丢弃等于静默承诺状态能力，违反「不得静默丢字段」。
- 注意区分：调度侧粘滞（sessionKey → 身份绑定）仍然存在且每轮生效，它不是 OpenAI response 状态；客户端不带 `previous_response_id` 也能靠确定性 sessionKey 复用同一坐席身份。

### D6 高级字段策略与工具边界

三档处置：

1. **采样类普通字段**：按 D3 校验并接受（未透传由 unapplied 头告知）。
2. **已知高级字段**：`tools`、`tool_choice`、`reasoning`（含 `effort`/`encrypted_content`）、`text.format`（含 json_schema）、`include`、`parallel_tool_calls`。默认严格模式（`RESPONSES_COMPAT_DROP_UNSUPPORTED` 缺省 false）下，只要出现非空/生效值，在派发前 400，`param` 取首个越界字段的精确路径（如 `tools[0].type`、`text.format`、`reasoning.effort`）；未知 `tools[*].type` 在严格模式同样 400 且 message 点名类型，MUST NOT 静默忽略。
3. **显式兼容开关**：`RESPONSES_COMPAT_DROP_UNSUPPORTED=true` 时，第 2 档整字段从归一后的请求移除（不转发上游），字段名进 `droppedFields`，响应写 `x-jupiter-dropped-fields: <逗号分隔>` 并写结构化日志（沿用 assistant-adapter `x-jupiter-dropped-params` 先例）。开关是部署方的显式兼容选择，不是静默行为；它不改变 input 内 part 的裁决，也不放开 D5 的两个状态字段。

边界（与并行/后续 change）：

- `add-adapter-tool-simulation` 是**通道一** assistant-adapter（GE/adapter 链路）的工具仿真；本 capability 在**通道二** seat-router，复用 DispatchService 到 agy 的链路，两者服务、派发链、身份池均不同，本 change 不实现任何仿真逻辑。
- 通道二真正的工具透传/执行需要后续 change 扩展 `SeatDispatchRequest` 与 seat-agent 转发白名单（agy-shell 已有 `buildTools` 与 `tool_calls` 流式/收集能力可复用），届时再补 Responses `tools` ↔ chat `tools` 双向翻译、`function_call`/`function_call_output` input item 与工具轮次状态机。
- 内置工具 `web_search`/`file_search`/`computer_use`/`code_interpreter` 一期均不实现；严格模式 400，开关模式随整个 `tools` 字段丢弃（仍不执行）。
- `reasoning.encrypted_content` 加密回放与跨轮思维链不做；`include:["reasoning.encrypted_content"]` 在严格模式按 `include` 越界 400。
- 非文本 input part（图片/文件/音频）归 `add-multimodal-image-input`，任何模式下都 400（它们位于必须归一的 input 内，丢弃会改写用户消息语义）。

### D7 usage 映射

seat-router 实际能解析的是回程 chat usage（agy `toOpenAiUsage` 线格式）；台账五项是权威语义口径，未来若 dispatch 结果携带结构化 usage 则以五项为准。两套来源映射到同一 Responses `usage` 形状：

| Responses 字段 | 通道二台账五项 | chat 回程线字段 |
| --- | --- | --- |
| `input_tokens` | `prompt_tokens`（归一后含缓存读） | `prompt_tokens` |
| `input_tokens_details.cached_tokens` | `cached_tokens` | `prompt_tokens_details.cached_tokens` |
| `output_tokens` | `candidates_tokens + thoughts_tokens` | `completion_tokens`（OpenAI 口径已含 reasoning） |
| `output_tokens_details.reasoning_tokens` | `thoughts_tokens` | `completion_tokens_details.reasoning_tokens` |
| `total_tokens` | `total_tokens` | `total_tokens` |

黄金数值例（与 spec 场景一致）：prompt=120、candidates=50、thoughts=10、cached=20、total=180 → input=120、cached=20、output=60、reasoning=10、total=180，满足 120+60=180。

自洽规则：优先信任 `total_tokens`；若 `input+output ≠ total`（旧代口径差异，见 agy `usage.ts` 文件头），以 total 为准，不改动 total，不伪造明细。明细子对象仅在对应值 >0 时输出（与 `toOpenAiUsage` 同法），为 0/缺省省略。

缺失处理（诚实口径）：上游无 usage 字段、usage 全零（agy 纪律视为 missing）、FakeSeatAgent 未驱动 usage 时，Responses `usage` 为 `null`（非流式对象与 `response.completed.response` 一致），MUST NOT 填 `{0,0,0}` 冒充计量，MUST NOT 编造 cached/reasoning。已知缺口：一期流式经白名单拿不到 usage 帧（Context），真机任务 5.6 核实 agy 实际行为；若需要流式计量，后续 change 二选一：seat-agent 转发 `stream_options.include_usage`，或 agy-shell 在终帧无条件带 usage。

### D8 错误映射与信封

默认方案（2026-12-28 评审裁定）：路由级 errorHandler，不动 shared/admission。

在 `/v1/responses` 路由选项注册路由级 errorHandler（Fastify 支持 route 级 errorHandler，覆盖该路由含 preHandler 抛出的错误），复用共享 `AppError` 的 code/status/retryAfter、correlation 响应头、`rejectionCode` 写入与日志逻辑（抽公共函数或薄包装，不复制准入链），仅在路由内完成 type 表与 `param`（Responses 校验错误类型携带字段路径）；默认 type 推导为 401 → `authentication_error`、429 → `rate_limit_error`、其余 <500 → `invalid_request_error`、≥500 → `service_error`（显式 `init.type` 仍最高优先）。该方案与 proposal Non-goals「chat 路径错误映射与字节直通保持原样」的承诺一致：shared/admission 全局信封零改动，chat 路径与 assistant-adapter 既有信封断言零影响。

后续可选任务（登记，不在本期实施）：`shared/admission/src/errors.ts` 的 `AppErrorInit`/`AppError` 增可选 `param`、`error-handler.ts` 信封补 `param` 并细化 401/429 默认 type 推导；属向后兼容增量，消费方含 assistant-adapter，实施时须独立评审并跑 seat-router 与 assistant-adapter 全量测试，精确信封快照仅允许「新增 param 键」与「401/429 type 修正」两类差异。该增量 MUST NOT 夹带进本 change。

完整映射表（Responses 面）：

| 来源 | HTTP | code | type | Retry-After |
| --- | --- | --- | --- | --- |
| 缺/坏 Bearer（caller-auth） | 401 | `caller_api_key_required` / `caller_api_key_invalid` | `authentication_error` | 无 |
| 停用 caller | 403 | `caller_disabled` | `invalid_request_error` | 无 |
| 模型/来源未授权 | 403 | `model_not_allowed` / `source_ip_not_allowed` | `invalid_request_error` | 无 |
| RPM / 并发超限 | 429 | `caller_rpm_limit_exceeded` / `caller_concurrency_limit_exceeded` | `rate_limit_error` | 正整数（既有） |
| 准入存储故障 | 503 | `admission_store_unavailable` | `service_error` | 有（既有） |
| Responses 归一/字段校验 | 400 | `invalid_request`（带 `param`） | `invalid_request_error` | 无 |
| 会话指纹缺失 | 400 | `invalid_scheduling_input`（带外码 + 显式 400） | `invalid_request_error` | 无 |
| 无候选身份/占用失败 | 503 | `model_dispatch_unavailable` | `service_error` | `error.retryAfterSeconds` |
| 上游 400（seat-agent 透传） | 400 | `invalid_request` | `invalid_request_error` | 无 |
| 上游 429（dispatch outcome） | **429** | `model_dispatch_upstream_error`（显式 status/type 覆盖） | `rate_limit_error` | 有则透传 |
| 回合超时 | 504 | `model_dispatch_timeout` | `service_error` | 无 |
| 其余上游错误 | 502 | `model_dispatch_upstream_error` | `service_error` | 无 |
| 未预期异常 | 500 | `internal_error` | `service_error` | 无 |

两条裁决说明：

- `identity_unavailable` 是 draft 码（Context），MUST NOT 出现在 Responses 错误体；语义对应物是已注册的 `model_dispatch_unavailable`，与 add-seat-dispatch D3 一致。
- 上游 429 在 Responses 面回程 429（OpenAI 客户端按 rate limit 重试），与 chat 路径当前统一回 502 的行为有意分歧：chat 已按 add-seat-dispatch 测试固化，本 change 不改 chat；FaultHandler 对身份的 429 处置在 DispatchService 收尾时已完成，回程状态不影响调度侧封号/冷却。

流式已发响应头后的错误无法改 HTTP 状态：翻译器发 `response.failed` 终态事件（含 `error.code/message` 摘要，不透出堆栈与上游敏感文本）后结束流；取消导致的断连按 D9 静默收尾。所有错误路径由共享错误处理器保证 `X-Request-Id`/`X-Oneapi-Request-Id` 与 `request_id` 一致（`error-handler.ts:64-66`）。

### D9 准入、取消与关联复用

- `/v1/responses` 以 `{ preHandler: deps.admission }` 注册，`deps.admission` 是 `server.ts` 已创建的同一个 `createAdmissionHook` 实例；处理器内不再做 key/model/RPM/并发判断。
- 租约释放完全依赖共享生命周期钩子（pipeline 注释中的 onResponse/onError/onRequestAbort 幂等 release），Responses 处理器不手动 release。
- 取消：复刻 `chat-dispatch.ts:191-198`——`AbortController` + `reply.raw` close（未正常结束时）+ `request.raw` aborted/error 三信号收敛；`signal` 传入 `dispatchRound`，DispatchService 负责竞速超时与按 attemptId 调 seat-agent cancel；MUST NOT 新写取消 HTTP 调用。cancelled outcome 在未发头时静默结束（连接已不存在），已发头时幂等截断 sink。
- 关联：correlationHook 是全局 onRequest，已在 `reply` 置两个关联头；流式 hijack 写头时用 `reply.getHeaders()` 原样带出（`ReplyContentSink.onHeaders` 同款），保证 SSE 首帧响应头也有 `X-Request-Id`。SSE 事件体内的 `id`/`item_id` 是响应对象标识，与请求关联 ID 不同源、不互相替代。

### D10 测试策略

- **纯函数单测**（`test/unit/responses-normalize.test.ts`、`responses-translate.test.ts`、`responses-usage.test.ts`）：D2 归一形态表、字段策略与开关、finish 映射、usage 黄金例与缺量、SSE 分帧半包。
- **快照测试**（`test/unit/responses-sse-snapshot.test.ts` + `test/fixtures/responses/*.snap`）：固定 `resp_r1`/`msg_m1`/created_at，断言九段事件的 `event:` 行与 `data:` JSON 逐字一致；覆盖 completed/incomplete/failed 三终态与含/不含 usage 两组。
- **fastify inject 集成**（`test/integration/responses-dispatch.test.ts`）：沿用 chat-dispatch.test.ts 的 stub admission + stub port + 手动 sink 驱动；覆盖 spec 全部场景：非流式成功、流式序列、400（store/previous_response_id/工具/非文本 part/空 input/非法采样值）、401/403/429、503 无身份、上游 429/超时、取消断连、关联头、租约释放。
- **共享包回归**：若做 D8 推荐增量，跑 `shared/admission`（含 error-handler 测试）、seat-router `test/unit/errors.test.ts` 与 assistant-adapter 全量测试。
- **契约纪律**：不新增错误码；`openspec validate add-openai-responses-api --strict` 必须通过（注意 strict 下 Requirement 描述超 500 字符为 WARNING 即失败，需求细节放本 design）。
- **真机验收**：BLOCKED-ON add-seat-dispatch 5.2 通过（New API 渠道「璇坐席」真机绿，含 ≥1 ready 身份）与用户明确批准烧额度；按 tasks 5.5/5.6 执行并回填，未实测项保持 BLOCKED。

## Risks / Trade-offs

- [一期流式通常拿不到 usage，completed 事件 usage 为 null] → 诚实 null + 真机核实；计量缺口由后续 stream_options/终帧带量 change 补齐，不伪造。
- [采样参数被接受但不生效] → `x-jupiter-unapplied-params` 头 + 日志 + 本 design 明示；端到端透传归后续 change，避免改冻结白名单。
- [OpenAI Responses 演进快，子集翻译易漂移] → 锁定文本子集与九段序列，黄金快照守护；未知字段容忍忽略，高级字段严格/开关双模式。
- [与 add-anthropic-messages-api 同占 seat-router 与共享信封] → 串行合并（messages 先合、本 change rebase 后合）；双方信封差异各自在路由作用域内实现，均不改 shared/admission 全局 error-handler，避免双重改造与共享面回归。
- [路由级 errorHandler 与全局处理器行为漂移] → 复用共享 AppError 与 correlation/rejectionCode 逻辑（抽公共函数或薄包装），spec 全部场景同判；shared/admission 全局增量已移出本期，assistant-adapter 精确断言零影响。
- [上游出现 reasoning_content/tool_calls 而子集不支持] → reasoning 不转写；未请求工具的 tool_calls 按异常终态处理，不伪造文本或工具执行。
- [真机 BLOCKED，FakeSeatAgent 脚本无法覆盖真实 agy SSE 全部帧形态] → 5.6 要求把真机差异（尤其 usage 帧、错误帧、事件粒度）回填本文件与快照，未验证不勾销。

## Migration Plan

- 无数据库/schema 迁移，无数据变更。
- 默认配置下，装配了 dispatch 栈（`SEAT_AGENT_URL`/`SEAT_AGENT_SERVICE_TOKEN`/`POD_ID` 三要素齐全）的部署在合并后 `/v1/responses` 从 501 变为可用；未装配 dispatch 栈时维持 501 占位，与 chat 的装配开关哲学一致。
- 可选 env `RESPONSES_COMPAT_DROP_UNSUPPORTED` 默认 false（严格）；仅当真实客户端（如 New API Responses 渠道）默认发送 reasoning/tools 等字段且部署方选择纯文本兼容时显式置 true。
- 回滚：server.ts 移除 responses 处理器装配（回落 501）或镜像回退；无持久化状态需要清理。
- 部署物：一期无强制 `deploy/` 改动；若暴露开关，在 `deploy/k8s/seat-router.yaml` ConfigMap 与 README 占位符清单加可选 env（无 Secret）。

## Open Questions

- 真机 agy-shell 流式终帧是否实际携带 usage（决定是否立「seat-agent 透传 stream_options 或 agy 终帧带量」后续 change）：tasks 5.6 核实。
- New API Responses 渠道真实请求的字段集合（是否默认带 `store`/`reasoning`/`tools`）：真机冒烟抓形态回填；若默认严格导致渠道测试失败，再评审开关默认值或字段级放宽，默认值变更不直接夹带进本 change。
- 是否为推理面登记 OpenAPI：当前 `shared/contracts/openapi/` 仅 admin-api.yaml 与 ledger-api.yaml，且契约中立化测试钉死文件集合；若接入方或 Go 重构需要推理面中立契约，另立契约 change 并补双向一致性测试。
- `created_at` 优先复用上游 `created` 还是统一用网关时钟：实现期按快照稳定性决定（预期二者秒级一致），不影响 spec 场景。
