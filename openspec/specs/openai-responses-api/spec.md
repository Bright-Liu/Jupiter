# openai-responses-api Specification

## Purpose
定义 seat-router 对 OpenAI Responses API（较新的有状态响应 API）的无服务端状态文本兼容子集契约：把 `POST /v1/responses` 请求归一到既有通道二派发链，把 chat completions 回程翻译为 Responses 对象与严格 SSE 事件序列，并约束无状态边界、高级字段策略、错误信封、准入、用量映射、取消与关联语义。

## Requirements

### Requirement: 无状态文本响应

seat-router SHALL 在 `/v1/responses` 提供无服务端状态的文本响应：经与 chat completions 相同的完整准入链后，由 Responses 适配处理器复用 `DispatchService.dispatchRound` 派发（同一派发链与字段白名单），MUST NOT 另建派发链。非流式请求 MUST 返回 HTTP 200 与 Responses 对象：`id` 以 `resp_` 开头、`object:"response"`、`created_at` 为秒级时间戳、终态 `status` 为 `completed`（正常结束）或 `incomplete`（截断，见下场景）、回显 `model`，`output` 含一个 `type:"message"` 项（`id` 以 `msg_` 开头、`role:"assistant"`），其 `content[0]` 为 `type:"output_text"` 且 `text` 等于上游回传文本；响应 MUST 含 `store:false` 与 `X-Request-Id` 头。

#### Scenario: 非流式文本回合成功

- **WHEN** 调用方以 `stream:false` 或缺省方式提交合法 Responses 请求，准入通过且派发完成
- **THEN** 返回 200 与上述 Responses 对象，文本与上游 chat completion 的 `choices[0].message.content` 一致，响应头含 `X-Request-Id`

#### Scenario: 输出被长度上限截断

- **WHEN** 上游以 `finish_reason:"length"` 结束回合
- **THEN** 返回 200 且 `status:"incomplete"`、`incomplete_details.reason:"max_output_tokens"`，`output` 保留已生成文本

### Requirement: input 多形态归一与指令提升

SHALL 把 `input`（字符串或 input item 数组）归一为 canonical chat messages：字符串等价于单条 user 消息；message item 的 content 为字符串或 parts，`input_text`/`output_text` part 取 text 拼接为纯文本；`instructions` MUST 提升为首条 system，`developer` 角色归一为 system，其余角色与顺序保持；多轮历史由客户端在 input 全量携带。归一结果 MUST 经 `resolveSessionKey` 派生会话键。`temperature`/`max_output_tokens`/`stop` 等采样字段 SHALL 校验取值，非法值返回 400 且 `param` 为该字段名；受派发白名单冻结一期不转发，已接收未生效字段 MUST 经 `x-jupiter-unapplied-params` 头与日志列出，MUST NOT 伪造生效。

#### Scenario: 字符串 input 与 instructions 提升

- **WHEN** 请求体为 `{model, instructions:"你是助手", input:"你好"}`
- **THEN** 派发的 `messages` 为 `[{role:"system",content:"你是助手"},{role:"user",content:"你好"}]`

#### Scenario: 多轮 item 数组与 content parts 归一

- **WHEN** `input` 为含 user 字符串、assistant 的 `output_text` part、developer 指令的 item 数组
- **THEN** 派发消息按原序保留，developer 归一为 system，part 文本被拼接，会话键由归一后指纹派生

#### Scenario: 空 input 与非法采样值

- **WHEN** `input` 缺失、为空数组、归一后无文本，或 `temperature` 不是合法数值
- **THEN** 返回 400 `invalid_request_error`，`param` 分别为 `input` 或 `temperature`，且不调用派发

### Requirement: Responses 流式事件序列

`stream:true` 时 SHALL 返回 `text/event-stream`；每帧 MUST 含 `event:` 与 `data:` 两行并以空行分隔，事件序列严格为 `response.created`、`response.in_progress`、`response.output_item.added`、`response.content_part.added`、若干 `response.output_text.delta`、`response.output_text.done`、`response.content_part.done`、`response.output_item.done`、`response.completed`。item_id 与 output_index/content_index MUST 全程一致，delta 拼接 MUST 等于全文；completed 事件 MUST 携带与非流式同构、含 usage 的最终 response。截断时 SHALL 以 `response.incomplete` 替代 completed。

#### Scenario: 流式成功序列快照

- **WHEN** FakeSeatAgent 以多段 chat completion chunk 驱动流式回合
- **THEN** fastify inject 收到的事件类型序列与 data 载荷和黄金快照一致，delta 拼接等于全文，`response.completed` 携带最终 response 与 usage

#### Scenario: 流式截断终态

- **WHEN** 流式上游以 `finish_reason:"length"` 结束
- **THEN** 已发出 delta 与 `output_text.done`，终态事件为 `response.incomplete`，其 response 含 `status:"incomplete"` 与 `incomplete_details.reason:"max_output_tokens"`，不发 `response.completed`

### Requirement: 无状态边界与 store 拒绝语义

本 capability SHALL 仅提供无服务端状态文本子集：MUST NOT 持久化 response，MUST NOT 提供 `GET`/列表/`DELETE /v1/responses/:id` 端点，MUST NOT 支持 `previous_response_id` 服务端续接，多轮上下文由客户端在 `input` 重放完整历史。`store` 缺省或显式 `false` 时按无状态模式处理且响应含 `store:false`；显式 `store:true` 或非空 `previous_response_id` MUST 在派发前返回 400 `invalid_request_error`，`param` 分别为 `store`、`previous_response_id`，message MUST 说明无状态子集与全量重放的替代方式，MUST NOT 静默丢弃。即使高级字段兼容丢弃开关开启，这两类字段 MUST 仍然拒绝。

#### Scenario: 请求服务端存储

- **WHEN** 请求体含 `store:true`
- **THEN** 返回 400，错误信封 `param:"store"` 且 message 说明仅支持 `store:false`，不调用派发

#### Scenario: 请求历史响应续接

- **WHEN** 请求体含非空字符串 `previous_response_id`
- **THEN** 返回 400，`param:"previous_response_id"`，message 说明无服务端响应存储与客户端重放历史的替代方式

#### Scenario: 缺省 store 按无状态处理

- **WHEN** 请求省略 `store` 并在 `input` 自带完整多轮历史
- **THEN** 请求正常处理，响应对象含 `"store":false`，服务端不产生 response 存储记录

### Requirement: 高级字段识别与工具边界

`tools`、`tool_choice`、`reasoning`、`text.format`、`include` 等高级字段一期 SHALL 被识别但不执行：默认严格模式下，请求工具执行、推理回放或结构化输出保证的非空字段 MUST 在派发前返回 400 并在 `param` 点名首个越界字段；未知 `tools[*].type` MUST 一律 400，MUST NOT 静默忽略。显式兼容开关（默认严格）开启时，可丢弃名单内字段可被移除，响应 MUST 经 `x-jupiter-dropped-fields` 头与日志列出被丢弃字段；开关 MUST NOT 授予任何工具执行能力。内置工具 `web_search`、`file_search`、`computer_use`、`code_interpreter` 一期均不实现；通道一工具仿真归 `add-adapter-tool-simulation`，通道二工具透传与执行归后续 change；非文本 input part（图片/文件）归 `add-multimodal-image-input`，本 capability 一律 400。

#### Scenario: 默认严格拒绝工具与结构化输出

- **WHEN** 请求携带非空 `tools`、`tool_choice`、`reasoning` 或 `text.format`
- **THEN** 返回 400 并在 `param` 点名首个越界字段，不调用派发，不产生工具调用

#### Scenario: 未知工具类型

- **WHEN** `tools` 条目含无法识别的 `type`
- **THEN** 返回 400，`param` 指向对应 `tools` 下标路径，错误 message 点名该类型

#### Scenario: 兼容开关显式丢弃

- **WHEN** 部署显式开启兼容丢弃开关，且请求仅含可丢弃名单内高级字段
- **THEN** 请求以纯文本子集成功，响应头 `x-jupiter-dropped-fields` 列出字段名，派发请求不含这些字段，服务仍无工具执行能力

### Requirement: OpenAI 风格错误信封与平台码映射

`/v1/responses` 错误响应 SHALL 使用 OpenAI 信封 `{error:{message,type,code,param,request_id}}`：param 为违规字段路径或 null，request_id 为平台关联扩展。code MUST 取自平台已注册错误码或既有带外 4xx 码，MUST NOT 使用 draft 码 identity_unavailable（无身份语义用 model_dispatch_unavailable）。type 按状态映射：401 authentication_error、429 rate_limit_error、其余 4xx invalid_request_error、5xx service_error；无身份返回 503 并带 Retry-After，上游 429 回程 429 rate_limit_error（code 仍为 model_dispatch_upstream_error），超时 504、其余上游错误 502。错误响应 MUST 带 X-Request-Id 与 X-Oneapi-Request-Id 头。

#### Scenario: 缺少鉴权凭证

- **WHEN** 请求不带 Bearer 凭证
- **THEN** 返回 401 `caller_api_key_required`，`type:"authentication_error"`，`param:null`，信封含 `request_id` 与 `X-Request-Id`

#### Scenario: 模型未授权

- **WHEN** Bearer 有效但 `model` 不在 caller 的 model_patterns 授权内
- **THEN** 返回 403 `model_not_allowed` 与 `invalid_request_error`，不进入派发

#### Scenario: 准入限流

- **WHEN** caller 超过 RPM 或并发上限
- **THEN** 返回 429 与 `rate_limit_error`，携带正整数 `Retry-After`，不选择身份

#### Scenario: 无可用身份与上游 429

- **WHEN** 派发分别以无候选身份或上游 HTTP 429 结束
- **THEN** 前者返回 503 `model_dispatch_unavailable` 与 `Retry-After`；后者返回 429 `rate_limit_error` 且 code 为 `model_dispatch_upstream_error`

### Requirement: 准入链与租约不绕过

`/v1/responses` MUST 以与 `/v1/chat/completions` 相同的 preHandler 挂载完整准入链（`callerAuth` 校验 `Bearer sk-seat-…`、model 授权按 `model_patterns`、RPM 限流与 `Retry-After`、并发租约），Responses 适配处理器 MUST NOT 自建鉴权、限流或租约逻辑。并发租约 SHALL 在回合全部终态（completed、failed/incomplete、取消、超时、上游错误）经既有生命周期钩子幂等释放，不因 Responses 适配层引入泄漏。

#### Scenario: 合法请求通过准入并获得租约

- **WHEN** 有效 caller 请求已授权模型且未超限
- **THEN** 请求进入 Responses 处理器并恰好调用一次 `dispatchRound`，请求上下文持有并发租约

#### Scenario: 准入拒绝不进入派发

- **WHEN** 请求在 401、403 或 429 任一准入步骤被拒
- **THEN** `dispatchRound` 零调用，按错误信封返回，429 带 `Retry-After`，租约不建立或被立即释放

#### Scenario: 回合终态释放租约

- **WHEN** 已通过准入的 Responses 回合以成功、失败、取消或超时任一终态结束
- **THEN** 该 caller 并发占用计数回落，后续请求可立即获得租约

### Requirement: 用量诚实映射

非流式与 `response.completed` 内的 `usage` SHALL 按通道二口径映射：`input_tokens` 取 `prompt_tokens`（含缓存读），缓存读取 `input_tokens_details.cached_tokens`；`output_tokens` 取 `candidates_tokens + thoughts_tokens`（chat 回程取 `completion_tokens`），思维链取 `output_tokens_details.reasoning_tokens`；`total_tokens` 直取并以 total 为自洽基准，明细仅在值大于 0 时输出。上游缺量（fake、降级、流式终帧缺量）时 `usage` MUST 为 null，MUST NOT 填零或为缺失的 cached/thinking 编造数值。

#### Scenario: 五项用量映射

- **WHEN** 通道二用量为 prompt=120、candidates=50、thoughts=10、cached=20、total=180
- **THEN** Responses `usage` 为 `input_tokens:120`、`input_tokens_details.cached_tokens:20`、`output_tokens:60`、`output_tokens_details.reasoning_tokens:10`、`total_tokens:180`

#### Scenario: 上游缺量诚实置空

- **WHEN** FakeSeatAgent 或降级回程不含 usage
- **THEN** 非流式响应与 `response.completed` 的 `usage` 为 null，回合仍为成功状态，不出现伪造的零值明细

### Requirement: 取消传播与请求关联

客户端断连时，Responses 处理器 SHALL 复用 chat 同款 `AbortController` 收敛 `reply.raw` close 与 `request.raw` aborted/error 信号，并经 `dispatchRound` 的 `signal` 把取消传播到 seat-agent 与上游 agy 回合，MUST NOT 另建取消链。取消后占用与租约 MUST 释放，粘滞绑定 MUST NOT 改写。所有 Responses 响应（含 SSE 首帧与错误响应）MUST 携带 `X-Request-Id` 关联头；SSE 事件内的 `id` 与 `item_id` 是响应对象标识，MUST NOT 替代请求关联 ID。

#### Scenario: 流式中断传播取消

- **WHEN** SSE 回程进行中调用方断开连接
- **THEN** 派发 signal 进入 aborted，派发端口观察到取消，回合以 cancelled 收尾，租约释放且粘滞指向不变

#### Scenario: 派发前取消

- **WHEN** 请求在进入派发前已 abort
- **THEN** 不选身份、不占用，处理器静默收尾，不产生成功响应

#### Scenario: 关联头一致

- **WHEN** 任一 Responses 响应（含 4xx/5xx 与 SSE 首帧）返回
- **THEN** 响应头含 `X-Request-Id` 与 `X-Oneapi-Request-Id`，值为 correlationHook 生成或透传的同一关联 ID
