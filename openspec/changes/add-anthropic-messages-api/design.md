# Design

## Context

- 路由现状：`services/seat-router/src/app.ts` 的 `INFERENCE_ROUTE_PATHS` 含 `/v1/chat/completions`、`/v1/responses`、`/v1/messages` 三条；`registerInferenceRoutes` 目前只在 chat completions 且注入了 `deps.dispatch` 时挂真实处理器，其余路径（含 `/v1/messages`）统一走 `placeholderHandler`，抛 `model_dispatch_not_implemented`（HTTP 501）。
- 准入现状：`shared/admission/src/auth/caller-auth.ts:141-145` 只读 `request.headers.authorization`，要求 `Bearer <sk-seat-…>` 形态；缺失抛 `caller_api_key_required`，格式错抛 `caller_api_key_invalid`。Fastify 已把请求头名小写化，`x-api-key` 以 `request.headers['x-api-key']` 读取。
- 派发链现状（add-seat-dispatch，代码任务 1-3 已勾选、change 未归档）：`routes/chat-dispatch.ts` 的 `createChatCompletionsHandler` 完成守卫、`resolveSessionKey` 会话指纹、三信号 AbortController、`DispatchService.dispatchRound({callerId, model, correlationId, session, attemptId, signal, timeoutMs, messages, stream, sink})` 与终态映射；`ReplyContentSink` 把上游字节经 `RoundContentSink` 直通回程。本 change 复用同一 `DispatchService` 与 sink 端口，只新增「转换 + 翻译 sink + 协议错误边界」。
- 上游协议现状：seat-agent `POST /v1/identities/:id/rounds` 透传 agy-shell `/v1/chat/completions`，转发体重构为仅 `{model, messages, stream}`（`services/seat-agent/src/server.ts:372-377`）；agy-shell 非流式回 OpenAI completion（含 `usage`），流式回 `chat.completion.chunk` SSE，且仅当请求带 `stream_options.include_usage=true` 时发 usage 帧（`services/agy-shell/src/openai-translate.ts:261,303-309`）。
- 用量口径：agy-shell `usage.ts` 归一五项原始计数 input/output/thought/cachedRead/total；OpenAI 线 `toOpenAiUsage` 输出 `prompt_tokens`（=input+cacheRead+cacheWrite）、`completion_tokens`（=output）、`total_tokens`、`prompt_tokens_details.cached_tokens`、`completion_tokens_details.reasoning_tokens`。
- 错误码一致性有两道文本锁：`shared/contracts/test/error-codes.test.ts` 钉死「catalog 非 draft 集合 == seat-router `AppErrorCode` 联合」且状态码、Retry-After 集合一致；`shared/admission/test/sync-with-seat-router.test.ts` 钉死运行时注册表与 seat-router 字面量一致。
- 需求来源：Virgo 三族设计 §11.2 验收 #7「Claude Code 经 `/v1/messages` 完成一轮对话」。Claude Code 线协议事实：默认发 `x-api-key` + `anthropic-version: 2023-06-01`（`ANTHROPIC_API_KEY`），也支持 `Authorization: Bearer`（`ANTHROPIC_AUTH_TOKEN`）；标准流序列为 `message_start → ping → content_block_start → content_block_delta* → content_block_stop → message_delta → message_stop`，`message_delta.usage` 允许携带累计的 input/cache 字段（Anthropic 官方流式文档的 web-search 示例）。

## Goals / Non-Goals

**Goals:**

- 合并 add-seat-dispatch 后，在同一进程、同一准入链、同一 DispatchService 上提供 `/v1/messages` 兼容面，验收 #7 可真机执行。
- 协议转换全部为纯函数 + 一个翻译 sink，可用 fastify inject 与 FakeSeatAgent 离线钉死。
- 错误、用量、工具降级均诚实：不伪造成功、不伪造用量、不静默丢不可处理内容。

**Non-Goals:**

- 不新建派发链、不新建鉴权/限流/租约实现。
- 不做真正的工具透传闭环、多模态、批处理、count_tokens、`/v1/responses`。
- 不改变 `/v1/chat/completions` 既有字节直通行为（D6 的可选字段透传除外，且 chat 路径默认不注入该字段）。

## Decisions

### D1 路由装配、错误边界与合并顺序

新增 `services/seat-router/src/routes/anthropic-messages.ts`（工厂 `createAnthropicMessagesHandler` 与 `anthropicErrorHandler`，纯函数转换可拆 `anthropic-messages/translate.ts`，apply 期按仓库现有风格定文件数）。

- `app.ts` 的 `INFERENCE_ROUTE_PATHS` 保留三条路径常量（现有文本/路由测试与占位语义依赖它）。`registerInferenceRoutes` 循环内对 `/v1/messages` 改为：preHandler 链 `[anthropicCredentialNormalizer, deps.admission]`，并在一个 Fastify 封装插件作用域内 `setErrorHandler(anthropicErrorHandler)` 后注册 `POST /v1/messages`。封装作用域保证 Anthropic 错误信封只作用于本路由，全局 `errorHandler`（OpenAI 信封）与 chat 路径零影响。
- `deps.dispatch` 缺省（seat-agent 三要素未装配）时，messages 处理器与 chat 一样抛 `model_dispatch_not_implemented`；该错误在 Anthropic 作用域内渲染为 HTTP 501 + `api_error`。不另造「messages 永远占位」分支。
- `server.ts` 复用现有 `createAdmissionHook({callerAuth, rpmLimiter, concurrency, metrics})` 与 `assembleDispatchStack` 产物，把同一 `dispatch` 处理器工厂注入 Anthropic 路由；不新增 Redis/PG 连接。
- 合并顺序（硬约束）：add-seat-dispatch 合并 main → 本 change 建 worktree rebase 到最新 main → 本地 vitest/tsc 与 strict 校验全绿 → 用户批准后 apply。add-seat-dispatch 未归档前不并行改 `services/seat-router/` 同一批文件。

### D2 鉴权双头归一

在 Anthropic 路由的 admission 之前挂一个极简 preHandler `anthropicCredentialNormalizer`：

1. 若 `request.headers.authorization` 已是字符串，保持不动（Authorization 优先）。
2. 否则若 `request.headers['x-api-key']` 是非空字符串，改写 `request.headers.authorization = 'Bearer ' + key`（Fastify headers 为普通可变对象）。
3. 两头皆无或 `x-api-key` 为空时不构造，交给既有 `callerAuth` 抛 `caller_api_key_required`。

归一之后的所有校验（`sk-seat-` 形态正则、哈希点查、active/过期、caller 状态、来源 CIDR、模型 pattern）完全复用 `createCallerAuthHook`，不为 Anthropic 复制任何密钥逻辑。双头并存时以 Authorization 为准（标准 OAuth 头优先于厂商头）。Claude Code 两种环境变量因此都可用：`ANTHROPIC_API_KEY` 走 x-api-key，`ANTHROPIC_AUTH_TOKEN` 走 Bearer。

### D3 请求协议映射（Anthropic → canonical）

canonical messages 定义为与 chat completions 相同的 OpenAI 形状：`{role: 'system'|'user'|'assistant'|'tool', content: string}`，经同一 `DispatchRoundRequest.messages` 白名单下发。转换为纯函数 `toCanonicalMessages(body)`：

| Anthropic 请求字段 | 一期处理 | canonical/派发去向 |
|---|---|---|
| `model` | 缺失或非字符串由准入层 `modelAuthGuard` 直接 403 `model_not_allowed`（`shared/admission/src/admission/pipeline.ts:89-91`，fail closed），Anthropic 面按 D8 映射表转 `permission_error`；处理器仅留防御断言，不承诺 400 分支 | `DispatchRoundRequest.model`，并用于会话指纹 |
| `messages[].role` | 仅接受 user/assistant；其他 role 若出现按 400 `invalid_request` 拒绝 | 同名 role |
| `messages[].content` 字符串 | 原样 | `content` |
| content 块 `text` | 取 `text`；同消息多块按序以 `\n` 拼接 | `content` |
| content 块 `tool_use`/`tool_result` | 按 D5 降级为文本占位 | 拼入 `content` |
| content 块 `thinking`/`redacted_thinking` | 一期丢弃（不转发签名块）；整条丢空时保留 `content:''` 与 role | `content` |
| content 块 `image`/`document`/未知类型 | 400 `unsupported_content`（消息只带块 type，不带块内容） | 不派发 |
| 顶层 `system` 字符串 | 作为首条 `{role:'system', content}` 前置 | `messages[0]` |
| 顶层 `system` 块数组 | 拼接其中 `type:'text'` 的文本（忽略 `cache_control`），非 text 块按 D5 同策略拒绝 | 首条 system 消息 |
| `max_tokens` | Anthropic 必填；缺失、非数字、非正整数 → 400 `invalid_request_error` | 映射为 OpenAI `max_tokens`（随白名单透传需在 D6 字段扩展中一并放行；若不扩展则仅用于校验，见 D6 开放项） |
| `temperature` | 数字且有限才透传，类型错 400；不做区间截断 | 同名 |
| `top_p` | 同上 | 同名 |
| `stop_sequences` | 字符串数组映射为 OpenAI `stop`；空数组省略 | `stop` |
| `stream` | 仅严格 `=== true` 为流式，其余按非流式 | `stream` |
| `metadata.user_id` | 一期不读取、不转发、不持久化（隐私）；仅保留未来作为内存态关联键的位置 | 丢弃 |
| `anthropic-version` | 见 D4 | 不转发 |
| `anthropic-beta` | 识别存在，不解析具体 token，不影响行为 | 不转发 |
| `tools`/`tool_choice` | 一期显式忽略（不报错、不转发；dispatch 白名单本就丢弃未知字段），与 D5 历史降级配套 | 丢弃 |
| 其他未知字段 | 前向兼容：忽略，不返回 400 | 丢弃 |

守卫顺序与 chat 一致：Fastify 先解析 body，preHandler 跑完整准入（`model` 缺失/非字符串在准入层即 403 `model_not_allowed`），处理器内再做 `messages` 非空数组、`max_tokens`、版本与块类型校验，并仅对 `model` 留防御断言。因此坏 body 不会绕过鉴权，且 400 与 chat 路径一样消耗 RPM 计数（同一准入语义，不特殊处理）。

### D4 `anthropic-version` 裁决

支持集合一期只有 `2023-06-01`（Claude Code 当前发送值）。

- 头缺失：回退按 `2023-06-01` 形状响应，不拒绝。理由：New API 等代理或手工 curl 可能剥掉该头，缺失不代表协议不兼容；本面实现的就是该版本稳定子集。
- 头存在且等于 `2023-06-01`：正常。
- 头存在但不在支持集合（含无法解析的日期与未来新版本如 `2099-01-01`）：返回 400 `invalid_request_error`，错误消息列出支持版本。这是刻意的兼容性哨兵：Anthropic 升版本时让 Claude Code 在真机第一时间显式失败，驱动人工核对差异并扩大白名单，而不是静默声称兼容。
- `anthropic-beta`：不强制、不拒绝未知 beta 令牌；一期不实现任何 beta 行为。

### D5 工具块分期策略

目标：Claude Code 多轮历史里出现工具块时，请求不崩、轮次顺序不乱、上游能拿到可读历史。一期把结构化工具块降级为确定性文本，格式由黄金快照钉死（字段顺序固定，字符串内换行转义由 JSON 序列化保证）：

- assistant `tool_use` 块序列化为单个文本段：

  ```text
  [tool_use id="<id>" name="<name>"] <minified JSON of input>
  ```

  `id`/`name` 缺失时用空串占位；`input` 为对象时 `JSON.stringify`（无空白），否则 `String(input)`。

- user `tool_result` 块序列化为单个文本段：

  ```text
  [tool_result id="<tool_use_id>" is_error=<true|false>] <content 内 text 段以 \n 拼接>
  ```

  `content` 为字符串时直接使用；为块数组时只拼接 `text` 块，遇到 `image`/未知块按 D3 拒绝。`is_error` 缺省为 `false`。

- 一条消息的多个块（text 与工具块混排）按出现顺序以 `\n` 拼接成一个 `content` 字符串。
- 占位文本只存在于发往 seat-agent 的转发消息中。MUST NOT 写入数据库、事件台账或日志正文；日志只允许记录块类型计数（如 `tool_blocks_degraded: 2`）。
- 响应方向一期只产 `text` 块：上游 OpenAI 帧中的 `tool_calls` 增量不转换为 Anthropic `tool_use`（丢弃结构化字段并记 warn/指标）；终帧 `finish_reason=tool_calls` 归一为 `end_turn`——因为本面不发 `tool_use` 块，不能使用 Anthropic 的 `stop_reason:"tool_use"`，否则 Claude Code 会等待一个不存在的工具调用。
- 真正工具透传的归属：通道一 adapter 链路的工具模拟归 `add-adapter-tool-simulation`；通道二 agy 内部工具循环与「Claude Code 工具 schema → agy」的透传是独立后续 change，不在本 capability 承诺。

### D6 响应映射与 usage 口径

**非流式信封**（HTTP 200，`content-type: application/json`）：

```json
{
  "id": "msg_<uuid>",
  "type": "message",
  "role": "assistant",
  "model": "<回显请求 model>",
  "content": [{ "type": "text", "text": "<上游 content 拼接>" }],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": { "input_tokens": 0, "output_tokens": 0 }
}
```

- `id` 用 `msg_` 前缀加 `randomUUID()`；不声称与 Anthropic 官方 ID 同字符集，只保证前缀、唯一与可关联。
- `model` 回显请求体中的 model 原值（Claude Code 按请求模型名核对），不被上游 chunk 的 model 覆盖。
- `stop_reason` 映射：

| OpenAI `finish_reason` | Anthropic `stop_reason` | 说明 |
|---|---|---|
| `stop` 或缺省 | `end_turn` | 上游不回传命中的 stop 序列，`stop_sequence` 恒 `null`，不伪造 |
| `length` | `max_tokens` | 对应 Anthropic 截断语义 |
| `tool_calls` | `end_turn` | 按 D5 归一，不发 tool_use 块 |
| 其他未知值 | `end_turn`（防御） | 服务端 warn 记录原值 |

**usage 五字段映射表**（上游 OpenAI 线 → Anthropic `usage`）：

| agy 五项原始口径 | OpenAI 线字段 | Anthropic 字段 | 缺失处理 |
|---|---|---|---|
| input | `prompt_tokens - prompt_tokens_details.cached_tokens` | `input_tokens` | 数字缺省按 0 |
| cache_read | `prompt_tokens_details.cached_tokens` | `cache_read_input_tokens` | 为 0/缺省时省略该键 |
| output | `completion_tokens` | `output_tokens` | 缺省按 0 |
| thinking | `completion_tokens_details.reasoning_tokens` | `thinking_tokens`（本面扩展字段） | 为 0/缺省时省略 |
| total | `total_tokens` | `total_tokens`（本面扩展字段） | 缺省时省略，不本地累加伪造 |

口径说明：OpenAI 线的 `prompt_tokens = input + cacheRead + cacheWrite`，而 `cached_tokens` 只单列 cacheRead，因此 `input_tokens = prompt_tokens - cached_tokens` 实际把 cacheWrite 并入了 input；agy-shell 未在 OpenAI 面单列 cacheWrite，本期接受该近似并在此写明，后续若上游增补 `cache_creation_input_tokens` 再细化。`thinking_tokens`/`total_tokens` 是 Anthropic 标准之外的 additive 扩展键（Anthropic 客户端忽略未知键），用于让五项用量在响应中都有落点；不把 thinking 合并进 `output_tokens`，避免与扩展字段重复计数。

上游完全没有 `usage` 对象时（agy `normalizeUsage` 判定 missing，例如回合未返回用量），信封仍必须含协议要求的 `usage` 对象，此时 `input_tokens: 0`、`output_tokens: 0`，可选与扩展键全部省略。0 的语义是「上游未提供」，不是真实计量；不得用请求字符数或 tokenizer 估算伪造。agy-shell 侧已有 `jupiter_agy_usage_missing_total` 计数，seat-router 翻译层另记一条带 correlationId 的 warn 便于排障。台账写入不由本 change 改动。

**流式 usage 时机与 `stream_options` 扩展**：Anthropic 的 input 用量按规范应在 `message_start.usage` 给出，但本链路用量只在回合末的 agy usage 事件可得，且当前 seat-agent 转发体不带 `stream_options`，agy-shell 默认不在 SSE 发 usage。裁决：

- 翻译 sink 在 `message_start` 发 `"usage":{"input_tokens":0,"output_tokens":0}` 作为「尚未知」占位（合法数字，非伪造计数）。
- 一旦收到上游 usage 帧即缓存；终帧 `message_delta.usage` 输出累计口径，包含 `output_tokens`，并在可得时附带 `input_tokens`、`cache_read_input_tokens` 与扩展的 `thinking_tokens`、`total_tokens`（Anthropic 官方文档允许 `message_delta.usage` 携带累计 input/cache 字段）。
- 为让生产流式真的收到 usage，本 change 含一个最小 additive 链路扩展（tasks 3.4）：`DispatchRoundRequest` 与 `SeatDispatchRequest` 增可选 `streamOptions?: { includeUsage?: boolean }`；HTTP SeatAgentClient 的 round body 增 `stream_options`；seat-agent `RoundBody` 校验与上游 fetch body 同步放行该可选字段；messages 流式处理器固定传 `{includeUsage:true}`，chat 处理器不传（字节直通行为与请求体完全不变）。agy-shell 已支持，零改动。
- 若 rebase 时评审决定不跨服务改 seat-agent，则该任务移出本 change：流式 usage 按「缺失零值 + 终帧省略扩展键」上线，`stream_options` 透传拆为后续 change；非流式映射与全部离线快照测试不受影响。此降级需用户在批准时明确选择。

### D7 SSE 状态机与翻译 sink

新增 `AnthropicTranslateSink implements RoundContentSink`。它不立即 `writeHead`：首条可见文本到达前缓冲判定，保证上游 4xx/5xx（不进 sink，由 DispatchService 以 `upstream_error` 终态返回）仍可走结构化 Anthropic 错误信封；首个文本块到达时才 `reply.hijack()` 并写出响应头（`content-type: text/event-stream; charset=utf-8`、`cache-control: no-cache`，以及 `reply.getHeaders()` 中 correlationHook 已设的关联头）。

状态机：

| 状态 | 进入条件 | 动作 |
|---|---|---|
| `INIT` | 处理器创建 sink，dispatch 进行中 | 解析上游字节缓冲，不写客户端 |
| `STARTED` | 收到首个有内容的 OpenAI chunk（role 帧不算） | 发 `message_start`（初始 usage 零值）与 `ping` |
| `BLOCK_OPEN` | STARTED 后首个 text delta | 发 `content_block_start`（index 0，text 空块） |
| `STREAMING` | BLOCK_OPEN 后每个 `choices[0].delta.content` | 发 `content_block_delta`（`text_delta`），增量文本原样 |
| `BLOCK_CLOSED` | 收到 finish 终帧 | 发 `content_block_stop`，缓存 finish_reason 与最终 usage |
| `FINALIZED` | BLOCK_CLOSED 完成映射 | 发 `message_delta`（stop_reason/stop_sequence/累计 usage）与 `message_stop`，结束响应 |
| `ERROR` | 已发头后收到上游 `error` 帧或连接截断 | 发 `event: error` + Anthropic error data 后终止，不发 `message_stop` |

实现约束：

- 上游字节可能在任意位置分包。用 `TextDecoder({stream:true})` 解码，按 `\n\n` 切分 SSE 事件，保留最后一个不完整段到下次 `write`；每个事件解析 `data:` 行，`[DONE]` 为终止哨兵（若 finish 帧已处理则幂等忽略）。
- OpenAI chunk 映射：`delta.content` 走文本；`delta.reasoning_content` 一期丢弃（不发 thinking 块，仅计数）；`delta.tool_calls` 丢弃结构化字段（D5）；`usage` 对象缓存到终帧；帧内 `error` 对象按错误分类走 ERROR 路径。
- 零文本增量终态：上游回合以 2xx 正常终态收敛（finish 帧/[DONE]/sink.end）而状态机仍处 INIT（整个流零 text delta）时，不得静默结束或让客户端挂到超时；此时响应头尚未写出（懒启动），sink 先完成 hijack 与响应头写出，再按最小合法序列补发 message_start→ping→content_block_start→content_block_stop→message_delta→message_stop（空文本回合，content_block_delta 零个）后正常结束。
- 写客户端一律经 `writableEnded`/`destroyed` 防护；取消/超时截断与 `ReplyContentSink` 同法。
- 响应帧线格式固定为 `event: <name>\ndata: <JSON 单行>\n\n`，JSON 键顺序按本文示例，快照测试逐字节固定（空白差异也会被捕获）。

### D8 Anthropic 错误信封与错误码映射

Anthropic 作用域错误处理器渲染：

```json
{ "type": "error", "error": { "type": "<anthropic_type>", "message": "<safe message>" } }
```

映射表（平台内部码与 HTTP 状态 → Anthropic type）：

| 内部码/来源 | HTTP | Anthropic error type | 附加 |
|---|---|---|---|
| `caller_api_key_required` | 401 | `authentication_error` | |
| `caller_api_key_invalid` | 401 | `authentication_error` | x-api-key 无效同此 |
| `caller_disabled` | 403 | `permission_error` | |
| `model_not_allowed` | 403 | `permission_error` | |
| `source_ip_not_allowed` | 403 | `permission_error` | |
| `invalid_request`（带外码，400） | 400 | `invalid_request_error` | 缺 max_tokens、坏 JSON、坏版本、非法参数 |
| `unsupported_content`（新增正式码） | 400 | `invalid_request_error` | Anthropic 无独立 unsupported type，块类型放服务端日志 |
| `caller_rpm_limit_exceeded` | 429 | `rate_limit_error` | 保留秒级 `Retry-After` |
| `caller_concurrency_limit_exceeded` | 429 | `rate_limit_error` | 保留 `Retry-After` |
| `admission_store_unavailable` | 503 | `overloaded_error` | 保留 `Retry-After` |
| `model_dispatch_unavailable` | 503 | `overloaded_error` | 无候选/占用失败；禁用 draft 码 `identity_unavailable`（seat-dispatch D3 纪律：draft 码不进 HTTP 映射） |
| `model_dispatch_not_implemented` | 501 | `api_error` | 未装配占位 |
| `model_dispatch_upstream_error` | 502 | `api_error` | seat-agent 400 透传为调用方 400 `invalid_request_error`（沿用 chat-dispatch 分支） |
| `model_dispatch_timeout` | 504 | `api_error` | 流已开始时只能截断 |
| 未分类 `internal_error`/框架 5xx | 500 | `api_error` | 通用消息，堆栈与 `cause` 只进服务端日志 |
| Fastify 框架 4xx（404/415/JSON 解析） | 原状态 | `invalid_request_error` | 沿用全局处理器的框架状态判定 |

错误体 MUST NOT 含平台 `code`、`request_id`、堆栈或内部 URL；关联走响应头（D9）。`Retry-After` 由 `AppError.retryAfter` 与现有默认值逻辑产生，错误处理器只做透传。

新增错误码 `unsupported_content` 必须三处锁步（否则两道一致性测试红）：

1. `shared/contracts/src/error-codes.ts` 的 `ERROR_CODE_CATALOG`：`{code:'unsupported_content', httpStatus:400, retry:'none', channel:'platform', draft:false, description:'消息含无法安全降级的 content 块（如图像/未知块类型）'}`。
2. `services/seat-router/src/errors.ts`：`AppErrorCode` 联合加 `'unsupported_content'`，`STATUS_BY_CODE` 加 `unsupported_content: 400`（不进 `RETRYABLE_CODES`）。
3. `shared/admission/src/errors.ts`：运行时 `AppErrorCode` 联合与 `STATUS_BY_CODE` 同步加键。

注意：chat-dispatch 已使用的 `invalid_request` 是 `AppErrorInit.code` 允许的注册表外字符串码（`code: AppErrorCode | (string & {})`，必须显式给 `statusCode`）。本 change 沿用该带外码表达通用 400，不强行登记；只有 `unsupported_content` 按契约扩展流程转正。

### D9 关联 ID、取消、准入与粘滞

- 关联：`correlationHook` 已在 `onRequest` 写 `x-request-id` 与 `x-oneapi-request-id`（`shared/admission/src/correlation.ts:41-42`）。Anthropic 插件对 `/v1/messages` 成功与错误响应额外写 `request-id: <同一个 correlationId>`（Anthropic 惯例头名）；错误处理器不得覆盖既有值。
- 取消：复用 chat-dispatch 的三信号模式（`reply.raw` close 且未正常结束、`request.raw` aborted/error 收敛到一个 `AbortController`），`controller.signal` 传入 `dispatchRound`；DispatchService → HttpSeatAgent → seat-agent 既有取消链负责终止上游 agy 回合。终态映射（cancelled 静默/截断、timeout 504、upstream_error 502）与 chat 完全同构。租约由 app 级 `attachLeaseReleaseHooks` 在 onResponse/onError/onRequestAbort 释放，处理器不碰租约。
- 粘滞：转换后的 canonical messages 直接喂 `resolveSessionKey({callerId, promptFingerprint: extractPromptFingerprint(canonicalMessages)})`。system 已提升为 canonical system 消息，现有指纹提取（首条 system/user 文本两段）无需修改即可工作；Anthropic 多轮请求因此与同内容 chat 请求得到相同 sessionKey 口径。

### D10 测试策略

离线测试（不依赖 PG/Redis/集群，沿用 `services/seat-router/test/unit/chat-dispatch.test.ts` 的 buildApp + registerInferenceRoutes + stub dispatch + FakeSeatAgent 模式）：

1. 转换纯函数黄金向量：system 字符串/块数组、content 字符串/块数组、多轮、工具占位、thinking 丢弃、image/未知块拒绝、参数映射与缺失。
2. 双头归一：仅 x-api-key、仅 Bearer、双头 precedence、无头、空头五类。
3. 版本头：缺失回退、正确版本、不支持版本 400、beta 容忍。
4. 非流式 inject：200 信封键集合、`msg_` 前缀、stop_reason 三分支、usage 完整/缺字段/无 usage 三例。
5. 流式 inject：解析 SSE 帧并断言事件名序列严格等于 `[message_start, ping, content_block_start, content_block_delta×N, content_block_stop, message_delta, message_stop]`；每帧 data 的 `type` 与事件名一致；夹具覆盖跨字节分包、usage 帧、上游 error 帧、`[DONE]` 重复、空文本回合（上游正常结束但零 text delta，按 D7 最小合法序列闭合）。
6. 错误映射表驱动快照：D8 表每个内部码一例，断言 HTTP 状态、Anthropic type、Retry-After、响应体无 `code`/堆栈、三头存在。
7. 准入与租约：用既有 admission 测试桩参数化打到 `/v1/messages`，断言 401/403/429 与 chat 同口径；并发租约终态释放复用现有 concurrency 测试。
8. 取消：FakeSeatAgent pending 脚本 + inject 中断，断言 signal abort、cancelled 收尾、租约释放、粘滞不变。
9. 会话：同一多轮对话两次请求的 `DispatchRoundRequest.session` 深相等。

契约侧：

- `shared/contracts/test/error-codes.test.ts` 与 `shared/admission/test/sync-with-seat-router.test.ts` 随新码更新后必须全绿；不得通过把新码标 `draft:true` 绕过（draft 码被测试禁止出现在联合与 HTTP 映射）。
- 黄金向量与 SSE 夹具一期放 `services/seat-router/test/unit/anthropic-messages/__fixtures__/`（虚构文本，不含真实对话/密钥）。当前裁决**不**新增 Anthropic OpenAPI 正本：推理三入口均无 OpenAPI（`shared/contracts/openapi/` 只有 admin-api 与 ledger-api），单登记 messages 会制造片面契约并触发 admin-api-routes 测试里 OpenAPI 精确文件集合断言的额外改动。若用户在评审时要求登记，则按 `add-contracts-neutral-artifacts` 的模式新增 `shared/contracts/openapi/inference-api.yaml`（至少 `/v1/messages` × POST、请求子集、成功与错误组件）与 `shared/contracts/test/inference-api-routes.test.ts`（纯文本解析 `app.ts`/路由源码做路径×方法双向比对、解析 `errors.ts` 比对错误码与状态；解析为空必须失败；临时删路径/改错状态码验证红灯后恢复），并同步更新 OpenAPI 文件集合断言。该可选项保留为 tasks 1.4。

真机验收（全部 BLOCKED）：

- 前置：add-seat-dispatch tasks 4.2-5.5 完成（镜像上线、身份池 ≥1、chat 冒烟、New API 渠道测试）。
- 冒烟需用户明确确认烧额度后执行：Claude Code 配 `ANTHROPIC_BASE_URL`（直连 seat-router Service，或指向已做 Anthropic 协议转换的 New API 入口——两种拓扑见 Open Questions）与 `ANTHROPIC_AUTH_TOKEN=sk-seat-…`（或 `ANTHROPIC_API_KEY`），跑单轮非流式/流式、多轮 + system、缺 max_tokens 的 400、错 key 的 401；核对 `request-id` 与 seat-router 日志 correlation_id 逐字一致。

### D11 文档、发布与回滚

- 文档只在实施阶段修改（本立项不动）：`services/seat-router/README.md` 新增「Claude Code 接入（/v1/messages）」节，给两种凭据环境变量、最小 `settings.json`/shell 片段、401/400/429 排查；`deploy/k8s/README.md` 在 New API 渠道章节补 Anthropic 入口拓扑与 `ANTHROPIC_BASE_URL` 取值（集群内 Service DNS 或对外网关）。
- 发布顺序：随 seat-router 镜像滚动（含 contracts/admission 新码，均为 additive）；若含 3.4 的 seat-agent 字段扩展，seat-agent 先滚动（旧 seat-router 不发该字段，向后兼容），再滚 seat-router。
- 回滚：seat-router 回退镜像或移除 messages 路由注册即可恢复「/v1/messages 501 占位」历史行为；无数据库变更；新增错误码保留在目录中不影响旧版本运行。

## Risks / Trade-offs

- [流式生产 usage 可能仍为零] → 3.4 做最小透传扩展；若评审选择不碰 seat-agent，则按缺失语义诚实给零，非流式口径完整，不阻塞验收 #7（单轮对话不依赖 token 显示）。
- [工具块降级文本可能影响长工具会话的模型表现] → 一期目标只是「不崩 + 多轮可读」；验收 #7 限定一轮对话，真实工具闭环由后续 change 负责，proposal Non-goals 已写明。
- [`anthropic-version` 严格白名单可能在 Claude Code 升级后整体 400] → 刻意哨兵（D4）；升级 Claude Code 后按错误消息与官方 changelog 快速扩集合，快照测试固定旧版本不回归。
- [SSE 翻译的分包/缓冲缺陷会导致粘帧或断流] → 跨字节切分与错误帧注入测试（D10 第 5 项），sink 写防护与既有直通 sink 同构。
- [与未归档 add-seat-dispatch 改同一文件产生 rebase 冲突] → 强制合并顺序（D1），本 change 评审期间只改 change 目录。
- [真机冒烟依赖九江集群与烧额度用户确认] → tasks 5.3/5.4 标 BLOCKED，离线测试先行，不操作集群。
- [New API 可能自身终结 Anthropic 协议并转成 OpenAI 打 seat-router，使本面只在直连拓扑被 Claude Code 使用] → 两种拓扑都在文档与冒烟中验证；若 New API 已做转换，seat-router `/v1/messages` 的直接调用方主要是直连 Claude Code 与契约测试，本 capability 仍独立成立。

## Migration Plan

无数据迁移、无 schema 变更。实施顺序：contracts/admission 错误码 → 转换纯函数与单测 → 双头/版本守卫 → 非流式与流式 handler/sink → 错误边界与装配 → 离线全量验证 → （用户批准且 add-seat-dispatch 上线后）真机冒烟 → README 文档 → 归档。

## Open Questions

- New API 现行版本对 Anthropic 渠道的处理形态：是透传 `/v1/messages` 到上游 base URL，还是在 New API 内做 Anthropic→OpenAI 转换后请求 `/v1/chat/completions`。真机冒烟时以 New API 渠道请求日志与 seat-router 命中的路径为准，并把结论回写 `deploy/k8s/README.md`。这决定推荐 `ANTHROPIC_BASE_URL` 指向 New API 还是直连 seat-router。
- D6 的 `stream_options` 跨服务透传是否在本 change 实施（默认方案：做；降级方案：拆后续）。需用户在批准立项时一并裁决。
- 是否在本期登记 `inference-api.yaml` OpenAPI（默认不登记，tasks 1.4 为评审可选项）。
