# Assistant Adapter 第一阶段（协议核心）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付 `services/assistant-adapter/` 的协议核心：OpenAI ↔ GE streamAssist v1 翻译、稳定会话键、上游客户端与凭证头、取消/断流/有限重试、query_count=1 台账与脱敏，全部以注入 fake 驱动测试，不触真实 Google。

**Architecture:** 独立 npm 服务，不进根 workspaces。分层沿用 design.md D1：protocol（互译）、upstream（HTTP/凭证/错误分类）、session（会话键）、identity（选择器端口）、ledger（台账）、server（指标，端点留 3.x）；另设 `src/executor/` 承载 2.2/2.3 的执行编排（重试、取消、attempt 生命周期），这是 D1 目录清单的实现细化，不动 spec。所有外部交互走注入端口（fetch、CredentialProvider、IdentitySelector、LedgerSink），测试零网络。

**Tech Stack:** Node 22 LTS、TypeScript（NodeNext）、Fastify 仅后置（本计划不装）、Zod 4、prom-client、Vitest 5。

**Spec:** `openspec/changes/add-assistant-adapter/specs/assistant-adapter/spec.md`、`openspec/changes/add-assistant-adapter/design.md`、`openspec/changes/add-assistant-adapter/tasks.md`（本次范围 1.1–1.5、2.1–2.4）

## Global Constraints

- 工作目录：`.worktrees/add-assistant-adapter` 内的 `services/assistant-adapter/`。禁止修改 `services/seat-router/`、`web/`、`pocs/`、根 `package.json`、`package-lock.json`、`shared/contracts/` 源码。
- 服务不接入根 workspaces；`package.json` 独立管理，contracts 以 `file:../../shared/contracts` 相对路径依赖。
- contracts 构建产物：实施前在 worktree 根执行 `npm ci` 与 `npm run build -w @jupiter/contracts`（`dist/` 已 gitignore，不构成对共享源的修改）。
- 错误码只能取 `AVAILABLE_ERROR_CODES`（非 draft）；`identity_unavailable`、`daily_quota_exhausted` 是 draft 码，本阶段服务内部用错误类表达，不写入对外错误码，待转正变更后再映射（design D4）。
- 台账事件用 `channel1LedgerEventSchema`（strict），`query_count` 恒为 1，token 字段不出现。
- 指标名只能取 `METRIC_CATALOG` 登记名；拒绝/请求指标必须带 `caller_id` 标签。
- 会话键构造用 contracts 的 `computeSessionDigest` + `buildStickyKey`；任何函数不得返回或保存提示词正文。
- 日志与错误响应不得包含 Authorization、Bearer 令牌、完整 APIKey、提示词正文、堆栈。
- 上游请求体只用 v1 形态：`query.text`；禁止发送 `assistSkippingMode`、`input`、`fileIds`（fork 6ba5085 结论：v1 拒绝这些字段）。
- 不做任何真实 Google 网络调用；真实调用一律视为外部验证，先询问用户。
- 每个任务完成即小步提交到 `add-assistant-adapter` 分支；commit message 标题一行只讲一件事。

## Review Focus

- 上游响应是 HTML 错误页或非流式 JSON 时，必须转成明确上游错误，不能把解析异常堆栈或响应原文透传给客户端。由 Task 5 的夹具测试覆盖。
- 输出开始后上游断流：已生成内容必须保留并下发，绝不能换身份重放。由 Task 7 的断流测试覆盖。
- 客户端取消：上游 fetch 必须 abort，租约必须释放，台账必须记 cancelled。由 Task 7 的取消测试覆盖。
- 消息数组里加 `name`、`tool_call_id` 等冗余字段或调整非关键顺序，会话键不能变；不同 caller 相同提示词键必须不同。由 Task 6 的稳定性测试覆盖。
- 上游错误体或请求日志里出现令牌样字符串时，日志与错误响应必须脱敏。由 Task 9 的泄露断言覆盖。

---

### Task 1: 工程骨架、配置校验与 contracts 接入（tasks 1.1）

**Files:**
- Create: `services/assistant-adapter/package.json`、`tsconfig.json`、`vitest.config.ts`、`src/index.ts`（空导出入口）
- Create: `src/config.ts`
- Test: `test/unit/config.test.ts`

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv): AdapterConfig`，字段 `port: number`、`projectId: string`、`location: string`、`appId: string`、`assistantId: string`、`upstreamTimeoutMs: number`、`maxRetries: number`、`modelMap: Record<string, string>`、`bearerToken: string | null`。
- Produces: `class ConfigError extends Error`，message 只含缺失变量名清单，不含值。

- [ ] **Step 1: 准备 contracts 构建产物**

Run: `cd /Users/kaixin/00.github-private/Jupiter/.worktrees/add-assistant-adapter && npm ci && npm run build -w @jupiter/contracts`
Expected: `shared/contracts/dist/index.js` 与 `dist/index.d.ts` 存在；`npm ci` 不改动 `package-lock.json`（`git status` 干净）。

- [ ] **Step 2: 建工程并写配置失败测试**

`package.json` 依赖：`@jupiter/contracts: file:../../shared/contracts`、`zod ^4.6.7`；devDependencies：`typescript ^7.1.2`、`vitest ^5.1.2`、`@types/node ^22.20.8`。scripts：`test`、`typecheck`、`build`。`engines.node` 为 `>=22.13.0 <23`，`type: module`。tsconfig 照抄 `services/seat-router/tsconfig.json`。

测试断言：`loadConfig({})` 抛 `ConfigError` 且 message 含 `GE_PROJECT_ID`、`GE_APP_ID`、不含等号后的值；提供 `GE_PROJECT_ID=proj GE_APP_ID=engine GE_BEARER_TOKEN=tok`（测试值）时返回 `location='global'`、`assistantId='default_assistant'`、`upstreamTimeoutMs=300000`、`maxRetries=1`、`port=3000`；`GE_LOCATION=us`、`GE_ASSISTANT_ID=asst_x`、`GE_UPSTREAM_TIMEOUT_MS=1000`、`GE_MAX_RETRIES=0`、`GE_MODEL_MAP={"ge-x":""}`、`PORT=8080` 时逐项生效；`GE_MODEL_MAP` 非法 JSON 抛 `ConfigError`。

- [ ] **Step 3: 安装依赖并运行测试确认失败**

Run: `cd services/assistant-adapter && npm install && npm test`
Expected: FAIL，`src/config.ts` 不存在。npm 对 `file:` 依赖创建 symlink，`node_modules/@jupiter/contracts` 指向 `shared/contracts`。

- [ ] **Step 4: 实现 `loadConfig`**

Zod 校验：必需 `GE_PROJECT_ID`、`GE_APP_ID`；可选 `GE_LOCATION`（默认 `global`）、`GE_ASSISTANT_ID`（默认 `default_assistant`）、`GE_UPSTREAM_TIMEOUT_MS`（默认 300000）、`GE_MAX_RETRIES`（默认 1）、`GE_MODEL_MAP`（JSON 对象，默认 `{"ge-streamassist": ""}`）、`GE_BEARER_TOKEN`（可选）、`PORT`（默认 3000）。`ConfigError` message 仅含变量名。

- [ ] **Step 5: 运行验证**

Run: `npm test && npm run typecheck`
Expected: config 测试 PASS，TypeScript 无错误。

- [ ] **Step 6: Commit**

```bash
git add services/assistant-adapter
git commit -m "feat: assistant-adapter 工程骨架与配置校验"
```

### Task 2: 内部错误分类与脱敏工具（tasks 2.4 的底座）

**Files:**
- Create: `src/errors.ts`、`src/redact.ts`
- Test: `test/unit/errors.test.ts`、`test/unit/redact.test.ts`

**Interfaces:**
- Produces: `type AdapterErrorKind = 'upstream_status' | 'upstream_body' | 'upstream_unavailable' | 'identity_unavailable' | 'invalid_request' | 'internal'`。
- Produces: `class AdapterError extends Error { kind: AdapterErrorKind; httpStatus: number; retryable: boolean; errorClass: string; detail?: string }`；构造函数对 `detail` 先过 `redactText`。
- Produces: `httpStatusFor(kind, upstreamStatus?)`：`upstream_status` 把上游 401/403/429/5xx 记入 `httpStatus` 字段（供指标与台账），对外响应体统一映射 502；`upstream_body`=502、`upstream_unavailable`=503、`identity_unavailable`=503、`invalid_request`=400、`internal`=500。
- Produces: `toErrorBody(err): { error: { message, type, code, request_id? } }`：本阶段对外 code 只允许 `AVAILABLE_ERROR_CODES` 中的 `internal_error`（draft 码 `identity_unavailable` 等不出现在对外响应，message 不含内部错误类名）；准入类错误码由 3.x 准入链产生。
- Produces: `redactText(text: string): string`，替换 `Authorization: Bearer <t>`、独立 `Bearer <t>`、`ya29.`、`sk-[A-Za-z0-9]{16,}`、`X-Goog-User-Project: <v>` 为 `[REDACTED]`。

- [ ] **Step 1: 写错误分类失败测试**

断言：`new AdapterError({ kind: 'upstream_status', upstreamStatus: 429 })` 的 `httpStatus=429`、`retryable=true`；401/403 `retryable=false`；`upstream_body` 的 `httpStatus=502`；`identity_unavailable` 的 `toErrorBody().error.code === 'internal_error'`（draft 码不出现在对外响应）；`detail` 含 `Bearer abc123` 时 `error.message` 不含 `abc123` 且含 `[REDACTED]`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd services/assistant-adapter && npm test -- errors.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 errors.ts 与 redact.ts**

`errorClass` 用 `AdapterErrorKind` 加上游状态（如 `upstream_status_429`）作为台账 `error_class` 取值；对外码用 contracts `findErrorCodeEntry` 查 `AVAILABLE_ERROR_CODES`（429 查 `caller_rpm_limit_exceeded` 不合适，统一非准入错误对外用 `internal_error`/502 无码形态 `model_dispatch_not_implemented` 除外——本阶段对外码只有 `internal_error` 一个，其余留 3.x 准入链）。

- [ ] **Step 4: 写 redact 失败测试并实现**

断言 `redactText('Authorization: Bearer ya29.abc secret')` 不含 `ya29.abc`；`sk-abcdefghij1234567890` 被替换；普通文本原样保留；含换行的多行文本逐行处理。

Run: `npm test -- redact.test.ts`，先 FAIL 后 PASS。

- [ ] **Step 5: 运行验证并提交**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

```bash
git add src/errors.ts src/redact.ts test/unit/errors.test.ts test/unit/redact.test.ts
git commit -m "feat: 内部错误分类与日志脱敏工具"
```

### Task 3: OpenAI 请求校验与 streamAssist v1 请求构造（tasks 1.2）

**Files:**
- Create: `src/protocol/openai-request.ts`
- Test: `test/unit/protocol-openai-request.test.ts`

**Interfaces:**
- Consumes: `AdapterConfig.modelMap`。
- Produces: `parseChatRequest(body: unknown, config: AdapterConfig): ChatRequest`，Zod 解析，失败抛 `AdapterError(kind='invalid_request')`。
- Produces: `ChatRequest = { model: string; queryText: string; systemPrompt: string | null; firstUserMessage: string; explicitSessionId: string | null; stream: boolean }`。
- Produces: `buildStreamAssistPayload(req: ChatRequest, config: AdapterConfig): { query: { text: string }, generationSpec?: { modelId: string } }`——键集合精确断言，多余键即测试失败。
- Produces: `extractDigestInputs(req: ChatRequest): { systemPrompt: string | null; firstUserMessage: string }`（Task 6 消费）。

- [ ] **Step 1: 写请求解析失败测试**

覆盖：普通单条 user 文本；system+user 多消息（`queryText` 按 POC 形态拼为 `[USER]: ...` 段，system 前置）；content 为 parts 数组时取 text 段拼接；`model` 缺失、`messages` 空数组抛 `invalid_request`；`model` 不在 `modelMap` 抛 `invalid_request`（message 含 `model_not_allowed` 语义字符串，对外码仍走统一映射）；`tools`/`tool_choice`/`functions`/`response_format` 任一出现抛 `invalid_request` 且 message 明确点名不支持参数名；`stream` 缺省 false、传 true 生效；`user` 合法（`KEY_COMPONENT_PATTERN`）时 `explicitSessionId=user`，`user` 含 `:` 时拒绝。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- protocol-openai-request.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现解析与 payload 构造**

多消息拼接规则照 POC `resolve_session_and_delta`：首轮多条时 `[ROLE]: text` 段落空行连接，单条时直接用文本；空消息数组拒绝。`buildStreamAssistPayload` 只含 `query.text` 与按需 `generationSpec.modelId`（modelMap 值非空才发），不含 `assistSkippingMode`、`input`、`session`、`fileIds`。

- [ ] **Step 4: 运行验证**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/protocol/openai-request.ts test/unit/protocol-openai-request.test.ts
git commit -m "feat: OpenAI 请求校验与 streamAssist v1 请求构造"
```

### Task 4: 上游客户端、凭证头与错误分类（tasks 1.3）

**Files:**
- Create: `src/upstream/credentials.ts`、`src/upstream/client.ts`
- Test: `test/unit/upstream-client.test.ts`

**Interfaces:**
- Produces: `interface CredentialProvider { getBearerToken(): Promise<string> }`；`class StaticTokenCredentialProvider implements CredentialProvider`（构造入参 token，来自 config `bearerToken`）。
- Produces: `buildUpstreamUrl(config: AdapterConfig): string`，形态 `https://{host}/v1/projects/{projectId}/locations/{location}/collections/default_collection/engines/{appId}/assistants/{assistantId}:streamAssist?alt=sse`，`location==='global'` 时 host 为 `discoveryengine.googleapis.com`，否则 `{location}-discoveryengine.googleapis.com`。
- Produces: `buildUpstreamHeaders(provider: CredentialProvider, config: AdapterConfig): Promise<Record<string, string>>`，含 `Authorization: Bearer <t>`、`X-Goog-User-Project: <projectId>`、`Content-Type: application/json`。
- Produces: `callStreamAssist(deps: { fetchImpl: FetchLike; provider: CredentialProvider; config: AdapterConfig }, payload: unknown, signal: AbortSignal): Promise<UpstreamResponse>`；`UpstreamResponse = { status: number; contentType: string; bodyText(): Promise<string>; sseEvents(): AsyncGenerator<SseEvent> }`；`SseEvent = { data: string }`（非 `data:` 行跳过）。
- Produces: `class UpstreamStatusError extends AdapterError`（携带 `upstreamStatus`）；`class UpstreamBodyError extends AdapterError`（kind=`upstream_body`，detail 为响应前 200 字符脱敏后摘要）。
- Produces: `type FetchLike = (input: string, init?: RequestInit) => Promise<Response>`。

- [ ] **Step 1: 写请求头与 URL 失败测试**

用固定 fake token 断言三个头的精确值；断言 URL 在 `GE_LOCATION=global` 与 `GE_LOCATION=us` 两种配置下的完整字符串；断言 headers 对象不含 config 之外的键。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- upstream-client.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 credentials 与 client**

`callStreamAssist` 用注入 fetchImpl 发 POST，`AbortSignal.any([signal, AbortSignal.timeout(config.upstreamTimeoutMs)])`；非 2xx 读 body 前 200 字符脱敏后抛 `UpstreamStatusError`；2xx 返回 `UpstreamResponse`，`sseEvents` 按行扫描 `data:` 前缀（含 CRLF 容错）。

- [ ] **Step 4: 写上游错误分类测试**

fake fetch 返回 401/403/429/500：断言抛 `UpstreamStatusError` 且 `httpStatus` 等上游状态、429 `retryable=true`、`detail` 中响应体里的 `Bearer xxx` 已脱敏；fetch 抛 `AbortError`（外部取消）时错误可识别为取消（不抛 5xx）。

- [ ] **Step 5: 运行验证并提交**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

```bash
git add src/upstream test/unit/upstream-client.test.ts
git commit -m "feat: 上游客户端、Bearer 凭证头与错误分类"
```

### Task 5: SSE/JSON 响应解析与 OpenAI 分片转换（tasks 1.4）

**Files:**
- Create: `src/upstream/sse-parse.ts`、`src/protocol/openai-response.ts`
- Test: `test/unit/sse-parse.test.ts`、`test/fixtures/`（正常流、非流式 JSON、空响应、异常 JSON、HTML 404 页共 5 个 `.txt`/`.json` 夹具，内容为构造数据，不含真实凭据）

**Interfaces:**
- Consumes: `UpstreamResponse.sseEvents()`。
- Produces: `parseAssistEvents(events: AsyncGenerator<SseEvent>): AsyncGenerator<AssistEvent>`；`AssistEvent = { kind: 'text' | 'thought' | 'session'; text?: string; session?: string }`，取 `answer.replies[].groundedContent.content.{text,thought}` 与 `sessionInfo.session`；单事件 JSON 解析失败跳过并计数。
- Produces: `classifyUpstreamBody(contentType: string, bodyText: string): 'sse' | 'json_full' | 'empty' | 'bad'`：`text/event-stream` → sse；`application/json` 或首字符 `{`/`[` → json_full；空 → empty；首字符 `<` 或 `text/html` → bad。
- Produces: `parseFullJsonResponse(bodyText: string): AssistEvent[]`（非流式 JSON 容错：整个 body 一条 JSON，取 `answer.replies` 路径；路径缺失抛 `UpstreamBodyError`）。
- Produces: `consumeUpstream(resp: UpstreamResponse): AsyncGenerator<AssistEvent>`——统一响应侧入口：先 `classifyUpstreamBody`（sse 走 `parseAssistEvents`，json_full 走 `parseFullJsonResponse`，empty/bad 抛 `UpstreamBodyError`），供 Task 7 executor 消费，永不漏出原始解析异常堆栈。
- Produces: `sseHeader(): string`（`data: {"id"...}` 首帧含 role delta）、`chunkToSse(chunk: OpenAiChunk): string`、`doneFrame(): string`、`makeChatChunk(chatId, created, model, delta, finishReason?): OpenAiChunk`。
- Produces: `assembleNonStreamResponse(chatId, created, model, text, thought): OpenAiChatCompletion`（POC 形态：`choices[0].message.{role,content,reasoning_content?}`，`finish_reason='stop'`）。

- [ ] **Step 1: 写夹具解析失败测试**

五个夹具逐一断言（经 `consumeUpstream` 或其子函数驱动）：正常 SSE 流产出按序 text 事件与一个 session 事件；非流式 JSON 产出合并 text 事件；空响应抛 `UpstreamBodyError`（kind=`upstream_body`）；异常 JSON（截断/乱码）抛 `UpstreamBodyError` 且 message 不含原始乱文超过 50 字符；HTML 404 页抛 `UpstreamBodyError` 且 message 不含 `<html>` 原文、含 `upstream` 字样。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- sse-parse.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 sse-parse 与分类**

`sseEvents()` 遇到 JSON 解析失败的单个事件跳过（不抛）；`classifyUpstreamBody` + `parseFullJsonResponse` 一起在拿到 body 后给出「可识别结果或明确错误」二选一，永不抛出原始解析异常堆栈。

- [ ] **Step 4: 写 OpenAI 分片组装测试**

断言 `makeChatChunk` 输出含 `id=chatcmpl-<12hex>` 形态、`object='chat.completion.chunk'`、`choices[0].delta` 与 `finish_reason`；`chunkToSse` 产出 `data: {...}\n\n`；`assembleNonStreamResponse` 的 `object='chat.completion'`；thought 文本进 `reasoning_content` 不进 `content`。

- [ ] **Step 5: 运行验证并提交**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

```bash
git add src/upstream/sse-parse.ts src/protocol/openai-response.ts test/unit/sse-parse.test.ts test/fixtures
git commit -m "feat: SSE 与非流式响应解析、OpenAI 分片转换"
```

### Task 6: 稳定会话键（tasks 1.5）

**Files:**
- Create: `src/session/session-key.ts`
- Test: `test/unit/session-key.test.ts`

**Interfaces:**
- Consumes: contracts `computeSessionDigest(parts)`、`buildStickyKey(callerId, digest)`、`KEY_COMPONENT_PATTERN`；Task 3 `extractDigestInputs`。
- Produces: `normalizeForDigest(text: string): string`——`\s+` 折叠为单空格后 trim。
- Produces: `resolveSessionKey(input: { callerId: string; explicitSessionId: string | null; systemPrompt: string | null; firstUserMessage: string }): { sessionKey: string; digestSource: 'explicit' | 'derived' }`；`explicitSessionId` 合法时 `computeSessionDigest([sessionId])`，否则 `computeSessionDigest([normalize(systemPrompt ?? ''), normalize(firstUserMessage)])`；返回值只含键与来源标记，不含正文。

- [ ] **Step 1: 写会话键失败测试**

覆盖：显式 `user=a1` 与无显式时摘要源不同；同一对话在 messages 里加 `name`、`tool_call_id`、多余空 assistant 消息（非首条）后键不变；system 与首条 user 的内部空白差异（换行 vs 空格）键不变；首条 user 之后的消息内容大改键不变；两个 caller 相同提示词键不同；caller_id 含 `:` 时 `buildStickyKey` 抛错被转为 `invalid_request`；返回对象不含 `systemPrompt`/`firstUserMessage` 字段（键集合断言）。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- session-key.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 resolveSessionKey**

直接组合 contracts 函数，不重复实现哈希；callerId 先用 `KEY_COMPONENT_PATTERN` 校验。

- [ ] **Step 4: 运行验证**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/session/session-key.ts test/unit/session-key.test.ts
git commit -m "feat: 稳定会话键与 caller 隔离"
```

### Task 7: IdentitySelector 端口与单身份实现（tasks 2.1）

**Files:**
- Create: `src/identity/types.ts`、`src/identity/single-identity.ts`、`src/identity/fake.ts`
- Test: `test/unit/identity-selector.test.ts`

**Interfaces:**
- Consumes: Task 2 `AdapterError`。
- Produces: `interface IdentityLease { attemptId: string; identityId: string; scope: string; internalSessionId: string }`；`type AttemptResult = 'success' | 'failed' | 'cancelled'`；`interface IdentitySelector { select(input: { callerId: string; sessionKey: string; model: string }): Promise<IdentityLease>; release(lease: IdentityLease, result: AttemptResult): Promise<void> }`（design D4 签名，`attemptId` 形态 `att_<uuid>`）。
- Produces: `createSingleIdentitySelector(cfg: { identityId: string; scope: string; internalSessionId: string }): IdentitySelector`——select 返回同一身份；identityId 为空时 select 抛 `AdapterError(kind='identity_unavailable', retryable=true)`；release 幂等（重复 release 不抛、不重复计数）。
- Produces: `createFakeSelector(overrides?): IdentitySelector`——可注入 select 抛错、调用计数、固定 attemptId 序列，供 Task 8 及后续集成测试使用。

- [ ] **Step 1: 写 selector 失败测试**

覆盖：正常 select 返回配置身份且 `attemptId` 匹配 `att_<uuid>`；release 后再 release 幂等；空 identityId 时 select 抛 `identity_unavailable` 且 `retryable=true`；fake selector 记录 select/release 调用次数与入参。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- identity-selector.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现端口与两个实现**

单身份实现不引入任何池化逻辑；`internalSessionId` 本阶段用 `ge-session-{uuid}` 占位（GE session 粘滞归调度 change）。

- [ ] **Step 4: 运行验证并提交**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

```bash
git add src/identity test/unit/identity-selector.test.ts
git commit -m "feat: IdentitySelector 端口与单身份实现"
```

### Task 8: 执行编排——取消、断流与有限重试（tasks 2.2）

**Files:**
- Create: `src/executor/assist-executor.ts`
- Test: `test/unit/assist-executor.test.ts`

**Interfaces:**
- Consumes: Task 4 `callStreamAssist`、Task 5 `consumeUpstream`、Task 6 会话键、Task 7 `IdentitySelector`/`IdentityLease`、Task 2 错误分类。
- Produces: `interface ExecuteDeps { fetchImpl: FetchLike; provider: CredentialProvider; selector: IdentitySelector; config: AdapterConfig; onLedger: (event: AttemptLedgerDraft) => void; metrics: AttemptMetrics }`。
- Produces: `executeAssist(deps, input: ExecuteInput): AsyncGenerator<ExecutorEvent>`；`ExecuteInput = { callerId: string; model: string; body: unknown; correlationId: string; signal: AbortSignal }`；`ExecutorEvent = { type: 'chunk'; data: string } | { type: 'error'; error: AdapterError } | { type: 'end' }`（`data` 为已序列化 SSE 帧，`end` 后生成器终止）。
- Produces: `AttemptLedgerDraft = { attemptId: string; attemptNo: number; status: 'success' | 'failed' | 'cancelled'; errorClass: string | null; switchedIdentity: boolean; firstChunkMs: number | null; totalMs: number; lease: { identityId: string; scope: string; internalSessionId: string } }`；`AttemptMetrics = { observeAttempt(d: AttemptLedgerDraft & { callerId: string; model: string }): void }`。

- [ ] **Step 1: 写取消与断流失败测试**

取消：执行中 abort 外部 signal，fake fetch 断言收到的 init.signal.aborted=true，生成器收到 `end`，`onLedger` 收到 `status='cancelled'`，selector.release 被调用一次。
断流（输出前）：首个 SSE 帧前连接被 fake 掐断且 `maxRetries=1`，断言第二次 attempt 的 `attemptId` 与第一次不同、`attemptNo=2`、`switchedIdentity=false`、最终成功产出 chunk。
断流（输出后）：已产出 2 个 text chunk 后上游断开，断言缓冲内容以 chunk 下发、随后是一个 `error` 事件（`retryable=true`）、无第二次 attempt（fake fetch 只被调用一次）、`onLedger` 收到 `status='failed'`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- assist-executor.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现执行编排**

流程：`parseChatRequest` → `resolveSessionKey`（进关联日志，不进上游请求体）→ `selector.select` → `buildStreamAssistPayload` → `callStreamAssist` → `consumeUpstream` 逐事件转 OpenAI 帧。首次 chunk 前的 5xx 与连接类错误触发重试：释放旧租约、新 attempt_id 重新 select；`invalid_request` 与上游 4xx 不重试。signal aborted 时立即 abort 上游、释放租约、记 cancelled。内部不把未知异常吞成成功。

- [ ] **Step 4: 运行验证**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/executor test/unit/assist-executor.test.ts
git commit -m "feat: 执行编排的取消、断流与有限重试"
```

### Task 9: 通道一台账与指标（tasks 2.3）

**Files:**
- Create: `src/ledger/sink.ts`、`src/ledger/attempt-event.ts`、`src/server/metrics.ts`
- Modify: `package.json`（加 `prom-client ^15`）
- Test: `test/unit/ledger.test.ts`、`test/unit/metrics.test.ts`

**Interfaces:**
- Consumes: contracts `channel1LedgerEventSchema`、`Channel1LedgerEvent`、`METRIC_CATALOG`；Task 8 `AttemptLedgerDraft`（含 `lease`）。
- Produces: `interface LedgerSink { append(event: Channel1LedgerEvent): Promise<void> }`；`class InMemoryLedgerSink implements LedgerSink`（`events: Channel1LedgerEvent[]`）；`class LoggingLedgerSink implements LedgerSink`（单行 JSON 到注入 logger，正文不含提示词）。
- Produces: `buildChannel1Event(input: { callerId: string; correlationId: string; model: string; draft: AttemptLedgerDraft; receivedAt: Date; finishedAt: Date }): Channel1LedgerEvent`——从 `draft.lease` 取身份字段，组装后过 `channel1LedgerEventSchema.parse`，`usage={query_count:1}`，`pod=null`、`slot=null`、`window_reset_at=null`、`started_at` 可空。
- Produces: `createAttemptMetrics(registry?: Registry): AttemptMetrics`——登记 `jupiter_model_requests_total{caller_id,model,channel,status}`（counter）、`jupiter_request_duration_ms{caller_id,channel}`、`jupiter_request_first_chunk_ms{caller_id,channel}`（histogram），channel 固定 `channel1`，`status` 取 HTTP 状态字符串。

- [ ] **Step 1: 写台账失败测试**

成功 draft → 事件 `usage.query_count===1`、`status='success'`、`error_class=null`、schema parse 通过；失败 draft → `status='failed'`、`error_class='upstream_status_429'`；schema 拒绝多余键（往事件塞 `prompt_text` 后 parse 抛错）；`LoggingLedgerSink` 输出行 JSON.parse 后不含 `prompt`、`Bearer`、`sk-` 子串。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test -- ledger.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 sink 与事件组装**

`package.json` 增加 `prom-client ^15` 依赖并 `npm install`。时间字段 ISO 8601；`first_chunk_ms` 直接取 draft。

- [ ] **Step 4: 写指标测试**

断言三个指标名都能通过 contracts `metricNameSchema`；`observeAttempt` 后 `await registry.metrics()` 输出含 `jupiter_model_requests_total` 且带 `caller_id="c1"` 标签；未登记名（如 `jupiter_foo_total`）`metricNameSchema` 拒绝（防自造指标）。

- [ ] **Step 5: 运行验证并提交**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS。

```bash
git add src/ledger src/server/metrics.ts test/unit/ledger.test.ts test/unit/metrics.test.ts package.json package-lock.json
git commit -m "feat: 通道一台账事件、LedgerSink 与查询指标"
```

### Task 10: 脱敏端到端断言（tasks 2.4 收口）

**Files:**
- Create: `test/unit/redaction-e2e.test.ts`
- Modify: 无新源码；如断言暴露缺口，修对应模块并在本任务提交说明中列出。

**Interfaces:**
- Consumes: Task 4–9 全部产物。

- [ ] **Step 1: 写端到端泄露断言测试**

场景一：fake fetch 返回 500 且 body 混入 `Authorization: Bearer ya29.fake` 与 `sk-abc123...`，走完整 `executeAssist`，收集全部 `ExecutorEvent`，断言序列化后不含 `ya29.fake`、`sk-abc123`。
场景二：构造含 `user` 提示词正文的请求执行成功流，收集台账事件与指标输出，断言不含提示词正文片段。
场景三：`toErrorBody(AdapterError)` 序列化后不含 `Bearer`、`sk-`、`X-Goog-User-Project` 值、`identity_unavailable` 字样。

- [ ] **Step 2: 运行验证**

Run: `npm test && npm run typecheck`
Expected: 全部 PASS；如失败，修实现而非放宽断言。

- [ ] **Step 3: Commit**

```bash
git add test/unit/redaction-e2e.test.ts
git commit -m "test: 日志与错误响应脱敏端到端断言"
```

### Task 11: 静态收尾与场景追踪（验收）

**Files:**
- Modify: `openspec/changes/add-assistant-adapter/tasks.md`（只勾 1.1–1.5、2.1–2.4）
- Create: `openspec/changes/add-assistant-adapter/verification-report.md`

- [ ] **Step 1: 全量验证**

Run: `cd services/assistant-adapter && npm test && npm run typecheck`
Expected: 全部 PASS。
Run: `cd <worktree 根> && npx openspec validate add-assistant-adapter --strict`
Expected: 通过，无 strict 警告。

- [ ] **Step 2: 勾选 tasks.md 并写验证报告**

只勾 1.1–1.5 与 2.1–2.4。`verification-report.md` 记录：已执行场景映射（spec Scenario → 测试文件）、阻塞项（3.1/3.2/3.3、4.1 依赖准入链；4.2 真实查询待用户授权；4.3 控制台接线）与原因、遗留（`identity_unavailable` draft 码待转正、ADC 凭证实现待部署配置、README 单身份限制说明随 4.4）。

- [ ] **Step 3: Commit**

```bash
git add openspec/changes/add-assistant-adapter/tasks.md openspec/changes/add-assistant-adapter/verification-report.md
git commit -m "docs: assistant-adapter 第一阶段任务勾选与验证报告"
```

## 明确不做（保持阻塞）

- 3.1 共享准入包抽取（改 seat-router，等 foundation Task 5–8）、3.2/3.3 准入装配与完整准入链、4.1 依赖准入链的集成测试。
- 4.2 真实 streamAssist 查询（消耗真实额度，未经用户明确授权不执行）。
- 4.3 控制台接线（web/console/）。
- 4.4 README 中的单身份限制、回滚与外部验收章节随收尾补齐。
- HTTP 路由（/v1/chat/completions、/v1/models、health、metrics 端点）属 3.3，本阶段只交付可被路由层调用的库形态。
