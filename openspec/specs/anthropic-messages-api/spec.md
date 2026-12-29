# anthropic-messages-api Specification

## Purpose
定义 seat-router 对 Anthropic Messages API 的兼容契约：在复用通道二既有准入、调度、取消与租约链的前提下，提供 `POST /v1/messages` 请求子集、Anthropic 非流式与 SSE 响应信封、x-api-key/Bearer 双头鉴权、版本协商、错误与用量映射、工具块分期降级以及关联标识行为，使 Claude Code 等 Anthropic 协议客户端能经网关完成真实多轮对话，并为后续工具透传与多模态扩展保留明确边界。

## Requirements

### Requirement: Anthropic 非流式对话信封

seat-router SHALL 在 `POST /v1/messages` 提供 Anthropic Messages API 兼容面。请求通过与 `/v1/chat/completions` 相同的完整准入链并经同一个 DispatchService 派发成功后，非流式请求 MUST 返回 HTTP 200 与 Anthropic Message 信封：`id` 以 `msg_` 开头，`type` 为 `message`，`role` 为 `assistant`，`content` 为含 `type:"text"` 块的数组，回显请求 `model`，并含 `stop_reason`、`stop_sequence` 与 `usage`。派发栈已装配时 MUST NOT 返回 OpenAI 信封或 501 占位成功。

#### Scenario: 非流式单轮成功

- **WHEN** 调用方以 Claude Code 形态请求（model、非空 messages、max_tokens，stream 缺省或为 false）携带有效 sk-seat 凭据，且身份池存在可用身份
- **THEN** 返回 200 与 Anthropic Message 信封，`content[0].type` 为 `text` 且文本来自上游真实内容，`stop_reason` 为 `end_turn`，`usage` 含 `input_tokens` 与 `output_tokens`，响应头含 `request-id`

#### Scenario: 派发栈未装配时保持占位语义

- **WHEN** `SEAT_AGENT_URL`、`SEAT_AGENT_SERVICE_TOKEN`、`POD_ID` 三要素缺失时请求 `/v1/messages`
- **THEN** 请求通过准入链后返回 HTTP 501 与 Anthropic 形状错误信封（`error.type` 为 `api_error`），MUST NOT 返回伪造的模型成功响应

### Requirement: 流式 SSE 事件序列

对 `stream:true` 请求，seat-router SHALL 以 `text/event-stream` 回程，并严格按序发送事件：`message_start`、`ping`、`content_block_start`、零或多个 `content_block_delta`（delta 类型为 `text_delta`）、`content_block_stop`、`message_delta`（含 stop_reason 与累计 usage）、`message_stop`。每个帧 MUST 采用 `event: <名称>` 行加 `data: <JSON>` 行并以空行分帧，data JSON 的 `type` MUST 与事件名一致。MUST NOT 直接透传 OpenAI chunk，MUST NOT 乱序或缺少终止事件。

#### Scenario: 标准文本流事件序列

- **WHEN** 上游产出多段文本与 stop 终帧且 `stream` 为 true
- **THEN** fastify inject 解析出的事件名序列恰为 `message_start`、`ping`、`content_block_start`、若干 `content_block_delta`、`content_block_stop`、`message_delta`、`message_stop`；`message_delta.delta.stop_reason` 为 `end_turn`；`message_stop` 后连接结束

#### Scenario: 上游字节跨包到达不粘帧

- **WHEN** 上游 SSE 字节在任意字节边界被拆成多个 write 到达翻译 sink
- **THEN** 帧解析不粘包、不丢字，拼接出的文本与事件序列和上游逻辑帧逐字一致

#### Scenario: 上游正常结束但零文本增量

- **WHEN** 上游以 2xx 正常终帧结束且整个流未产生任何 text delta（翻译 sink 仍处 INIT）
- **THEN** sink 仍按序补发 `message_start`、`ping`、`content_block_start`、`content_block_stop`、`message_delta`、`message_stop`（空文本回合，`content_block_delta` 为零个），连接正常结束，MUST NOT 挂起等待客户端超时

### Requirement: x-api-key 与 Bearer 双鉴权

`/v1/messages` SHALL 同时接受 `x-api-key: <sk-seat-…>` 与 `Authorization: Bearer <sk-seat-…>` 两种凭据。seat-router MUST 在复用既有 callerAuth 钩子前，把缺失的 Authorization 头从 x-api-key 归一构造；两头并存时 MUST 以 Authorization Bearer 为准。鉴权失败 MUST 返回 Anthropic 形状的 401 `authentication_error`，且 MUST NOT 为 Anthropic 面另建密钥库，也 MUST NOT 跳过 caller 停用状态、来源 IP 白名单与模型授权校验。

#### Scenario: 仅 x-api-key 鉴权成功

- **WHEN** 请求只携带有效 x-api-key，且该 key 属于启用状态 caller，来源 IP 与模型授权均通过
- **THEN** 归一后通过完整准入并派发，`DispatchRoundRequest.callerId` 与该 key 所属 caller 一致

#### Scenario: 双头并存以 Bearer 为准

- **WHEN** 请求同时携带有效的 Authorization Bearer 与另一个 x-api-key
- **THEN** 准入身份以 Bearer 凭据所属 caller 为准，x-api-key 不参与密钥查询

#### Scenario: 无凭据或坏凭据被拒

- **WHEN** 两头皆无，或凭据不符合 sk-seat 形态、未知、已吊销、已过期
- **THEN** 返回 401 与 `{type:"error",error:{type:"authentication_error",...}}`，不调用 DispatchService

### Requirement: anthropic-version 与 anthropic-beta 处理

seat-router SHALL 识别 `anthropic-version` 请求头并按单一支持版本 `2023-06-01` 裁决：头缺失时 MUST 回退按该版本的信封与 SSE 形状响应而不拒绝；值等于 `2023-06-01` 时正常处理；值存在但不在支持集合时 MUST 返回 400 `invalid_request_error` 且不进入派发。对 `anthropic-beta` 头 SHALL 识别其存在，但一期 MUST NOT 因未知 beta 令牌拒绝请求，也 MUST NOT 承诺任何 beta 行为。

#### Scenario: 缺失版本回退到已知版本

- **WHEN** 合法请求不携带 `anthropic-version` 头
- **THEN** 按 `2023-06-01` 形状成功返回非流式信封或完整 SSE 序列

#### Scenario: 不支持的版本被拒绝

- **WHEN** `anthropic-version` 为无法识别或不在支持集合内的值（如 `2099-01-01`）
- **THEN** 返回 400 Anthropic 错误信封，`error.type` 为 `invalid_request_error`，不调用 DispatchService

#### Scenario: 携带任意 anthropic-beta 不被拒绝

- **WHEN** 请求带一个或多个 `anthropic-beta` 令牌
- **THEN** 服务不因 beta 标记返回 400，按稳定子集正常处理

### Requirement: Anthropic 错误信封与状态映射

所有 `/v1/messages` 错误响应 SHALL 使用 Anthropic 信封 `{type:"error",error:{type,message}}`：401 为 `authentication_error`；403（`caller_disabled`、`model_not_allowed`、`source_ip_not_allowed`）为 `permission_error`；400 为 `invalid_request_error`；429 为 `rate_limit_error` 并保留秒级 `Retry-After`；503（`admission_store_unavailable`、`model_dispatch_unavailable`）为 `overloaded_error` 并保留 `Retry-After`；501、502、504 与未分类 500 为 `api_error`。错误体 MUST NOT 含堆栈、内部 cause 或平台稳定码字段。

#### Scenario: 模型未授权返回 permission_error

- **WHEN** 有效 caller 请求其授权 pattern 之外的 model
- **THEN** 返回 403 与 `error.type:"permission_error"` 的 Anthropic 信封

#### Scenario: 限流与无候选分别映射

- **WHEN** 分别触发 RPM/并发超限与身份池无可用身份
- **THEN** 前者为 429 `rate_limit_error` 且带 `Retry-After`，后者为 503 `overloaded_error` 且带 `Retry-After`，两种情况均不调用 seat-agent

#### Scenario: 未分类内部错误不泄漏细节

- **WHEN** 处理器遇到非 AppError 的未分类异常
- **THEN** 返回 500 `api_error` 与通用 message，响应体不含堆栈、SQL 或内部服务地址

### Requirement: 准入链不绕过与租约释放

`/v1/messages` SHALL 挂载与 `/v1/chat/completions` 同一个准入链实例（caller 鉴权、模型授权、RPM、并发租约）与同一租约释放生命周期钩子。MUST NOT 为 Anthropic 面实现独立的鉴权、限流或租约逻辑，MUST NOT 在准入通过前调用 DispatchService。RPM、并发占用与会话粘滞语义 MUST 与 chat completions 完全一致；任意回合终态（成功、失败、取消、超时）后租约 MUST 释放。

#### Scenario: 准入拒绝口径与 chat 一致

- **WHEN** 未授权、模型越权或超限请求进入 `/v1/messages`
- **THEN** 状态码、错误语义与 `Retry-After` 和 `/v1/chat/completions` 同口径，DispatchService 零调用

#### Scenario: 任意终态释放并发租约

- **WHEN** Anthropic 回合以成功、上游错误、取消或超时任一终态结束
- **THEN** 该 caller 的并发占用计数回落，后续请求可立即获得租约

### Requirement: 客户端取消传播

客户端在回合结束前断连时，seat-router SHALL 把 AbortSignal 经 DispatchService 传到 SeatAgentClient 与 seat-agent 取消链（复用 add-seat-dispatch 的取消传播），并释放占用与并发租约；粘滞绑定 MUST NOT 因取消而改写。流式响应已开始后取消 SHALL 截断 SSE 连接且不补发 `message_stop`；响应头未发出时取消 SHALL 静默收尾。

#### Scenario: 流式进行中断开传播取消

- **WHEN** SSE 回程进行中客户端断开连接
- **THEN** `dispatchRound` 收到 abort signal，seat-agent 收到取消，占用与租约释放，连接截断且不出现伪造的 `message_stop`，粘滞绑定保持原值

#### Scenario: 派发前取消不选身份

- **WHEN** 请求在进入 DispatchService 前已处于 abort 状态
- **THEN** 不选择身份、不占用槽位、不记录派发事件，直接结束

### Requirement: 用量映射诚实不伪造

非流式 `usage` SHALL 按固定口径映射上游 OpenAI 面用量：`prompt_tokens - cached_tokens` 映射 `input_tokens`，`completion_tokens` 映射 `output_tokens`，`prompt_tokens_details.cached_tokens` 映射 `cache_read_input_tokens`，`completion_tokens_details.reasoning_tokens` 映射扩展字段 `thinking_tokens`，`total_tokens` 映射扩展字段 `total_tokens`。流式终帧 `message_delta.usage` SHALL 使用同一口径的累计值。上游未回传 usage 时 `input_tokens` 与 `output_tokens` MUST 为 0、可选与扩展字段 MUST 省略，MUST NOT 伪造非零计数。

#### Scenario: 五项用量完整映射

- **WHEN** 上游非流式响应或流式 usage 帧含 prompt/completion/total_tokens 与 cached/reasoning details
- **THEN** Anthropic `usage` 中五个来源字段均可按 design D6 映射表逐一核对且数值一致

#### Scenario: 上游缺失用量时给零并省略扩展字段

- **WHEN** 上游响应或整个 SSE 流未携带 usage 对象
- **THEN** 非流式 `usage` 仍含 `input_tokens:0` 与 `output_tokens:0` 但省略 cache/thinking/total 字段，流式不以本地估算填充，并可凭 correlationId 在服务端日志查到用量缺失记录

### Requirement: 工具块分期降级与不可降级块拒绝

转换多轮历史时，seat-router SHALL 把 assistant 的 `tool_use` 块序列化为含 id、name 与 input 的确定性文本占位，把 user 的 `tool_result` 块降级为含 tool_use_id 与文本内容的文本占位，使含工具历史的多轮请求不崩且轮次顺序保持。占位文本 MUST 仅用于转发消息，MUST NOT 写入日志正文或数据库。`image`、`document` 等无法安全降级的块类型 MUST 返回 400 `unsupported_content`（平台正式错误码，contracts 目录与两处运行时注册表锁步）。真正的工具 schema 透传与 `tool_use` 响应块不在本 capability 范围。

#### Scenario: 工具历史降级为文本占位

- **WHEN** messages 中存在 assistant `tool_use` 与对应 user `tool_result` 的多轮历史
- **THEN** 转换产出合法的 canonical 文本消息数组并成功派发，占位字符串与黄金快照逐字一致，消息顺序与轮次不丢失

#### Scenario: 不可降级的图像或未知块被拒绝

- **WHEN** 任一 content 块类型为 `image`、`document` 或未知类型
- **THEN** 返回 400，Anthropic 错误 `type` 为 `invalid_request_error`（内部码为 `unsupported_content`），不进入派发

#### Scenario: 文本块与工具结果混排不丢文本

- **WHEN** 一条 user 消息的 content 是 text 块与 `tool_result` 块混合数组
- **THEN** 文本段与 tool_result 占位按出现顺序拼接，用户文本内容不丢失

### Requirement: 关联标识与 metadata 隐私

每个 `/v1/messages` 响应（含 JSON 错误与 SSE 响应头）SHALL 携带 `request-id` 与 `x-request-id` 响应头，值为既有 correlationHook 生成的同一 correlationId，并 MUST 保留 `x-oneapi-request-id` 供 New API 对账。请求体 `metadata.user_id` SHALL NOT 被转发给 seat-agent 或持久化；一期处理器 MUST NOT 读取它写入日志，消息正文同样 MUST NOT 进入日志字段。

#### Scenario: 成功与错误响应均带三个关联头

- **WHEN** 分别发生成功回合与 4xx/5xx 错误响应
- **THEN** 两类响应都含 `request-id`、`x-request-id` 与 `x-oneapi-request-id` 且三值相同，该值与服务端日志中的 correlation_id 一致

#### Scenario: metadata 与消息正文不扩散

- **WHEN** 请求 metadata 含 user_id 且 messages 含对话文本
- **THEN** 下发 DispatchService 的请求白名单不含 metadata 或 user_id，数据库与结构化日志字段中不出现消息正文与该 user_id 明文
