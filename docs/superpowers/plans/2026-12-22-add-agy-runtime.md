# add-agy-runtime 实施计划（通道二执行层）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 POC 03 生产化为 `services/agy-shell/`（协议执行、会话、用量），新增 `services/seat-agent/`（Pod 级进程生命周期、隔离、排空），覆盖 tasks.md 1.1–4.3。

**Architecture:** agy-shell 随身份实例运行，保留 POC 03 已验证的 node:http 流式路径与 8 个 vendor 模块，外层补生产配置、台账与指标；seat-agent 每个 Pod 一个，用 fastify 管理一批 agy-shell 子进程，负责身份目录、版本校验、状态机、空闲回收与排空。seat-router 只与 seat-agent 通话。

**Tech Stack:** Node ≥22.13 <23、TypeScript 7.1.2（NodeNext）、vitest 5、zod 4、fastify 5（仅 seat-agent）、`@deepseek-ai/dsh-llm@0.2.2-rc.1` + `@deepseek-ai/dsh-attachment@0.2.2-rc.1`（vendor 依赖）、`@jupiter/contracts`（file: 相对路径依赖）。

**Spec:** openspec/changes/add-agy-runtime/{proposal.md,design.md,tasks.md,specs/agy-runtime/spec.md}；契约来源 shared/contracts/。

## Global Constraints

所有任务隐含遵守；执行 agent 的任务简报必须逐条带上。

- 工作目录固定为 worktree：`/Users/kaixin/00.github-private/Jupiter/.worktrees/add-agy-runtime`，分支 `add-agy-runtime`。所有命令在该目录内执行。
- 禁止修改：`services/seat-router/`、`web/console/`、`pocs/`、根 `package.json` 与 `package-lock.json`、`.superpowers/`、`shared/contracts/src/`（contracts 是 add-platform-contracts 的领地，本 change 只消费不改动）。
- 不接入根 workspaces；`services/agy-shell/`、`services/seat-agent/` 各自独立 package.json；contracts 依赖写 `"@jupiter/contracts": "file:../../shared/contracts"`。
- contracts 是 workspaces 包：首次消费前在 worktree 内跑 `npm run build --prefix shared/contracts`（产物 dist/ 已被 .gitignore 覆盖，不算改源码）。
- 错误码只能取 `AVAILABLE_ERROR_CODES`（非 draft）。`identity_unavailable`、`channel_frozen_by_tos`、`daily_quota_exhausted` 均为 draft，本 change 不使用，留给调度 change 提升。
- 台账事件一律走 `channel2LedgerEventSchema`，不私改 schema、不私定义台账字段；`usage_update` 不入账。
- 指标：已注册名直接用（`jupiter_request_duration_ms` 带 `caller_id`+`channel`、`jupiter_identity_state_count` 带 `state`）。agy-runtime 特有指标用本地 MetricsSink，命名遵循 contracts 形态（`jupiter_agy_*`）但**不**声称已注册；待注册清单写入代码头注释与 verification-report。这是 design D6「指标遵循 contracts」在本 change 的落地口径，已列入待用户确认项。
- 日志与台账事件禁止出现：凭据、完整令牌、提示词正文、MCP 令牌（spec 硬性 MUST NOT）。
- 不修改官方 agy 二进制与发布物；真实 agy 实弹调用、E1 容器基线是外部验收，测试结果不得标为实弹结论；本计划全部测试只用 fake-agy 夹具，不访问 Google 网络。
- POC 03（`pocs/03-agy-shell/`）只读；vendor 模块迁入时保留来源注释（dsh-agy-native `a93fb2b`，经 POC 03 转入），本计划对 vendor 的唯一功能性修改是 Task 2 的 `extraAgyArgs` 注入，须在文件头注明。
- commit message 中文：标题一行只讲一件事，细节放正文分点；每任务至少一次提交。
- 测试一律 vitest（仓库约定）；seat-router 的 unit/integration 双配置模式照搬为 unit/process 双配置。

## Review Focus

规格隐含但单靠任务测试最难覆盖、最易咬人的五类输入：

1. **秘密与提示词泄漏**：任何错误响应、日志行、台账事件在配置错、上游错、断流错时都不得带出令牌与提示词正文 → Task 2 脱敏单测 + Task 6 事件字段断言钉死。
2. **usage_update 误入账**：上游水位更新若混入回合账面会虚增 token 消耗 → Task 5 专用测试。
3. **僵尸进程**：agy-shell 或 agy 子进程在父进程异常退出、取消、排空超时后必须真正退出 → Task 3 取消测试、Task 9 退出测试、Task 11 排空测试均断言子进程 PID 已退出。
4. **身份目录穿越**：identity_id 含 `..`、`/`、绝对路径时目录分配必须拒绝 → Task 7 专用测试。
5. **无认证监听非回环**：令牌未配置时管理端口必须只绑 127.0.0.1，配置令牌后未认证请求 401 → Task 9 两条测试。

---

### Task 1: agy-shell 工程脚手架与 POC 03 协议层迁移（tasks.md 1.1）

**Files:**
- Create: `services/agy-shell/package.json`、`tsconfig.json`、`vitest.config.ts`
- Create: `services/agy-shell/src/vendor/`（自 `pocs/03-agy-shell/src/vendor/` 迁入 acp-client.ts、mcp-bridge.ts、session-sync.ts、worker-pool.ts、trajectory-db.ts、binary.ts、catalog.ts、types.ts 共 8 文件，逐文件加来源头注释）
- Create: `services/agy-shell/src/{openai-translate.ts, breaker.ts, shell-config.ts, server.ts, main.ts}`（自 POC 03 同名文件迁入）
- Create: `services/agy-shell/fixtures/fake-agy.mjs`（自 POC 03 迁入）
- Test: `services/agy-shell/test/unit/poc-offline.test.ts`（POC `test/offline.test.mjs` 的 10 项断言移植）

**Interfaces:**
- Produces: `loadShellConfig(env?): ShellConfig`、`startShellServer(cfg): Promise<ShellServer>`（port/close/breaker/usageLedger），后续所有 agy-shell 任务在其上扩展；`fixtures/fake-agy.mjs` 作为 ACP 假上游，被本服务与 seat-agent 测试共用（相对路径 `../agy-shell/fixtures/fake-agy.mjs`）。

- [ ] **Step 1: 先构建 contracts（一次性前置）**

Run: `npm run build --prefix shared/contracts`
Expected: `shared/contracts/dist/index.js` 生成，无报错。

- [ ] **Step 2: 建工程骨架**

`package.json` 要点：`"type": "module"`、engines 同仓库（`>=22.13.0 <23`）、deps：`@deepseek-ai/dsh-attachment@0.2.2-rc.1`、`@deepseek-ai/dsh-llm@0.2.2-rc.1`、`zod@^4.6.7`、`@jupiter/contracts: file:../../shared/contracts`；devDeps：`typescript@^7.1.2`、`@types/node@^22.20.8`、`vitest@^5.1.2`。scripts：`test`/`typecheck`/`build`。`tsconfig.json` 与 `services/seat-router/tsconfig.json` 同构（rootDir src、outDir dist、NodeNext、strict、noUncheckedIndexedAccess）。`vitest.config.ts` include `test/unit/**/*.test.ts`。

- [ ] **Step 3: 迁移源码与夹具**

8 个 vendor 文件 + 5 个 src 文件 + fake-agy.mjs 原样拷入；每个 vendor 文件顶部插入注释块：来源 dsh-agy-native `a93fb2b`、经 `pocs/03-agy-shell` 转入、本 change 内的修改清单（当前为空）。不改任何逻辑。

- [ ] **Step 4: 移植 10 项离线断言到 vitest**

`poc-offline.test.ts`：`import { test, expect } from 'vitest'` + `node:assert/strict` 语义换成 expect。10 项断言清单（与 POC 一一对应）：healthz ok、/v1/models 列表、非流式补全含 usage 与 stop、流式含 role/delta/finish/usage/[DONE]、`x-agy-session` 热会话复用（rpc.log 只 1 次 session/new）、并行 tool_calls 与 tool 结果续会话、上游 429 首停+冷却 503、TOS 403 冻结 503、Bearer 鉴权 401/200、breaker 单元测试（429 窗口/冷却/冻结）。setup 差异：测试临时目录里额外写 `AGY_SHELL_IDENTITY_ID=it-fixture` 与 `AGY_SHELL_IDENTITY_ROOT=<tmp>`（fake-agy 忽略 `--gemini-dir` 等未知参数，无需改夹具即可通过）。注意 POC 版该测试跑的是 `dist/*.js`，vitest 直接 import `../src/*.ts`。

- [ ] **Step 5: 安装并跑测试**

Run: `npm install --prefix services/agy-shell && npm test --prefix services/agy-shell`
Expected: 10 项断言全过；若 vendor 在 Node 22 下有类型报错，修 tsconfig 而非 vendor 逻辑。

- [ ] **Step 6: Commit**

```bash
git add services/agy-shell
git commit -m "feat: agy-shell 工程迁入 POC 03 协议模块与离线断言"
```

---

### Task 2: 生产配置、结构化日志、错误映射与关联 ID（tasks.md 1.2）

**Files:**
- Create: `services/agy-shell/src/config.ts`（生产配置，zod）
- Create: `services/agy-shell/src/logger.ts`（JSON 行结构化日志 + 脱敏）
- Create: `services/agy-shell/src/errors.ts`（错误映射）
- Modify: `services/agy-shell/src/vendor/types.ts` + `vendor/worker-pool.ts`（`extraAgyArgs` 注入，唯一 vendor 功能性修改，文件头注明）
- Test: `services/agy-shell/test/unit/config.test.ts`、`logger.test.ts`、`errors.test.ts`

**Interfaces:**
- Produces: `loadProductionConfig(env: NodeJS.ProcessEnv): ProductionConfig`（解析失败 throw `ConfigError`）；`createLogger(cfg): Logger`，`logger.info/warn/error(event: string, fields?: Record<string, unknown>)` 输出单行 JSON；`mapUpstreamError(err): { httpStatus: number; code: string; retryable: boolean; upstreamClass: string }`；`ResolvedAgyAcpConfig` 新增可选字段 `extraAgyArgs?: readonly string[]`。

- [ ] **Step 1: 写 config 失败测试**

`config.test.ts` 断言：a) `AGY_SHELL_IDENTITY_ID` 与 `AGY_SHELL_IDENTITY_ROOT` 必须同给——只给其一 → `loadProductionConfig` throw，message 不含所给值；b) 两者同给 → 解析出 `identityId/identityRoot`，且 `geminiDir=<root>/gemini`、`appDataDir=<root>/app-data`；c) `AGY_SHELL_PORT` 非数字 → throw；d) 端口、空闲分钟、回合超时、429 阈值等缺省值：port 8787、idle 15min、round timeout 300000ms、window 600000、threshold 2、cooldown 600000、startup 30000；e) `AGY_SHELL_TOKEN` 存在时解析为 authToken。

- [ ] **Step 2: 跑测试确认失败**

Run: `npm test --prefix services/agy-shell -- config`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 config.ts**

zod schema；`identityId` 与 `identityRoot` 成对出现校验用 `.superRefine`；数值项 `z.coerce.number()`。`ConfigError.message` 只含字段名与缺失事实，拼 `redactEnv()` 防意外。`shell-config.ts` 保留并改为从 `ProductionConfig` 派生 POC 的 `ShellConfig`（新增字段见 Step 6）。

- [ ] **Step 4: 实现 logger 与脱敏测试**

`logger.test.ts`：a) 输出是单行合法 JSON，含 `ts/level/event`；b) fields 值里出现 `authorization`、`token`、`prompt`、`password` 键（不分大小写、含嵌套）→ 值替换为 `[REDACTED]`；c) 超长字符串字段截断到 2000 字符。

- [ ] **Step 5: 实现 errors.ts 与映射测试**

`errors.test.ts`：`mapUpstreamError` 对 `classifyUpstreamRejection` 的四类输入（rate_limit/tos_violation/auth/unknown）分别映射：rate_limit → 502/retryable、tos_violation → 502/not-retryable（本地类 `channel_frozen` 语义保持 POC 断言）、auth → 502、unknown → 500 + `code: 'internal_error'`（contracts 非 draft 码）。断言返回对象的 `code` 永远在 `AVAILABLE_ERROR_CODES` 或 POC 本地类集合内。

- [ ] **Step 6: vendor extraAgyArgs 注入**

`types.ts`：`ResolvedAgyAcpConfig` 加 `extraAgyArgs?: readonly string[]`。`worker-pool.ts` 原 500 行：

```ts
extraArgs: await supportsProcessPerSession(agyPath) ? ['--process-per-session'] : [],
```

改为：

```ts
extraArgs: [
  ...(cfg.extraAgyArgs ?? []),
  ...(await supportsProcessPerSession(agyPath) ? ['--process-per-session'] : []),
],
```

（`cfg` 为该处已有的 `getConfig()` 返回值，以实际变量名为准。）`shell-config.ts` 的 `ShellConfig` 增加可选 `identityId?/identityRoot?`，`identityRoot` 存在时 `agy.extraAgyArgs = ['--gemini-dir', path.join(root,'gemini'), '--app-data-dir', path.join(root,'app-data')]`。

- [ ] **Step 7: 全量测试通过 + Commit**

Run: `npm test --prefix services/agy-shell`
Expected: POC 10 项 + 新增全过。
```bash
git add services/agy-shell
git commit -m "feat: agy-shell 生产配置、脱敏日志与错误映射"
```

---

### Task 3: 回合接口生产化——关联 ID、超时、取消、断开与断流（tasks.md 1.3）

**Files:**
- Create: `services/agy-shell/src/round-registry.ts`（在途回合登记）
- Modify: `services/agy-shell/src/server.ts`、`main.ts`、`fixtures/fake-agy.mjs`
- Test: `services/agy-shell/test/unit/rounds.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `mapUpstreamError`、logger；vendor `TurnResult`。
- Produces: `RoundRegistry` 类：`register(round: { roundId: string; abort: AbortController }): void`、`finish(roundId): void`、`get(roundId): RegisteredRound | undefined`、`snapshot(): { roundId: string }[]`。HTTP 面：`POST /internal/rounds/:roundId/cancel` → 200 `{cancelled:true}` / 404；回合请求头 `x-jupiter-correlation-id`、`x-jupiter-attempt-id` 合法性用 contracts `correlationIdSchema`/`attemptIdSchema` 校验，非法 → 400。

- [ ] **Step 1: 扩展 fake-agy 场景**

fixtures/fake-agy.mjs 增加三个提示词触发场景（沿用 POC 的 SIMULATE_ 前缀惯例）：`SIMULATE_MIDSTREAM_DROP`（输出 2 个分片后子进程直接 exit 1）、`SIMULATE_SLOW_STREAM`（每分片间隔 300ms，共 5 片）、`SIMULATE_USAGE_UPDATE`（回合中发 usage_update 通知，最终 session/prompt 结果仍带 usage）。另支持 `--version` 参数打印 `fake-agy 0.0.0-test`（Task 8 用）。

- [ ] **Step 2: 写失败测试（四场景 + 关联 ID）**

`rounds.test.ts`：
a) **正常完成**：请求带头 `x-jupiter-correlation-id: req_test12345678`、`x-jupiter-attempt-id: att_<uuid>`，200 且响应头回显两值，结束事件（经测试注入的 sink，见 Task 6 接口；本任务先用 server 暴露的 `onRoundEvent` 回调数组）收到 `{kind:'end', correlationId, attemptId, totalMs>0}`；
b) **中途断开**：发 `SIMULATE_SLOW_STREAM` 流式请求，收到首片后 abort fetch → 500ms 内 server 端 `onRoundEvent` 收到 `kind:'end', reason:'client_disconnected'`，且 fake-agy 子进程在该回合的 stdin 关闭（用 rpc.log 无后续分片断言）；
c) **显式取消**：慢流进行中 `POST /internal/rounds/<roundId>/cancel` → 200，客户端收到 502 `upstream_error`（message 含 cancelled），`onRoundEvent` end 事件 `reason:'cancelled'`；对不存在 roundId → 404；
d) **超时**：cfg round timeout 设 200ms 发慢流 → 响应以 504 结束，end 事件 `reason:'timeout'`；
e) **断流保留**：`SIMULATE_MIDSTREAM_DROP` 流式 → 客户端已收到的分片内容非空，响应以 502 结束，`onRoundEvent` end 事件 `reason:'upstream_error'`；不发起新身份重放（断言 fake-agy 该会话 rpc.log 无第二次 session/new）。
f) 非法关联头（`x-jupiter-correlation-id: bad id!`）→ 400。

- [ ] **Step 3: 跑测试确认失败**

Run: `npm test --prefix services/agy-shell -- rounds`
Expected: FAIL。

- [ ] **Step 4: 实现 round-registry 与 server 改造**

server.ts：回合开始时 register（roundId = attempt-id 头或 `att_` 随机 uuid，回显响应头 `x-jupiter-round-id`）；`res.on('close')` 已有 abort 逻辑接入 registry；新增 timeout 分支（AbortSignal.timeout 或手写 timer，回合结束清除）；`/internal/rounds/:roundId/cancel` 路由（internal 路由不走 Bearer 鉴权之外的额外校验，但 listen 仍 127.0.0.1）；流式与非流式结束统一走 `finishRound()` 发 end 事件。main.ts 无需改（回调由库式使用方注入）。

- [ ] **Step 5: 跑测试通过 + Commit**

Run: `npm test --prefix services/agy-shell`
Expected: 全过。
```bash
git add services/agy-shell
git commit -m "feat: agy-shell 回合取消、超时与断开处理"
```

---

### Task 4: MCP 桥回环隔离测试（tasks.md 2.1）

**Files:**
- Test: `services/agy-shell/test/unit/mcp-isolation.test.ts`（vendor mcp-bridge 行为验证，不改 vendor）

**Interfaces:**
- Consumes: vendor `LoopbackMcpBridge`、`McpSessionEndpoint`。

- [ ] **Step 1: 写失败测试**

`mcp-isolation.test.ts`：
a) `bridge.start()` 后监听地址解析为 `127.0.0.1`（endpoint.url host 断言）；
b) 两个会话各取 endpoint，会话 A 的令牌 + 会话 B 的 URL 路径组合请求 → 4xx 拒绝，响应体不含任何令牌值；
c) URL 路径错（正确令牌 + 篡改路径）→ 拒绝；
d) 无令牌请求 → 拒绝；
e) 从非回环地址不可达：绑死 127.0.0.1 后用本机非回环地址（`os.networkInterfaces()` 取一个非 127 地址，跳过则标 skip）连接 → ECONNREFUSED/超时。
（vendor 已实现这些行为；本任务是把 spec 场景钉成回归测试。）

- [ ] **Step 2: 跑测试**

Run: `npm test --prefix services/agy-shell -- mcp-isolation`
Expected: 若 vendor 行为与断言有出入 → 停下报告，不擅自改 vendor 语义。
Expected: PASS 后 Commit：
```bash
git add services/agy-shell
git commit -m "test: MCP 桥回环与令牌隔离回归"
```

---

### Task 5: usage 提取与两代口径归一（tasks.md 2.2）

**Files:**
- Create: `services/agy-shell/src/usage.ts`
- Modify: `services/agy-shell/src/openai-translate.ts`（TurnResult 携带归一 usage 与 raw）
- Test: `services/agy-shell/test/unit/usage.test.ts`

**Interfaces:**
- Produces: `normalizeUsage(raw: AcpPromptUsage | undefined, opts: { quotatype: string }): NormalizedUsage`，`NormalizedUsage = { status: 'ok' | 'missing'; reason?: string; normalized?: { prompt_tokens: number; candidates_tokens: number; thoughts_tokens: number; cached_tokens: number; total_tokens: number; quotatype: string }; raw?: AcpPromptUsage }`。

- [ ] **Step 1: 写失败测试（三类 + 两代口径）**

`usage.test.ts`：
a) **prompt usage 入账**：`normalizeUsage({inputTokens:100, outputTokens:50, thoughtTokens:10, cachedReadTokens:20, totalTokens:180}, {quotatype:'arjuna'})` → status ok，`prompt_tokens` 按 totalTokens 归一口径 = input+cachedRead+cachedWrite 与 total 一致（180−50−10=120）；raw 原样保留；
b) **缺 usage**：`normalizeUsage(undefined)` 与 `normalizeUsage({})` → status `'missing'`，`reason` 非空，`normalized` 为 undefined（不填零）；
c) **两代差异**：input 已含缓存读的口径（totalTokens < input+output 组合）→ 以 totalTokens 为准归一，两字段不重复计入；
d) **usage_update 不入账**：集成断言——`SIMULATE_USAGE_UPDATE` 流式回合结束后，server 侧 end 事件 usage 只含 session/prompt 最终 usage 一次，usage_update 的中间值不出现在任何 usage 字段。

- [ ] **Step 2: 跑测试确认失败 → 实现 → 通过**

Run: `npm test --prefix services/agy-shell -- usage`
Expected: 先 FAIL 后 PASS。quotatype 取 `ProductionConfig.quotatype`（env `AGY_SHELL_QUOTATYPE`，默认 `'arjuna'`，Task 2 schema 补此字段）。

- [ ] **Step 3: Commit**

```bash
git add services/agy-shell
git commit -m "feat: agy-shell usage 提取与两代口径归一"
```

---

### Task 6: LedgerSink、指标与 /healthz 观测面（tasks.md 2.3）

**Files:**
- Create: `services/agy-shell/src/ledger-sink.ts`、`src/metrics.ts`
- Modify: `services/agy-shell/src/server.ts`（回合事件接 sink/metrics；/healthz 扩展）
- Test: `services/agy-shell/test/unit/ledger.test.ts`、`metrics.test.ts`

**Interfaces:**
- Produces:
  - `interface LedgerSink { write(event: AgyRuntimeEvent): void }`；`AgyRuntimeEvent = { kind: 'start' | 'end'; channel: 'channel2'; correlationId: string; attemptId: string; identityId: string; model: string; sessionKey: string; internalSessionId?: string; status?: 'success' | 'failed'; errorClass?: string | null; firstChunkMs?: number | null; totalMs?: number | null; usage?: NormalizedUsage; receivedAt: string; startedAt: string | null; finishedAt: string; usageMissingReason?: string }`。
  - `createInMemorySink(): LedgerSink & { events: AgyRuntimeEvent[] }`；`createLogSink(logger): LedgerSink`（log 事件名 `ledger_event_local`，附 `persisted: false`）。
  - `toChannel2LedgerEvent(event, ctx: { callerId: string; scope: string; pod: string | null; slot: number | null }): Channel2LedgerEvent`——仅在 `usage.status==='ok'` 时可构造并用 `channel2LedgerEventSchema.parse` 校验；missing 时 throw `UsageMissingError`（调用方不得伪造零值事件）。
  - `createMetrics(): Metrics`：`counter(name, labels?)`、`gauge(name, labels?, value)`、`observe(name, labels?, ms)`、`snapshot(): MetricSnapshot[]`；`/internal/metrics` 返回 snapshot JSON。

- [ ] **Step 1: 写失败测试**

`ledger.test.ts`：a) 回合完成 → inMemorySink 收到 start+end 两条，start 含 `correlationId/attemptId/identityId/model`，end 含 `status:'success'` 与 usage；b) `toChannel2LedgerEvent` 构造成功事件通过 `channel2LedgerEventSchema`（contracts 真校验）；c) usage missing 的回合 end 事件带 `usageMissingReason`，调用 `toChannel2LedgerEvent` → throw；d) sink 事件与 log 输出的 JSON 串里不含请求 prompt 正文（发 `SIMULATE_SECRET_MARKER` 提示词，断言 sink.events 与 logSink 输出均无该串）；e) `createLogSink` 每条带 `persisted: false`。
`metrics.test.ts`：a) 回合结束 `jupiter_request_duration_ms`（labels `caller_id='seat-agent', channel='channel2'`）有非负观测；b) 取消 → `jupiter_agy_round_cancels_total` +1；c) MCP 超时 → `jupiter_agy_mcp_timeouts_total`（fake 场景：`AGY_SHELL_MCP_TEST_TIMEOUT=1` 环境触发 vendor 超时路径，若不可注入则以单测直接调 metrics 计数 API 代替）；d) snapshot 含全部已增指标且 `name` 匹配 contracts `METRIC_NAME_PATTERN`；e) 代码头注释列出待注册清单（静态断言：读本文件源码字符串包含六个待注册名）。

- [ ] **Step 2: 跑测试确认失败 → 实现 → 通过**

Run: `npm test --prefix services/agy-shell -- ledger metrics`
Expected: 先 FAIL 后 PASS。metrics.ts 头注释写明：`jupiter_agy_process_start_failures_total / jupiter_agy_health_failures_total / jupiter_agy_round_cancels_total / jupiter_agy_mcp_timeouts_total / jupiter_agy_usage_missing_total / jupiter_agy_process_rss_bytes` 待注册进 `METRIC_CATALOG`。

- [ ] **Step 3: /healthz 观测面扩展（seat-agent 依赖）**

/healthz 响应增加：`identity_id`、`active_rounds`（registry 快照数）、`last_activity_at`（最近回合完成时刻 ISO，无则 null）、`usage_missing_total`、`persisted: false`（台账未落库事实）。

- [ ] **Step 4: 全量测试 + Commit**

Run: `npm test --prefix services/agy-shell && npm run typecheck --prefix services/agy-shell`
Expected: 全过。
```bash
git add services/agy-shell
git commit -m "feat: agy-shell LedgerSink、指标与健康观测面"
```

---

### Task 7: seat-agent 工程、身份目录与 agy-shell 进程拉起（tasks.md 3.1）

**Files:**
- Create: `services/seat-agent/package.json`、`tsconfig.json`、`vitest.config.ts`、`vitest.process.config.ts`
- Create: `services/seat-agent/src/{config.ts, identity-dirs.ts, shell-process.ts, logger.ts}`、`src/main.ts`
- Test: `services/seat-agent/test/unit/identity-dirs.test.ts`、`test/process/two-identities.test.ts`

**Interfaces:**
- Consumes: agy-shell 产物 `services/agy-shell/dist/main.js`；fixture `services/agy-shell/fixtures/fake-agy.mjs`（进程测试里作为 AGY_BIN）。
- Produces:
  - `allocateIdentityDir(root: string, identityId: string): IdentityDir`，`IdentityDir = { identityId: string; root: string; geminiDir: string; appDataDir: string }`；identityId 必须匹配 `/^[a-z0-9][a-z0-9._-]{0,63}$/`，含 `..`、`/`、`\`、绝对路径前缀 → throw（Review Focus 第 4 条）；目录以 `0o700` 创建。
  - `spawnShellProcess(opts: { entryPath: string; env: NodeJS.ProcessEnv; readyTimeoutMs: number }): Promise<ShellProcess>`，`ShellProcess = { pid: number; port: number; child: ChildProcess; waitExit(): Promise<{ code: number | null; signal: string | null }>; kill(): Promise<void> }`；就绪判定读 env `AGY_SHELL_READY_FILE` 指向的 JSON `{pid, port}`。
  - seat-agent → agy-shell 环境契约（写入 docs/internal-api.md，Task 10 冻结）：`AGY_SHELL_IDENTITY_ID`、`AGY_SHELL_IDENTITY_ROOT`、`AGY_SHELL_READY_FILE`、`AGY_SHELL_PORT=0`、`AGY_BIN`、`AGY_CLI_DISABLE_AUTO_UPDATE=1`。

- [ ] **Step 1: 建工程 + 失败测试（目录分配）**

工程骨架同 Task 1 模式，deps 换 `fastify@^5`；`identity-dirs.test.ts`：a) 合法 id 建出 root/gemini/app-data 三目录且 mode 0700；b) `../escape`、`a/b`、`/abs`、空串 → throw 且未创建任何目录；c) 重复分配同 id → 返回已存在目录（幂等）。

- [ ] **Step 2: 实现 identity-dirs → 通过 → Commit 目录部分**

```bash
git add services/seat-agent
git commit -m "feat: seat-agent 工程与身份目录分配"
```

- [ ] **Step 3: agy-shell ready-file 支持**

Modify `services/agy-shell/src/main.ts`：`startShellServer` 后若 env `AGY_SHELL_READY_FILE` 存在，写 `{pid, port}` JSON（0600）。补一条 agy-shell 单测（ready 文件内容正确）。

- [ ] **Step 4: 写失败测试（两身份并行隔离）**

`test/process/two-identities.test.ts`（走 `vitest.process.config.ts`，`--threadConcurrency=1`）：构造临时 root，起两个 `spawnShellProcess`（agy-shell dist + `AGY_BIN=fake-agy`，各自 identity dir）→ 两 shell 均就绪且端口不同；各发一条非流式回合成功；断言：a) fake-agy 两实例 rpc.log 分属各自 geminiDir（fake-agy 收到 `--gemini-dir` 参数——Task 3 扩展夹具把 argv 追加写进 `AGY_STATE_DIR`/argv.log）；b) 两实例 MCP 会话令牌互用被拒（各自 `/v1/chat/completions` 带 `x-agy-session` 正常、跨实例无共享状态——两实例 sessionKey 相同但会话独立，rpc.log 各自独立）；c) kill 后 `waitExit` 返回且 `child.killed`。

- [ ] **Step 5: 实现 shell-process.ts → 进程测试通过**

spawn 时注入上表环境契约；ready 等待轮询文件（25ms 间隔）至 timeout throw。

- [ ] **Step 6: Commit**

```bash
git add services/seat-agent services/agy-shell
git commit -m "feat: seat-agent 拉起每身份独立 agy-shell 进程"
```

---

### Task 8: 版本固定与 SHA-256 启动校验（tasks.md 3.2）

**Files:**
- Create: `services/seat-agent/src/version-pin.ts`
- Modify: `services/seat-agent/src/shell-process.ts`（spawn 前校验）
- Test: `services/seat-agent/test/unit/version-pin.test.ts`

**Interfaces:**
- Consumes: agy-shell vendor `binary.ts` 的 `probeAgyVersion(path)`（相对 import `../agy-shell/src/vendor/binary.js`？——不可，跨服务只引产物。改为 seat-agent 内置 10 行 `agy --version` 探测，注释注明来源）。
- Produces: `verifyAgyBinary(opts: { binaryPath: string; expectedSha256?: string; receiptPath?: string }): Promise<VerificationResult>`，`VerificationResult = { ok: boolean; actualSha256: string; expectedSha256?: string; version?: string; reason?: 'receipt-mismatch' | 'expected-mismatch' | 'receipt-unreadable' }`。`writeReceipt(binaryPath, receiptPath): Promise<Receipt>`（Receipt = `{ version, sha256, installed_at }`）。

- [ ] **Step 1: 写失败测试**

a) 对 fake-agy.mjs `writeReceipt` → 收据含 sha256 且与 `crypto.createHash('sha256')` 重算一致；b) 正确收据 + 同文件 → ok:true；c) 换一个内容不同的文件（复制 fake-agy 后追加一行）+ 原收据 → `reason:'receipt-mismatch'`；d) `expectedSha256` 显式传错值 → `reason:'expected-mismatch'`；e) 收据文件损坏 JSON → `reason:'receipt-unreadable'`。

- [ ] **Step 2: 实现 → 通过**

Run: `npm test --prefix services/seat-agent -- version-pin`
Expected: 先 FAIL 后 PASS。

- [ ] **Step 3: 接入启动链**

shell-process spawn 前 verify；不 ok → 不 spawn，实例标 unhealthy（Task 9 状态机先以 `InstanceState = 'starting'|'ready'|'busy'|'idle'|'unhealthy'|'draining'|'stopped'` 类型占位），计数 `jupiter_agy_process_start_failures_total`（reason 标签 `sha_mismatch`），日志只记版本与摘要不匹配事实（不含路径外的环境信息）。子进程 env 注入 `AGY_CLI_DISABLE_AUTO_UPDATE=1`。

- [ ] **Step 4: 进程级验证 + Commit**

`test/process/two-identities.test.ts` 增加：错误收据下 spawn 被拒且无新进程（`ps` 断言或 spawn 未被调用桩）。全量测试过。
```bash
git add services/seat-agent
git commit -m "feat: seat-agent 版本固定与 SHA-256 启动校验"
```

---

### Task 9: 实例状态机、健康聚合、异常退出、空闲回收与认证（tasks.md 3.3）

**Files:**
- Create: `services/seat-agent/src/instance.ts`、`src/reaper.ts`、`src/auth.ts`、`src/metrics.ts`（同 agy-shell 模式精简版）
- Modify: `services/seat-agent/src/main.ts`
- Test: `services/seat-agent/test/unit/instance-state.test.ts`、`test/process/lifecycle.test.ts`

**Interfaces:**
- Produces:
  - `class IdentityInstance`：`state: InstanceState`（七态）、`start()`、`stop()`、`markBusy()/markIdle()`、`onProcessExit()`、`health(): { identityId, state, activeRounds, lastActivityAt, pid? }`。转换合法性集中在一处 `canTransition(from, to)`。
  - `class InstanceRegistry`：`get(id)`、`list()`、`podHealth(): { healthy: number; unhealthy: string[]; states: Record<InstanceState, number> }`。
  - `createReaper(registry, opts: { idleTimeoutMs: number; intervalMs: number })`：tick 时对 `state==='idle'` 且无在途回合且 agy-shell `/healthz` 的 `last_activity_at` 早于阈值（或 null）的实例执行 stop → state `stopped`。
  - `createAuthHook(token?: string)`：fastify preHandler；token 配置且请求 `authorization: Bearer <token>` 不符 → 401；token 未配置 → 跳过（server 绑定时强制 127.0.0.1，见 Step 4）。

- [ ] **Step 1: 写失败测试（状态机单测）**

`instance-state.test.ts`：a) `canTransition` 合法表：starting→ready|unhealthy|stopped、ready↔busy、ready→idle、busy→draining、draining→stopped|ready（在途清空后回 ready 不合法——排空后只能 stopped，按 design D5 定：draining→stopped）、任意→unhealthy（进程退出）、unhealthy→stopped|starting（按配置重启）；b) 非法转换 throw。

- [ ] **Step 2: 状态机实现 → 通过 → Commit**

```bash
git add services/seat-agent
git commit -m "feat: seat-agent 七态实例状态机"
```

- [ ] **Step 3: 写失败测试（进程级生命周期）**

`test/process/lifecycle.test.ts`：a) **异常退出**：ready 实例的 agy-shell 子进程被外部 kill → 实例转 unhealthy，`podHealth().unhealthy` 含该 id，`jupiter_agy_health_failures_total` +1，重启开关关闭时不再拉起；b) **空闲回收**：idleTimeoutMs=300ms、agy-shell 无活动 → 1s 内实例转 stopped 且子进程退出（PID 不存活）；c) **在途回合阻止回收**：慢流回合进行中 → reaper 不回收，回合结束后下一 tick 回收；d) **RSS 指标**：实例运行中 reaper 至少一次发出 `jupiter_agy_process_rss_bytes`（labels identity_id，值 >0；采集用 `ps -o rss= -p <pid>`，macOS/Linux 通用）。

- [ ] **Step 4: 实现 instance/reaper/auth → 进程测试通过**

server 监听规则：`AGENT_SERVICE_TOKEN` 未配置 → `listen('127.0.0.1')`；配置了 token 才允许 `0.0.0.0`（env `AGENT_LISTEN_HOST`）。auth 单测：配置 token 后无头/错头请求打 `/v1/identities` → 401。

- [ ] **Step 5: Commit**

```bash
git add services/seat-agent
git commit -m "feat: seat-agent 健康聚合、空闲回收与服务间认证"
```

---

### Task 10: seat-agent 内部 HTTP 接口与接口文档冻结（tasks.md 3.4）

**Files:**
- Create: `services/seat-agent/src/server.ts`（fastify 组装）
- Create: `services/seat-agent/docs/internal-api.md`
- Test: `services/seat-agent/test/unit/api-contract.test.ts`

**Interfaces:**
- Produces（冻结面，写进 docs/internal-api.md，seat-router 按此消费）：
  - `POST /v1/identities/:identityId/start` → 202 `{state}`；实例已 ready → 409 `{error:{code:'instance_busy'}}`；身份目录分配失败 → 400。
  - `POST /v1/identities/:identityId/stop` → 202；在途回合 >0 → 409 并附 `{activeRounds}`（引导先 drain）。
  - `GET /v1/identities` → 200 `{instances:[health()]}`；`GET /v1/identities/:identityId` → 200 / 404 `{error:{code:'identity_not_found'}}`。
  - `POST /v1/identities/:identityId/rounds`：body `{correlation_id, attempt_id, session_key, model, messages, stream?}` → 透传 agy-shell `/v1/chat/completions`（SSE 直通，客户端断开即断上游）；实例非 ready/busy → 503 `{error:{code:'identity_unavailable_local'}}`（本地码，区别于 contracts draft 码 `identity_unavailable`，注释说明）。
  - `POST /v1/rounds/:roundId/cancel` → 透传 agy-shell cancel；roundId 未知 → 404。
  - `POST /v1/drain`：body `{timeout_ms?}`（默认取配置）→ 同步等待：排空完成 → 200 `{completed:true}`；超时 → 200 `{completed:false, unfinished:[{identityId, roundIds}]}`（spec MUST 返回未完成清单）；已在排空 → 409。
  - `GET /healthz` → podHealth。
  - 错误响应统一 `{error:{code, message}}`；404 用本地码 `identity_not_found`（contracts 无对应非 draft 码，注明）。

- [ ] **Step 1: 写失败测试（契约测试，fork 真实 server）**

`api-contract.test.ts`（unit 配置，用 fastify `inject` + 预置 stub instance）：a) start 已 ready 身份 → 409；b) rounds 打到 unknown 身份 → 404 `identity_not_found`；c) stop 带在途回合 → 409 且 body 含 activeRounds；d) cancel unknown → 404；e) drain 二连 → 第二次 409；f) 无认证 + token 配置 → 401 且不执行 start/stop/drain（inject 后 registry 状态未变）；g) rounds 转发：stub agy-shell（本地 http server 返回固定 OpenAI 响应）→ 200 且 body 透传，请求头 correlation/attempt 到达 stub。

- [ ] **Step 2: 实现 server.ts 路由 → 通过**

Run: `npm test --prefix services/seat-agent`
Expected: 先 FAIL 后 PASS。

- [ ] **Step 3: 写接口文档 docs/internal-api.md**

内容：上述 8 条端点的请求/响应示例、环境契约表（Task 7 的 6 个 env）、错误码对照（本地码 vs contracts 可用集 vs draft 码留待调度）、SSE 直通与断开语义、认证要求。头部标「冻结：add-seat-pool-scheduling 依赖此文档」。

- [ ] **Step 4: Commit**

```bash
git add services/seat-agent
git commit -m "feat: seat-agent 内部接口与契约测试"
```

---

### Task 11: 优雅排空与超时未完成清单（tasks.md 4.1）

**Files:**
- Create: `services/seat-agent/src/drain.ts`
- Modify: `services/seat-agent/src/server.ts`（/v1/drain 接实现）
- Test: `services/seat-agent/test/process/drain.test.ts`

**Interfaces:**
- Produces: `drain(registry, opts: { timeoutMs: number }): Promise<DrainResult>`，`DrainResult = { completed: boolean; unfinished: Array<{ identityId: string; roundIds: string[] }> }`；排空期间实例 state `draining`，`/v1/identities/:id/rounds` 一律 503（本地码 `identity_unavailable_local`）。**不强杀**：超时后返回 unfinished，进程保持运行。

- [ ] **Step 1: 写失败测试（进程级）**

`drain.test.ts`：a) **排空等在途**：慢流回合进行中 drain(timeoutMs=8000) → 实例 draining，此刻新 rounds 请求 503；回合自然结束后 drain resolve `completed:true`，实例 stopped，agy-shell 与 fake-agy 子进程均退出；b) **超时不完成**：round timeout 关闭 + drain(timeoutMs=300) → resolve `completed:false`，`unfinished[0].roundIds` 长度 1，**子进程仍存活**（PID 探活断言，Review Focus 第 3 条），随后可再等 drain 完成或显式 force stop 清场；c) drain 中 cancel 某回合 → 该回合结束后计数减一。

- [ ] **Step 2: 实现 → 通过 → Commit**

Run: `npm test --prefix services/seat-agent`
Expected: 全过。
```bash
git add services/seat-agent
git commit -m "feat: seat-agent 优雅排空与超时未完成清单"
```

---

### Task 12: Linux 容器镜像与运行说明（tasks.md 4.2）

**Files:**
- Create: `services/agy-shell/Dockerfile`、`services/seat-agent/Dockerfile`、`services/seat-agent/docs/runbook.md`

**Interfaces:**
- 无代码接口；产线部署文档，真实容器行为属 E1 外部验收（明示不冒充）。

- [ ] **Step 1: 两个 Dockerfile**

同构多阶段：`node:22-bookworm-slim` 构建层 `npm ci --omit=dev` + `tsc -p tsconfig.json`；运行层仅拷 `dist/`、`node_modules`（prod）、`fixtures/`（agy-shell 需要 fake-agy 供离线冒烟，注释标明生产镜像可剔除）、非 root 用户 `node`（`USER node`）、`ENV NODE_ENV=production`。agy-shell 暴露声明 `EXPOSE 8787`（实际 seat-agent 用 port 0）。

- [ ] **Step 2: runbook.md**

内容：镜像构建命令与预期输出；compose 片段（agy 数据卷挂载到 `/data/identities`，seat-agent 以 `AGENT_IDENTITY_ROOT=/data/identities` 启动）；身份目录属主与 0700 校验命令（`stat -c '%U %a'`）；健康检查 curl；版本收据生成步骤（`writeReceipt` 调用示例）；**外部验收清单**（E1）：真实 agy 二进制安装校验、`--gemini-dir` 隔离效果复核、`AGY_CLI_DISABLE_AUTO_UPDATE` 生效性——标注「未执行，属 E1/E2 外部验收」。

- [ ] **Step 3: 构建冒烟（可选，仅本地 Docker 可用时）**

Run: `docker build services/seat-agent -t seat-agent:check`（Docker 不可用则跳过并记录）。

- [ ] **Step 4: Commit**

```bash
git add services/agy-shell/Dockerfile services/seat-agent/Dockerfile services/seat-agent/docs/runbook.md
git commit -m "docs: 两服务 Linux 容器镜像与运行说明"
```

---

### Task 13（主 agent 执行）: 全量验证、场景追踪与收尾（tasks.md 4.3）

**Files:**
- Modify: `openspec/changes/add-agy-runtime/tasks.md`（勾选 1.1–4.3）
- Create: `openspec/changes/add-agy-runtime/verification-report.md`

- [ ] **Step 1: 全量验证**

```bash
npm test --prefix services/agy-shell
npm run typecheck --prefix services/agy-shell
npm test --prefix services/seat-agent
npm run typecheck --prefix services/seat-agent
npx openspec validate add-agy-runtime --strict
```
Expected: 全过；任一失败回到对应任务修复。

- [ ] **Step 2: 勾选 tasks.md 并写 verification-report.md**

报告必含：spec 场景追踪表（spec.md 每条 Scenario → 测试文件与用例名）；外部验收项清单（真实 agy 实弹、E1 容器基线、`--gemini-dir` 隔离复核、quotatype 实测值）标明未执行；指标待注册清单（六个 `jupiter_agy_*` 名）；与 design 的偏差记录（若有）。

- [ ] **Step 3: Commit**

```bash
git add openspec/changes/add-agy-runtime
git commit -m "docs: agy-runtime 验证报告与任务勾选"
```

---

## 待用户确认的实现口径（非 spec 冲突，但属判断）

1. **指标注册口径**：contracts 注册表只含 Wave 1 条目，本 change 特有指标（进程启动失败、健康失败、取消、MCP 超时、用量缺失、RSS）以本地 `jupiter_agy_*` 命名发出并标注「待注册」，已注册的 `jupiter_request_duration_ms`、`jupiter_identity_state_count` 直接使用。若你要求严格只用已注册名，则待注册五项降级为结构化日志事件。
2. **breaker 迁移**：proposal 把冷却/熔断策略划给调度 change，但 POC 的 429/TOS 离线断言依赖 breaker.ts，且任务 1.1 要求「原离线断言全部通过」。口径：breaker 作为「每身份上游保护」随 POC 迁入并保持断言，不承担跨身份调度策略。
3. **错误码现状**：contracts 通道二码全是 draft，agy-shell 对外错误码只能用 `internal_error` 等非 draft 码 + 本地类；`identity_unavailable` 等 draft 码留待调度 change 提升，seat-agent 本地码用 `*_local` 后缀区分。
4. **vitest 移植**：POC 用 node:test 跑 dist，新工程统一 vitest 直跑 TS；10 项断言语义不变。

## 明确不做（本计划范围外）

- tasks.md 4.4 控制台接线（web/console/）。
- 真实 agy 实弹调用与 E1 容器基线验证。
- seat-router、contracts、根 workspace 的任何改动；合并 master；推送。
