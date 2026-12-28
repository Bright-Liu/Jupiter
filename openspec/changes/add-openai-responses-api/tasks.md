# Tasks

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

> 实施纪律：本 change 与 add-anthropic-messages-api 同占 `services/seat-router/`，MUST 串行合并（messages 先合、本 change rebase 后合），开工前先确认对方状态。本地验证只跑 vitest 单测与 fastify inject fake 集成；真实链路验收 BLOCKED-ON add-seat-dispatch 5.2 通过（New API 渠道「璇坐席」真机绿）与用户烧额度确认。

## 1. 请求归一化与契约

- [ ] 1.1 新建 `services/seat-router/src/protocol/responses-normalize.ts`：实现 `normalizeResponsesRequest(body)`，覆盖 `input` 字符串→单条 user 消息、input item 数组（message item 的 role/content）、content 为字符串或 `input_text`/`output_text` parts 的拼接（多 part 以 `\n` 连接）、`instructions` 提升为首条 system、`developer`→`system` 角色归一；输出 canonical `{role, content}` 消息数组与归一报告。预期纯函数单测覆盖全部形态，断言不修改入参。
- [ ] 1.2 实现归一校验与 400 语义：缺失/空 `input`、空消息数组、归一后无文本、非法 role/content 形状抛带 `param` 的 400（`invalid_request`）；非文本 part（`input_image`/`input_file` 等）与语义型 item（`function_call`/`function_call_output`/`reasoning`/`item_reference`）一律 400 并点名类型，错误信息说明归属后续 change。预期单测逐类断言错误码、statusCode 与 `param`。
- [ ] 1.3 实现无状态字段裁决：`store` 仅接受缺省/false；显式 `store:true` 抛 400（`param:'store'`，message 说明无状态子集）；非空 `previous_response_id` 抛 400（`param:'previous_response_id'`）；`previous_response_id:null` 放行。预期即使兼容开关开启这两类仍抛错的钉测。
- [ ] 1.4 实现高级字段策略：识别 `tools`/`tool_choice`/`reasoning`/`text.format`/`include`/`parallel_tool_calls`；默认严格模式对非空越界字段抛 400 并在 `param` 点名首个字段，未知 `tools[*].type` 一律 400（路径形如 `tools[0].type`）；新增配置 `RESPONSES_COMPAT_DROP_UNSUPPORTED`（`config.ts` 布尔，默认 false），开启时按 design D7 白名单移除字段并产出 `droppedFields` 列表；内置工具四类与非文本 part 不在可丢弃名单。预期严格/丢弃两模式表驱动单测。
- [ ] 1.5 采样字段校验与诚实标注：校验 `temperature`（数值 0-2）、`top_p`（0-1）、`max_output_tokens`（正整数）、`stop`（非空字符串或字符串数组）、`seed`（整数）等形状，非法值 400 带 `param`；合法但受派发白名单冻结未透传的字段名进入 `unappliedParams` 列表，由处理器写 `x-jupiter-unapplied-params` 响应头（逗号分隔）与一条结构化日志；MUST NOT 把这些字段加入 `SeatDispatchRequest`/seat-agent 转发体。预期单测断言非法值拒绝、合法值的未应用清单准确。
- [ ] 1.6 会话键复用：归一后消息直接喂既有 `extractPromptFingerprint`（可从 `routes/chat-dispatch.ts` 导出或移至 `protocol/` 共享）与 `resolveSessionKey`；指纹两段皆缺时沿用 `SchedulingInputError`→400。预期与 chat 路径同输入同 session digest 的一致性单测。

## 2. 非流式响应

- [ ] 2.1 新建 `services/seat-router/src/protocol/responses-translate.ts`：实现 `chatCompletionToResponses(completion, ctx)`，把 `choices[0].message.content` 翻译为 Responses 对象：`id:"resp_<uuid>"`、`object:"response"`、`created_at` 秒级、`status:"completed"`、`model` 回显、`output:[{type:"message",id:"msg_<uuid>",status:"completed",role:"assistant",content:[{type:"output_text",text,annotations:[]}]}]`、`store:false`、usage 按任务 4.4 映射；ID 生成注入时钟/random 便于快照稳定。预期纯函数单测固定 UUID/时间桩后对象逐字段断言。
- [ ] 2.2 实现终态映射：`finish_reason:"length"`→HTTP 200 但 `status:"incomplete"`、`incomplete_details:{reason:"max_output_tokens"}`；`content_filter`→`incomplete`/`content_filter`；未请求工具却出现 `tool_calls` 或 content 为空→按上游契约异常走 502 `model_dispatch_upstream_error`，不伪造文本完成。预期表驱动单测覆盖 stop/length/content_filter/tool_calls/空 content。
- [ ] 2.3 新建 `routes/responses-dispatch.ts` 处理器工厂 `createResponsesDispatchHandler(deps)`：复刻 chat 处理器的 caller 守卫、AbortController 三信号收敛、attemptId 生成、`dispatchRound` 调用与 outcome 映射；非流式使用缓冲 sink（收集上游 JSON 字节，completed 后翻译并 `reply.send`，不提前 hijack）。预期处理器单测用 stub dispatch 断言派发请求仅含白名单字段且 `messages` 为归一结果。
- [ ] 2.4 路由接线：`app.ts` 的 `InferenceRouteDeps` 增可选 `responses` 处理器，`registerInferenceRoutes` 对 `/v1/responses` 优先挂该处理器、缺省维持 501 占位（`/v1/messages` 占位不动）；`server.ts` 仿 `dispatchHandler` 装配 responses 处理器（同一 `DispatchService` 实例与 `roundTimeoutMs`）。预期装配缺省时 `/v1/responses` 仍为 501 的回归测试，`/v1/chat/completions` 行为零变化。

## 3. 流式事件

- [ ] 3.1 在 `responses-translate.ts` 实现 SSE 分帧器与 chat chunk 解析器：按 `\n\n` 切帧、处理跨 write 的半包残留、解析 `data: ` JSON 与 `data: [DONE]`，忽略心跳/注释行；畸形帧按上游错误终态处理且不向客户端透传原始错误文本。预期分帧单测覆盖逐字节写入、多帧合写、半包、`[DONE]`。
- [ ] 3.2 实现 Responses 事件状态机（严格九段 happy path）：`response.created`→`response.in_progress`→`response.output_item.added`(message,in_progress)→`response.content_part.added`(output_text,空串)→多个 `response.output_text.delta`→`response.output_text.done`(全文)→`response.content_part.done`(完整 part)→`response.output_item.done`(completed message)→`response.completed`(最终 response 含 usage)；每帧输出 `event: <type>\ndata: {type,...}\n\n`，`item_id`/`output_index:0`/`content_index:0` 全程一致。预期事件类型序列与载荷的黄金快照测试（夹具放 `test/fixtures/responses/`）。
- [ ] 3.3 实现流式翻译 sink `ResponsesStreamSink`（实现 `RoundContentSink`）：首次 `onHeaders` 时 `reply.hijack()` 并写 200 响应头（`content-type:text/event-stream` + correlationHook 已设的 `X-Request-Id`/`X-Oneapi-Request-Id`），`write` 喂分帧器并驱动状态机写事件，`end`/取消/超时路径幂等收尾；所有 raw write 带 `writableEnded`/`destroyed` 防护（复刻 `ReplyContentSink`）。预期 sink 单测：多次 write 不重复写头、end 幂等、destroyed 后 write 不抛。
- [ ] 3.4 流式终态与错误分支：`finish_reason:"length"` 时 delta/done 正常收尾后发 `response.incomplete`（不发 completed）；上游错误帧（agy `{error}` + `[DONE]`）在已发头后翻译为 `response.failed` 事件（response 含 `status:"failed"` 与错误摘要）再结束；`response.completed` 的 usage 取累计 chunk usage，缺失时为 null。预期快照覆盖 completed、incomplete、failed 三终态。
- [ ] 3.5 fastify inject 流式集成：用 FakeSeatAgent 脚本经 sink 写多段 chat chunk（含/不含 usage 两组），断言响应 `content-type`、原始 SSE 文本与快照逐字一致、事件顺序、delta 拼接全文、关联头存在。预期 `vitest run test/integration/responses-dispatch.test.ts` 全绿。

## 4. 准入/错误/取消

- [ ] 4.1 准入复用钉测：`/v1/responses` 以 `{ preHandler: deps.admission }` 挂载同一 `createAdmissionHook`；集成测试覆盖无 Bearer→401 `caller_api_key_required`、坏 key→401 `caller_api_key_invalid`、未授权模型→403 `model_not_allowed`、RPM→429 `caller_rpm_limit_exceeded`+`Retry-After`、并发→429 `caller_concurrency_limit_exceeded`；所有拒绝断言 `dispatchRound` 零调用且错误信封为 `{error:{message,type,code,param,request_id}}`。
- [ ] 4.2 路由级 errorHandler（默认方案，design D8）：在 `/v1/responses` 路由注册路由级 errorHandler，覆盖该路由含 preHandler 抛出的错误；复用共享 `AppError` 的 code/status/retryAfter、correlation 响应头与 `rejectionCode`/日志逻辑（抽公共函数或薄包装，不得复制准入链），仅在路由内完成 type 表（401 `authentication_error`、429 `rate_limit_error`、其余 4xx `invalid_request_error`、5xx `service_error`，显式 `type` 仍优先）与 `param` 字段输出。shared/admission 全局信封增量（`param` 键、默认 type 细化）移出本期，登记为后续可选任务，实施时须独立评审并跑 shared/admission 与 assistant-adapter 回归。预期 4.1/4.3 的信封断言全绿，`shared/admission` 与 assistant-adapter 既有测试零改动通过。
- [ ] 4.3 平台码映射钉测：无候选身份→503 `model_dispatch_unavailable`+`Retry-After`（断言不使用 draft 码 `identity_unavailable`）；上游 HTTP 429 outcome→Responses 回程 429 + `type:"rate_limit_error"` + code `model_dispatch_upstream_error`（显式 statusCode/type 覆盖，若 outcome 带 Retry-After 则透传）；上游 400→400 `invalid_request`；超时→504 `model_dispatch_timeout`；其余上游错误→502 `model_dispatch_upstream_error`；未预期异常→500 `internal_error` 且不泄堆栈。预期表驱动测试逐行覆盖。
- [ ] 4.4 用量映射：实现 `mapUsageToResponses(wireOrFive)` 双入口——回程 chat usage（`prompt_tokens`/`completion_tokens`/`total_tokens`/`prompt_tokens_details.cached_tokens`/`completion_tokens_details.reasoning_tokens`）直映；台账五项（prompt/candidates/thoughts/cached/total）按 design D6 组合（output=candidates+thoughts、reasoning=thoughts）；`input_tokens_details.cached_tokens` 与 `output_tokens_details.reasoning_tokens` 仅在 >0 时出现；无 usage（undefined/全零，沿用 agy `normalizeUsage` missing 口径）→`null`，禁止填零。预期数值样例与缺失样例单测（含 120/50/10/20/180 黄金例）。
- [ ] 4.5 取消传播：处理器复用 chat 同款三信号 AbortController 并把 `signal` 传入 `dispatchRound`；集成测试用挂起 FakeSeatAgent 注入 reply 断连，断言 dispatch 收到 abort、outcome `cancelled`、租约释放（第二次请求可立即获租约）、粘滞绑定不变；派发前 abort 断言不选身份不占用。
- [ ] 4.6 关联标识：所有 Responses 响应（含 4xx/5xx 错误体与 SSE 首帧）断言含 `x-request-id`/`x-oneapi-request-id` 且与 inject 传入或服务端生成的 correlation id 一致；SSE 事件自身 id 字段不替代关联头。预期集成断言通过。

## 5. 测试与真机验收

- [ ] 5.1 运行 seat-router 全量测试：`cd services/seat-router && npx vitest run`（预期全部通过，含新增 `test/unit/responses-*.test.ts` 与 `test/integration/responses-dispatch.test.ts`）；`npx tsc --noEmit`（或仓内既有 typecheck 脚本）零错误。
- [ ] 5.2 共享包回归：本 change 默认路由级 errorHandler、不修改 `shared/admission`，运行 `shared/admission` 与 `services/assistant-adapter` 测试及 seat-router `test/unit/errors.test.ts`，预期全部零改动通过（信封快照无 diff）；若后续可选任务承接共享信封增量，须另立 change 并按其评审执行回归与快照更新。
- [ ] 5.3 契约一致性：确认未新增未注册错误码（`@jupiter/contracts` 错误码测试通过）；一期不登记推理面 OpenAPI（现有集合仍为 `{admin-api.yaml, ledger-api.yaml}`，中立化测试不改）；若 apply 期决定登记 `responses-api.yaml`，必须同步新增双向路由/字段一致性测试并更新 OpenAPI 文件集合断言（参考 add-contracts-neutral-artifacts）。
- [ ] 5.4 `openspec validate add-openai-responses-api --strict` 通过（预期输出 `Change 'add-openai-responses-api' is valid`，exit 0）。
- [ ] 5.5 BLOCKED-ON add-seat-dispatch 5.2 通过（New API 渠道「璇坐席」真机绿）：九江集群有 ≥1 ready 身份后，经用户明确批准并确认烧额度，执行真机冒烟——非流式单轮、流式事件序列、`store:true` 400、未授权模型 403、取消各一次；预期非流式返回真实文本与 usage（或如实 null），流式事件序列与快照一致，`X-Request-Id` 与 seat-router 日志 correlation_id 逐字一致。
- [ ] 5.6 真机结果回填本 change（验证报告或 tasks 勾选证据）：记录 agy 流式终帧是否带 usage（决定是否需要后续「seat-agent 透传 stream_options/agy 终帧带量」change）、真实 SSE 事件与快照差异、New API Responses 渠道兼容性结论；未实测项保持 BLOCKED 标注，不得勾掉。
- [ ] 5.7 合并纪律：与 add-anthropic-messages-api 串行合并；归档走 openspec-archive-change，规格合入 `openspec/specs/openai-responses-api/spec.md`；若 5.5/5.6 未完成，归档前在 proposal/design 保留 BLOCKED 状态与未验证清单。
