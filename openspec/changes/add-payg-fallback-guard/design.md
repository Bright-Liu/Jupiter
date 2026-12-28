# Design: add-payg-fallback-guard

> ✅ **立项评审通过（2026-12-28，受用户委托代评）**：四工件经独立评审并完成 P1 修订（结论见本目录 review-notes.md）。实施放行：巡检自动化/子代理可创建 worktree 实施本 change，但必须遵守——任务内 BLOCKED-ON-USER/BLOCKED-ON-现场/烧额度与真实凭据项仍是硬门不得绕过（ge-refresh 第 0 组路线裁决、payg 第 6 组真实付费门、multinode 现场验收均未解除）；真实外部调用一律 mock；同文件串行合并纪律照 proposal 执行；绝不 git push。

## 1. 背景与设计约束

### 1.1 验收红线

Virgo《seat_entitlement_newapi_three_family_design》（以下简称「三族设计」）第 11.2 节验收 #26 原文：席位池耗尽、429、403 和超时均不会静默切换到 Agent Platform PAYG；任何付费兜底必须显式分组、显式开关并触发预算告警。第 8.3 节规定 New API 通道熔断时不做自动回退；第 12.2 节把「席位耗尽后静默产生 PAYG 账单」登记为中风险，缓解为分组隔离、禁用隐式故障转移、独立开关与预算告警。

本设计把红线拆成四条可测不变量：

1. 默认零付费流量：代码缺省、部署模板缺省、数据库无配置三种状态下，系统不向任何 Google 付费端点发请求。
2. 双重显式授权：全局开关显式打开，且 caller 被显式授予某个 fallback policy，二者缺一不可。
3. 单次与可追溯：一个入站请求至多触发一次付费调用，不跨 key/project 重试；每次调用有独立台账事件、指标与审计串联。
4. 预算硬闸与 kill switch：阈值告警、100% 调用前硬停、人工一键全停，计数跨副本准确。

### 1.2 现状代码事实（2026-12-28 读码）

- 推理入口：`services/seat-router/src/app.ts:91-98` 注册 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`，全部挂同一准入 preHandler（caller 鉴权 → 模型授权 → RPM → 并发租约）；只有 chat completions 在装配了 dispatch 时有真实处理器，其余为 501 占位。
- 失败终态映射：`services/seat-router/src/routes/chat-dispatch.ts:202-272` 调 `DispatchService.dispatchRound`；`SchedulingUnavailableError` → 503 `model_dispatch_unavailable`（带 Retry-After）；`outcome.status` 为 timeout → 504 `model_dispatch_timeout`；upstream_error → 502 `model_dispatch_upstream_error`（上游 400 透传为 400 `invalid_request`）；流式 sink 一旦 `onHeaders` 写出响应头，错误只能截断流，不能改状态码。
- 派发结果载荷：`services/seat-router/src/scheduling/dispatch-service.ts:78-94` 的 `DispatchOutcome` 携带 `status`、`httpStatus`、`errorClass`、`upstreamMessage`、`retryAfterSeconds`，足以判定触发类别。
- caller 模型：`callers` 表与 `caller_models` 授权表；字段白名单在 `callers/validation.ts:38-56`（CREATE/UPDATE 各一份）与 `callers/caller-repository.ts:47-54`（patch 列映射），新增字段必须三处同步。管理 DTO 在 `admin/routes.ts:26-42`，审计由 `CallerService` 在事务内写 `admin_audit`（`audit/audit-repository.ts`，只追加，触发器禁改删）。
- 契约纪律：错误码、指标名、台账 schema、OpenAPI 均有正本与一致性测试。`shared/contracts/test/error-codes.test.ts` 以文本解析 `services/seat-router/src/errors.ts` 的联合类型、STATUS_BY_CODE、RETRYABLE_CODES，要求与非 draft 目录精确集合相等；`shared/contracts/test/artifact-drift.test.ts` 校验 JSON 工件由 TS 正本生成；`admin-api-routes.test.ts` 双向比对 OpenAPI 与 `/admin/` 路由注册。
- 台账写入：`shared/ledger-client` 提供 `LedgerClient`（PG 队列+批量写+聚合重算）与 `buildStartRecord`/事件校验；其 `StartAttemptInput.channel` 当前联合为 `'channel1' | 'channel2'`（`shared/ledger-client/src/events.ts:26`）。seat-router 目前不依赖 ledger-client，台账事件现由 agy-shell 侧 sink 产生且尚未接真实落库（见 `services/agy-shell/src/ledger-sink.ts` 头注释；complete-ledger-pipeline 负责收口）。
- 脱敏：seat-router `observability/redact.ts` 只有 `sk-seat-` 与连接串凭据模式；assistant-adapter `redact.ts:30-39` 已有 `AIza[0-9A-Za-z_-]{30,}`、`ya29.`、`sk-`、`x-goog-user-project`、PEM 私钥块等成熟模式，可移植并补 `?key=` 查询参数形态。
- 出口：assistant-adapter 已用 `NODE_USE_ENV_PROXY=1` + Secret 中的 `HTTPS_PROXY` 走海外 Squid（`deploy/k8s/assistant-adapter.yaml:36-40,72`）；seat-router 清单当前没有代理变量。`deploy/k8s/network-policies.yaml:276-297` 说明 egress NetworkPolicy 必须成套实施，harden-egress-network 是并行 change。
- 部署：seat-router 两副本，迁移为独立 Job 跑 `migrations/<时间戳>_<名称>.js`（node-pg-migrate，schema 固定 `seat_control`，仅 up）；Secret 与 ConfigMap 占位，真值不入库。
- 告警：控制台 fixtures 有 12 条规则原型（`web/console/src/pages/alerts/data.ts:19-32`），含「PAYG 开关」「quotatype 出现按量」；complete-capacity-runtime 提案指明 14 条规则统一归 add-observability-stack（该 change 已立项完整四工件，规则文件随其 apply 产出）。

### 1.3 术语

- 族一 A：三族设计中的官方 API 基线，即 Gemini Developer API 与 Vertex AI 平台上的 generateContent，按 token 付费，有 `usageMetadata`。本 change 的「官方 API 兜底」仅指族一 A。
- PAYG：Pay As You Go，按量付费。
- fallback policy：本 change 新增的显式授权与预算分组，一个 policy 是一组 allowed_models、触发类别、预算上限与 provider 选择。
- kill switch：独立于普通开关的紧急全停标志，要求近实时对所有副本生效。

## 2. 落点论证：为什么在 seat-router，而不是 assistant-adapter 或 New API

| 候选落点 | 优点 | 否决或收敛理由 |
| --- | --- | --- |
| seat-router 内新增 payg 模块（推荐，一期采用） | 准入（caller/模型/RPM/并发）、caller 配置、admin 审计、调度失败终态、指标注册表、PG/Redis 连接、chat sink 回程全部在此；失败判定点与响应头边界就在 `chat-dispatch.ts`；与 channel2 池（seat-agent/agy）同一数据面，串联 correlation/attempt 最直接 | 只覆盖经 seat-router 的 `/v1/chat/completions` 流量（当前即通道二）；需要新增模块与契约扩展 |
| assistant-adapter 侧 | 通道一 streamAssist 失败可就近兜底 | 该服务有独立准入与 PG admission store，没有 caller 管理面、admin_audit、契约指标注册表与统一预算组件；在那里复制一套策略/预算/审计会形成第二个策略源，违背「准入/限流/审计/调度在 seat-router」的现状分工。一期不在 adapter 内置 provider；通道一若要兜底，后续应让其流量经 seat-router 守卫，或单独立 change 复用契约 |
| New API 通道层自动故障转移 | 三族设计时期的原始拓扑设想，配置成本低 | 三族设计 8.3 与验收 #26 明确禁止隐式故障转移；New API 分组/模型映射配置错误正是 12.2 登记的静默账单风险源；预算闸、kill switch、family/fallback 台账标签无法在我们自己的契约与审计内闭环。New API 继续作为员工入口与渠道管理面，兜底在 seat-router 内部完成，对 New API 仍呈现为「璇坐席」这一个上游 |
| 独立 payg-gateway 新服务 | 故障隔离最强 | 多一个工作负载、Secret、出口与运维面；当前兜底逻辑强依赖调度终态与 sink，跨服务反而要重传请求体与流；与「不过度新建服务」的仓库惯例不符。若未来通道一/多入口都要复用，再把 payg 模块抽为共享包或独立服务 |

结论：一期在 `services/seat-router/src/payg/` 实现，编排器由 `routes/chat-dispatch.ts` 在原派发失败分支调用；assistant-adapter 与 New API 零代码改动。

## 3. Provider 选型：Gemini Developer API 与 Vertex AI

### 3.1 两个官方上游对照

| 维度 | Gemini Developer API（一期推荐） | Vertex AI Gemini API |
| --- | --- | --- |
| 主机与路径 | `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`；流式 `:streamGenerateContent?alt=sse` | `https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/google/models/{model}:generateContent`（流式同名加 `streamGenerateContent?alt=sse`） |
| 鉴权 | 独立 API key，请求头 `x-goog-api-key: <key>`（优先于 `?key=`，避免 key 进 URL 与日志） | OAuth2 access token；服务账号 JSON 经 `https://oauth2.googleapis.com/token` 换 token（node:crypto 签 RS256 JWT，可不引新依赖），或环境 ADC/Workload Identity |
| Secret | `GEMINI_API_KEY` 单键 | `VERTEX_SA_JSON`（整段 SA JSON）+ `VERTEX_PROJECT` + `VERTEX_LOCATION`（后两者是标识不是密钥，可放 ConfigMap） |
| 计费归属 | key 所属 GCP 项目，按 token | 指定 project，按 token；可接 GCP Billing Budget |
| 能力 | generateContent 原生工具、systemInstruction、usageMetadata 五字段 | 同左；企业合规、数据驻留与 IAM 更完整，可用 `roles/aiplatform.user` 最小授权 |
| 出口域名 | `generativelanguage.googleapis.com:443` | `{location}-aiplatform.googleapis.com:443`（如 `us-central1-aiplatform.googleapis.com`）+ `oauth2.googleapis.com:443` |
| 主要风险 | 区域可用性、key 泄漏面、免费层与付费层边界必须由用户在控制台确认；不得使用免费层假设做容量设计 | SA JSON 泄漏高价值；现有 GE streamAssist 服务账号对坐席池无效（E2 实测：服务账号在 GE 许可层被拒），但对 Vertex Gemini 平台 API 在授予 `aiplatform.user`（及需要 token 创建时的 `iam.serviceAccountTokenCreator`）后可用——这是两个不同平面，不承诺现有 SA 一定满足，必须由用户在目标项目实测 |

### 3.2 选型决定

- 定义 provider 端口 `OfficialApiProvider`：`generate(req, ctx)` 与 `stream(req, ctx)` 两个方法，返回规范化响应或异步分片；`GeminiDevProvider` 为一期必做并以 fake fetch + SSE 夹具完整测试。
- `VertexProvider` 为同端口可选实现：tasks 第 2 组给出实现与测试条目，是否在本 change 实施由用户门（用哪个 GCP 项目、哪种凭据、出口是否放行 aiplatform 域名）决定；若用户只选一种，另一种在 tasks 保留未勾选项并在 proposal 范围说明，不影响 spec 的 provider 中立行为要求。
- provider 客户端 MUST 禁用任何内置重试（不配置 retry、不做第二次 fetch），超时由 `AbortSignal` 控制（`PAYG_UPSTREAM_TIMEOUT_MS` 默认 60000，须小于上游/调用方超时预算）；MUST NOT 跟随重定向到非 googleapis 主机之外（默认 fetch 行为下校验响应与 URL 主机后缀，重定向策略设为 `error` 或白名单校验，实现时二选一并测试）。
- 模型名映射：policy 与 caller 授权里写内部模型 pattern；实际请求 Google 的模型名经显式映射表 `PAYG_MODEL_MAP`（ConfigMap JSON 或 policy 字段，实施时固定一处）转换，未映射模型拒绝兜底。MUST NOT 把客户端原始模型串直接拼进 URL 路径（防路径注入与越权模型），映射目标限 `[a-z0-9.\-]+`。

## 4. 策略、分组与配置数据模型

### 4.1 三重授权判定

一次兜底必须同时满足：

1. 全局运行时开关 `payg_settings.enabled = true`（启动环境变量 `PAYG_FALLBACK_ENABLED` 只作缺省值与部署期总闸，默认 `false`；DB 行缺失时也按 false）。
2. caller 行 `fallback_enabled = true`、`allowed_fallback_families` 包含 `official-api`、`fallback_policy_id` 非空且指向启用中的 policy。
3. 请求模型命中 policy.allowed_models 的模型 pattern（复用 `matchModelPattern` 语义，但 pattern 集合独立，空数组=拒绝）。
4. 失败类别 ∈ policy.trigger_classes。
5. kill switch 未置位。
6. 预算预留成功（第 6 节）。

任何一条不满足都走「原失败终态」返回（429/502/503/504），响应体不新增「尝试过付费但被拒」之外的误导；预算拒绝例外，用明确新码 `payg_budget_exceeded`。

### 4.2 callers 表扩展（迁移 1）

新迁移 `migrations/20261228xxxxxx_payg_caller_grant.js`（时间戳实施时取当日），`ALTER TABLE seat_control.callers` 增三列：

- `fallback_enabled boolean NOT NULL DEFAULT false`
- `allowed_fallback_families text[] NOT NULL DEFAULT '{}'`，应用层 Zod 限定元素 ∈ `FALLBACK_FAMILY_VALUES = ['official-api']`（契约正本导出，未来新增家族走 OpenSpec）
- `fallback_policy_id text NULL`（不建跨表外键强约束：policy 可停用/保留审计，删除策略采用「停用不物理删」，与 caller 只停用不物理删同口径；引用完整性由服务层校验）

同步修改：`CallerRecord`/`CallerPatch`/`CallerCreateInput`、`CALLER_PATCH_COLUMNS`、`CREATE_FIELDS`/`UPDATE_FIELDS`、`validateCallerInput`（family 枚举与去重、policy_id 形态校验、`fallback_enabled=true` 时 family 与 policy 必填的跨字段规则）、`callerDto`、`CallerService` 审计 before/after（复用现有白名单快照，新字段自动进入；确认不含任何密钥）。

### 4.3 payg_settings 与 payg_fallback_policies（迁移 2，可与迁移 1 同文件或拆分）

- `payg_settings`：`config_key text primary key check (config_key='global')` 单行；`enabled boolean not null default false`；`kill_switch boolean not null default false`；`active_policy_id text null`（一期仅登记、不参与授权判定：4.1 判定链只认 caller 的 `fallback_policy_id`，本字段不作为授权依据，避免与 spec「caller MUST 显式绑定启用中的 policy、MUST NOT 存在通配授权」产生歧义；二期再评估是否启用全局缺省策略）；`version bigint not null default 1`；`updated_by text`、`updated_at timestamptz`。
- `payg_fallback_policies`：`policy_id text primary key`（`pol_` 前缀 + 小写字母数字连字符）、`display_name text not null`、`enabled boolean not null default false`、`provider text not null check (provider in ('gemini-dev','vertex'))`、`allowed_models text[] not null default '{}'`、`trigger_classes text[] not null default '{pool_exhausted,upstream_429,upstream_timeout}'`（允许值 `pool_exhausted/upstream_429/upstream_403/upstream_timeout`；`upstream_403` 不进默认值，避免掩盖条款类熔断）、`day_token_limit bigint not null check (>=0)`（0 语义=拒绝，不用 0 表示无限；无限必须显式 NULL 且一期管理 API 拒绝 NULL，强制填预算）、`month_token_limit bigint`、`day_request_limit bigint`、`alert_threshold_pct int not null default 80 check (between 1 and 100)`、`model_map jsonb not null default '{}'`、`created_at/updated_at`。
- 两表均在 `seat_control` schema，仅 up 迁移，表注释写明用途与红线；不触碰 New API 的 public 表。

### 4.4 管理 API（admin 写 / ops 只读，全部走 adminAuth）

- `GET /admin/v1/payg/settings`、`PATCH /admin/v1/payg/settings`：PATCH body `{enabled?, killSwitch?, activePolicyId?, confirmEnable?}`；当 `enabled` 从 false 变 true 时 MUST 带 `confirmEnable: true`，否则 400 `invalid_payg_confirm`（带外管理码，登记进 OpenAPI 错误说明与一致性测试源文件清单）；响应返回设置与 version。
- `GET /admin/v1/payg/policies`、`POST /admin/v1/payg/policies`、`GET /admin/v1/payg/policies/:policyId`、`PATCH /admin/v1/payg/policies/:policyId`：policy CRUD（不提供 DELETE，用 `enabled=false` 停用）。
- `GET /admin/v1/payg/budget?policy_id=&period=day|month`：读 Redis 计数与 PG 策略上限，返回已用 token/请求、预留、上限、用量比、窗口重置时刻；ops 可读。
- `POST /admin/v1/payg/kill-switch`：body `{active: boolean, reason: string}`，admin only，写 PG + 立即 `SET payg:kill`（或 DEL）+ PUBLISH 失效频道；reason 必填并进审计。也可合并为 settings PATCH 的语义化快捷端点，二选一在实施时固定并同步 OpenAPI；倾向保留独立端点，便于控制台红色按钮与审计 action 区分。
- 审计 action 词表：`payg_settings_updated`、`payg_kill_switch_set`、`payg_policy_created`、`payg_policy_updated`、`payg_budget_reset`（若提供人工重置端点；一期可不做重置，窗口自动滚动）。before/after 只含非敏感配置；Secret 值永远不经过管理 API（只经 k8s Secret/部署通道），因此审计天然无密钥。
- OpenAPI：全部新路径、请求/响应 schema、`x-allowed-roles: [admin]`/`[admin,ops]`、`x-error-codes` 写入 `shared/contracts/openapi/admin-api.yaml`；`admin-api-routes.test.ts` 的 `ADMIN_SOURCE_FILES` 增加新路由文件（若独立成 `admin/payg-routes.ts`），保证双向比对覆盖。

### 4.5 控制台边界

两段式确认 UI（首次点击进入 armed 态、二次确认才 PATCH，复用 `web/console` 的 `REVOKE_CONFIRM_RESET_MS` 模式）归 complete-console-operations 或后续 change。本 change 只保证 API 侧 `confirmEnable` 强校验与 OpenAPI 契约；不修改 `web/`。

## 5. 兜底状态机

### 5.1 触发分类

编排器输入为 chat handler 已有的失败上下文，分类规则：

| 现场 | trigger_class | 说明 |
| --- | --- | --- |
| catch 到 `SchedulingUnavailableError` | `pool_exhausted` | 无候选/全占用/熔断，503 现场 |
| outcome.upstream_error 且 httpStatus=429 | `upstream_429` | 身份级限流/配额，FaultHandler 已做 429 处置 |
| outcome.upstream_error 且 httpStatus=403 | `upstream_403` | 条款/认证/模型/人机分类已由 FaultHandler 处置；默认不允许兜底，policy 显式勾选才进入，且不阻断既有熔断处置 |
| outcome.status=timeout 或 504 | `upstream_timeout` | 本地回合超时或上游超时；只在 sink 未开始时可兜底 |
| sink.headersSent=true 的任何失败 | 不触发 | 流已开始，HTTP 状态码已发出，只能截断 |
| 客户端取消（cancelled/abort） | 不触发 | 调用方已离开，禁止再烧钱 |
| 400 输入错误 | 不触发 | 换付费上游同样会被拒，且可能放大成本 |

### 5.2 时序

```
入站请求
  → 既有准入链（不变；RPM/并发租约仍作用于整个请求，含兜底耗时）
  → DispatchService 原坐席尝试
      ├─ completed/cancelled：原样回程，结束
      └─ 失败终态且 headersSent=false
           → FallbackOrchestrator.run()
               1. 读配置快照（enabled/kill/版本，带短 TTL 缓存 + Redis pub/sub 失效）
               2. caller 授权与 policy/model/trigger 判定
               3. kill 即时 GET payg:kill（每请求一次强读）
               4. BudgetStore.reserve()（Lua 原子；失败→payg_budget_exceeded/503）
               5. OfficialApiProvider 单次调用（AbortSignal 超时，无重试）
                    ├─ 成功：翻译为 OpenAI JSON/SSE 经 ReplyContentSink 回程
                    │        → usageMetadata 结算 BudgetStore.settle(actual)
                    │        → 写 channel3/family=official-api/fallback=true 台账事件
                    │        → payg_fallback_total{result=success}
                    └─ 失败：settle 释放预留（按已观测 usage，通常为 0）
                             → 写 failed 台账事件（error_class 脱敏分类）
                             → payg_fallback_total{result=<bounded>}
                             → 映射 400/502/504/503 错误回程（不泄漏上游 body/key）
```

### 5.3 幂等与单次保证

- 编排器在一个 chat handler 调用内只被 await 一次；用局部布尔与尝试记录防止重入，handler 的多个 catch/分支不允许各自触发。
- 不做跨 key/project failover：Secret 一期只配置一个 provider 凭据；即使配置多个，provider 也只取一个，失败即终态。
- 预算结算用 `payg:settled:{attempt_id}` SET NX 去重，防止异常路径重复 INCR；attempt_id 取原 `att_<uuid>` 派生的 `att_<uuid>-payg`（满足 contracts attempt id 模式，实施时确认正则允许后缀；若不允许则新生成 `att_<uuid>` 并在台账 correlation 字段保留原 attempt_id 关联）。
- 客户端对整个 HTTP 请求的重试是新请求（可经 `X-Request-Id` 采纳同一 correlation_id），平台不做请求体幂等去重；预算按实际调用计数，与现有 RPM 语义一致。

### 5.4 响应翻译要点

- 请求：OpenAI `messages` 转 Gemini `contents`（`role: assistant→model`，tool/tool_calls 转 `functionCall`/`functionResponse`），`system` 消息合并为 `systemInstruction`，`tools` 转 `functionDeclarations`，`temperature/max_tokens/stop/top_p` 映射 `generationConfig`；无法无损转换的参数按白名单丢弃并在调试日志记录（不记正文），MUST NOT 透传未知字段到付费上游产生意外计费特性。
- 非流式响应：Gemini `candidates[0].content.parts` 转 OpenAI `choices[0].message`，`finishReason` 映射 `finish_reason`，`usageMetadata` 转 OpenAI `usage`（prompt/completion/total_tokens，thoughts/cached 放扩展字段或仅入台账，实施时固定并测试 New API 可解析）。
- 流式：Gemini SSE 分片（`data: {…}`，末尾 `[DONE]` 语义按 Google 实际格式）转 OpenAI `chat.completion.chunk`；首片设置 200 与 `text/event-stream` 后复用 `ReplyContentSink`；最后一片带 `usage`（请求可带 `generationConfig`/`streamOptions` 要求 usage，以官方实际支持为准并以夹具验证），再发 `data: [DONE]`。
- 夹具：录制/手写最小合法 JSON 与 SSE 文本放 `services/seat-router/test/fixtures/payg/`（不含真实 key 与真实响应中的敏感项目信息），覆盖纯文本、工具调用、思考 token、缓存 token、空 candidates、安全拦截 finishReason、429/403/400/5xx 错误体。

## 6. 预算计数、跨副本与 kill switch

### 6.1 Redis 键设计（复用现有 Redis 实例，新前缀 `payg:`，不新建连接之外的中间件）

- 日计数：`payg:budget:{policyId}:day:{YYYY-MM-DD}` hash，字段 `used_tokens`、`reserved_tokens`、`requests`；TTL 48 小时（跨窗口后自动清理）。
- 月计数：`payg:budget:{policyId}:month:{YYYY-MM}` 同结构；TTL 37 天。
- 预留去重：`payg:reserve:{attemptId}` string，值为预留 token 数与时间戳，TTL 10 分钟。
- kill：`payg:kill` string（`1` + reason/ts JSON），无 TTL（人工 DEL 才恢复）；配置失效频道 `payg:config_changed`。
- 阈值告警去重：`payg:alert:{policyId}:{period}:{window}:{level}` SET NX + TTL 到窗口结束，保证每窗口每级别只产生一次告警事件。

### 6.2 原子预留-结算（Lua，跨副本准确）

预留脚本 KEYS=[dayKey, monthKey, reserveKey, alertDedupKey...]，ARGV=[estTokens, reqTokens, dayLimit, monthLimit, reqLimit, ...]：

1. 若 reserveKey 已存在，返回幂等成功（重入）。
2. 读两个窗口 hash 的 `used_tokens + reserved_tokens` 与 `requests`；任一加上本次预估值超过对应上限，返回 `{denied:1, reason:'day_tokens'|'month_tokens'|'requests'}`，不写任何计数。
3. 通过则 HINCRBY 两个窗口的 `reserved_tokens` 与 `requests`，写 reserveKey（带 TTL）。
4. 阈值检查：预留后用量比首次 ≥ alert_threshold_pct 时返回 `alert:'near_limit'` 并写去重键；达到 100% 的拒绝本身由指标 `result=budget_denied` 与告警事件表达。

结算（成功）：`actual = totalTokenCount`（缺失时用保守估值并标记 estimated），对两窗口 `HINCRBY used_tokens actual`、`HINCRBY reserved_tokens -est`；失败/超时：`HINCRBY reserved_tokens -est`（若已拿到部分 usage 则同时增 used）。结算脚本同样按 reserveKey 做幂等。

误差说明：预留估计取「输入字符数/4 + policy 配置的单请求输出预留 `max_output_tokens`（默认 8192，可被 day/month 上限约束）」的保守上界；硬停保证「已结算 + 在途预留」不突破上限，允许实际已用在极端并发下因预留估算偏差略低于上限精度，不允许无预留的裸调用。所有上限是平台自我保护闸，不是 Google 账单数字；真实费用以 GCP Billing 为准（runbook 对账）。

### 6.3 窗口与重置

- 日窗口按 UTC 日期滚动（键名显式 UTC，避免副本时区差异）；这是平台计数窗口，不声称等于 Google 太平洋时间账单日。月窗口按 UTC 年月。
- 窗口重置无需定时任务：新键自然从 0 开始，旧键 TTL 过期。管理 API 返回当前窗口键名与估算重置时刻（UTC 次日/次月 00:00）。

### 6.4 配置传播与 kill switch 时效

- 普通设置（enabled、policy 变更）：进程内快照 TTL ≤ 2 秒；写操作后向 `payg:config_changed` PUBLISH，各副本订阅后立即失效快照（Redis 连接复用现有 admission Redis 或为 payg 单开连接，实施时按「一 store 一连接」惯例决定并纳入关停序列）。
- kill switch：编排器每次尝试前直接 `GET payg:kill`（不依赖快照），管理员 POST 端点同步写 PG 与 Redis，因此目标生效延迟为一次 Redis RTT + 正在执行请求的检查点；MUST NOT 中断已发出的付费 HTTP 调用（无法撤回），但后续调用全部拒绝。
- Redis 不可用：预算与 kill 强读失败一律 fail closed，拒绝兜底，错误码复用 `admission_store_unavailable`（503，Retry-After）或新码 `payg_budget_exceeded` 中更贴切者——基础设施不可用对应前者，预算判定超限对应后者；日志记录脱敏后的错误分类。

### 6.5 二期：GCP Billing Budget Pub/Sub（只设计不实施）

- GCP Billing 预算规则触发 Pub/Sub 主题（用户在 GCP 控制台创建预算、阈值 50/80/100% 与主题，属用户操作）。
- 方案 A（推荐）：Push 订阅到 seat-router `POST /admin/v1/payg/billing-pubsub`（或独立 `/internal/v1/payg/billing-webhook`），校验 Pub/Sub OIDC token（Google 签名 JWT，audience 为本端点 URL，issuer `accounts.google.com`/`https://accounts.google.com`，service account 白名单），解析 `budgetAmount/costAmount` 与阈值，幂等处理 messageId：达到 100% 自动 SET kill 并写审计（actor=`gcp-billing-budget`），其余只产告警事件。
- 方案 B：Pull 订阅由 seat-router 后台循环拉取，需 SA 具备 pubsub.subscriber；不暴露入站端点但增加常驻循环。
- 鉴权、重放、伪造防护（无有效 OIDC 一律 401）与「Billing 数据延迟数小时，不替代实时 Redis 硬闸」的定位写入 runbook；实施另开 change 或在本 change 批准后作为第 4 组可选任务，默认不勾。

## 7. 契约扩展清单（apply 第 1 组，先于服务代码）

### 7.1 错误码

- 新增 `payg_budget_exceeded`：httpStatus 503，retry `none`（窗口内重试无意义；客户端可在窗口重置或管理员调整后重试），channel 沿用 `platform`（平台闸门语义，避免扩展错误码 channel 枚举；若评审坚持新增 `payg` channel，则同步改 `error-codes.ts` 的 `ERROR_CHANNEL_VALUES`、Zod 枚举、`schemas/error-code-entry.schema.json` 与黄金向量，二选一在 apply 时固定，默认 platform）。
- 同步 `services/seat-router/src/errors.ts`：AppErrorCode 联合加该码、STATUS_BY_CODE 加 503；不加入 RETRYABLE_CODES（retry 语义测试要求目录 `retry_after` 集合与该集合精确一致）。
- 既有的 `model_dispatch_unavailable`（503，retry_after）、`model_dispatch_upstream_error`（502）、`model_dispatch_timeout`（504）已随 master f5d7022 登记进契约目录，`error-codes.test.ts` 一致性测试 7/7 全绿；apply 时不改动三个码的运行时语义，本 change 只新增 `payg_budget_exceeded`。
- provider 侧 401/403/429/5xx 不新增对外码：复用 502 `model_dispatch_upstream_error`（429 可在响应带 Retry-After 但码不变，实施时确认 RETRYABLE 集合测试口径），细节放 `error_class` 日志与 `jupiter_payg_fallback_total{result=...}` 标签。

### 7.2 指标（登记进 `shared/contracts/src/metrics.ts` 并重新生成 data/metrics.json）

| 指标名 | 类型 | 标签 | 用途 |
| --- | --- | --- | --- |
| `jupiter_payg_fallback_total` | counter | `caller_id,model,policy_id,result` | 兜底尝试计数；result 有界集：success、budget_denied、kill_switch、unauthorized、provider_auth_error、provider_rate_limited、provider_error、provider_timeout、invalid_request |
| `jupiter_payg_fallback_duration_ms` | histogram | `caller_id,model,result` | 付费上游耗时 |
| `jupiter_payg_budget_usage_ratio` | gauge | `policy_id,period`（period=day/month） | 用量/上限比，告警主指标 |
| `jupiter_payg_budget_tokens_used` | gauge | `policy_id,period,kind`（kind=used/reserved） | 已用与预留 token |
| `jupiter_payg_spend_micro_usd` | gauge | `policy_id,period` | 仅当配置静态单价表时产出，标签/help 注明「平台估算，非 GCP 账单」 |
| `jupiter_payg_enabled` | gauge | 无 | 全局开关 0/1 |
| `jupiter_payg_kill_switch` | gauge | 无 | kill 状态 0/1 |
| `jupiter_payg_alerts_total` | counter | `type`（near_limit/hard_stop/config_enabled） | 告警事件计数，供 Alertmanager 规则与控制台 |

标签值纪律：只用 caller_id、policy_id、授权 model pattern（非客户端原始模型串）、有界枚举；绝不放 key、项目数字 ID 之外的资源名、提示词。

### 7.3 台账 schema

- 在 `shared/contracts/src/ledger-event.ts` 增加官方 API 事件变体。方案：discriminatedUnion 增加 `channel3LedgerEventSchema`，`channel: z.literal('channel3')`；新增 `family: z.literal('official-api')` 与 `fallback: z.literal(true)` 常量字段（strict 下常量即归属保证）；用量组为官方 token 组：`prompt_tokens/candidates_tokens/thoughts_tokens/cached_tokens/total_tokens` 非负整数加 `quotatype`（固定写入 `official-api-payg`，并在 quotatype 文档注释登记该新枚举值；不强行把 quotatype 改成封闭枚举，避免破坏 channel2 现有字符串）。
- seat 字段组对官方流量不适用：channel3 用 `origin` 组替代：`provider`（gemini-dev/vertex）、`project_ref`（GCP project ID 标识；数字项目号按 assistant-adapter 脱敏纪律不入日志，台账 project_id 是否允许存由评审定，默认存非数字 project ID）、`credential_ref`（Secret 键引用名，如 `secret:seat-router-secret/GEMINI_API_KEY`，绝不含值）。
- 关联/结果/时间五字段组复用；`attempt_no` 对兜底事件固定为 1（它是独立的一次付费尝试），`switched_identity=false`，`identity_id` 类字段不存在；若台账 attempts 表有 NOT NULL 身份列，由 complete-ledger-pipeline 的迁移配合放宽或写稳定占位 `payg-official-api`，该跨 change 点在 tasks 第 5 组标注并串行合并。
- 黄金向量新增：channel3 合法事件、缺 usageMetadata 的缺失语义事件（若允许 null 字段则给 null 向量；若严格五整数则该类调用以 failed 事件 + usage 缺失标记表达，二选一在实施时与 complete-ledger-pipeline 固定并补向量）、禁存字段（`prompt_text/new_api_token/employee_email/employee_amount`）拒收、`fallback=false` 或 family 未知值拒收。重新生成 `schemas/channel3-ledger-event.schema.json` 与 manifest。

### 7.4 管理 OpenAPI 与生成工件

- `admin-api.yaml` 加第 4.4 节全部路径与 schema、`x-allowed-roles`、`x-error-codes`；`npm run gen:artifacts` 重新生成 `data/error-codes.json`、`data/metrics.json` 与 JSON Schema；fixtures manifest 登记新向量。
- 契约包测试与 `shared/admission` 同步测试必须全绿；若错误码运行时正本在 `@jupiter/admission`（AppError/STATUS 映射），新增码的运行时抛出直接用 seat-router 现有 AppError 注入 `code`+`statusCode` 方式（与 `invalid_request` 带外码同法），但目录登记仍以 contracts 为准；是否需要在 `shared/admission/src/errors.ts` 同步枚举，实施时按其 STATUS_BY_CODE 正本结构决定（当前 seat-router errors.ts 保留字面量副本供文本测试）。

## 8. 安全设计

### 8.1 Secret 红线

- 真值只存在于 k8s Secret `seat-router-secret` 的 `GEMINI_API_KEY`/`VERTEX_SA_JSON` 键与用户的 GCP 控制台；仓库、OpenAPI 示例、fixtures、测试、日志、审计 before/after、台账、指标标签 MUST NOT 出现真值。
- 部署模板只放占位符 `<GEMINI_API_KEY>`、`<VERTEX_SA_JSON>`；README 替换清单注明生成与轮换步骤。
- provider 优先用请求头传 key；任何错误包装（`new Error(\`provider failed: ${url}\`)`）MUST 先过脱敏，禁止把含 `?key=` 的 URL 或上游错误体（可能回显请求元数据）拼进 message；上游错误体只在 debug 级且经 redact 后记录截断分类。
- seat-router `redact.ts` 移植 assistant-adapter 模式：`AIza[0-9A-Za-z_-]{30,}`、`ya29\.[A-Za-z0-9._-]*`、`/[?&]key=[^&\s"']+/`、PEM 私钥块、`authorization: bearer ...`；先在 `test/unit/redact.test.ts` 加失败用例再实现（沿用 assistant-adapter 纪律）。敏感键名集合补 `gemini_api_key`、`vertex_sa_json`、`private_key`、`client_email`（client_email 属 SA 标识，按内部敏感处理）。

### 8.2 出口与网络

- 一期复用 Squid：seat-router Deployment 增加 `NODE_USE_ENV_PROXY: "1"`、`NO_PROXY: "localhost,127.0.0.1,::1,.svc,.cluster.local"`，`HTTPS_PROXY` 从 Secret 引用（与 assistant-adapter 同键同值，可在 seat-router-secret 增加该键或引用同一代理 Secret，实施时与现有部署风格一致）。Node 22.21+ 全局 fetch 读这些变量；seat-router 运行时基线须在 tasks 中核对 `package.json`/镜像 Node 版本。
- egress 域名清单提交给 harden-egress-network 合并：`generativelanguage.googleapis.com`、`*.googleapis.com` 中仅 `oauth2.googleapis.com` 与 `*-aiplatform.googleapis.com`（建议精确主机而非通配）、DNS；在 NetworkPolicy 成套实施前，由 Squid 白名单限制只能访问这些主机（用户/运维操作 Squid，不由本 change 改代理配置）。
- 集群内 PG/Redis/seat-agent 地址必须在 NO_PROXY，避免内部流量绕代理。

### 8.3 审计与可追责

- 配置面：全部 PAYG 写操作进 `admin_audit`，可按 action/caller/correlation 查询；审计行只追加。
- 调用面：每次付费调用一条台账事件 + counter；台账与日志可用 correlation_id 串联「原池失败事件（若有）→ payg 兜底事件」；管理 API 的 `/admin/v1/audit` 与台账 attempts 查询（complete-ledger-pipeline 后）构成对账入口。
- 控制台告警规则需求（交 add-observability-stack）：`PAYGSwitchEnabled`（`jupiter_payg_enabled == 1` 持续 10 分钟，level high，动作「核对书面批准与预算」；显式批准后的开启属预期，告警保留为提醒与审计信号）、`PAYGBudgetNearLimit`（ratio ≥ 0.8，warn）、`PAYGBudgetHardStopped`（5 分钟内 `budget_denied` increase > 0，crit，动作「检查消耗/调额/kill switch」）、`PAYGKillSwitchSet`（kill_switch==1，crit）。规则文件随监控 change 合并，本 change 在 tasks 交付 PromQL 与阈值文本，不创建 deploy/monitoring 目录（仓库当前无该目录）。

## 9. 部署、分期与用户门

### 9.1 实施分期（apply 批准后）

1. 契约与配置开关：第 1 组任务全绿（contracts 正本/工件/向量/OpenAPI、迁移、caller 字段、settings/policy API、默认 false）。
2. provider 与翻译：fake 测试全绿；不接真实 key。
3. 状态机与预算：fastify inject 集成测试全绿；Redis Lua 用测试 Redis 或既有 integration 设施验证跨副本（双实例同 Redis）。
4. 可观测与审计：指标、告警需求、台账事件；契约/根级 verify-all。
5. 部署增量与 runbook：模板占位、README、egress 合并单；不操作集群。
6. 用户门真机：见 9.2。

合并纪律：本 change 独占新目录 `services/seat-router/src/payg/` 与新迁移文件；对 `chat-dispatch.ts`、`server.ts`、`config.ts`、`errors.ts`、redact、callers、contracts 的修改与 add-seat-dispatch、complete-ledger-pipeline、complete-console-operations 存在交叉，MUST 串行 rebase，契约生成物冲突以 TS 正本重新生成解决，不手改 JSON 工件。

### 9.2 BLOCKED-ON-USER 清单（不可由 agent 代做）

- GCP 项目决策：用哪个项目；开通 Gemini Developer API 或 Vertex AI API；确认计费账户与区域/数据治理。
- 凭据：用户本人创建 `GEMINI_API_KEY`（建议限制 API、项目与（如可用）引用方限制）或 Vertex SA（最小角色）并把真值写入集群 Secret；agent 不接触真值。
- 预算：用户在 GCP Billing 创建预算与告警渠道（二期 Pub/Sub 主题可选）；在 Jupiter 管理 API/配置中设定 day/month token 与请求上限（一期强制非 NULL）。
- 书面单次烧钱确认：真实 key 冒烟（约 1 次最小 `max_tokens` 请求）前，用户在会话或变更记录中书面确认「同意产生一次真实付费调用」；未确认前 tasks 6.x 不勾选，测试一律 fake。
- 出口：Squid 白名单与（并行 change 落地后的）NetworkPolicy 放行由用户/运维执行。
- 吊销演练：runbook 要求用户走一次 key 吊销并验证 `provider_auth_error` 与告警（可在真机验收窗口内做）。

### 9.3 回滚

- 运行时回滚：`POST /admin/v1/payg/kill-switch` 或 PATCH enabled=false，秒级停止新付费流量；无需重新部署。
- 部署回滚：seat-router Deployment 回退旧镜像即可（新表与新列保留无害，默认 false；迁移仅 up 不提供 down，回滚不删数据）。
- 凭据回滚：用户在 GCP 控制台吊销 key/SA；删除 Secret 键后 provider 装配失败，编排器按未授权/fail-closed 处理，不影响原有坐席池链路。

## 10. 测试策略

- 单元（`services/seat-router/test/unit/payg/`，全部 fake，无真实网络）：
  - 配置默认值：未设环境变量、无 DB 行时 enabled=false。
  - 授权判定表：全局/caller/family/policy/model/trigger 六维组合；未知 family、空 model 列表、403 默认排除。
  - 预算 Lua：用 ioredis-mock 或测试 Redis（与现有 integration 同设施）覆盖预留/结算/月日窗口/幂等/超限拒绝/Redis 抛错 fail closed；双副本并发用同一 Redis 两个 BudgetStore 实例打满上限。
  - 翻译：请求映射、响应与 SSE 夹具、usageMetadata 五字段、tool_calls、finishReason、错误体映射、无 usage 语义。
  - 脱敏：AIza/ya29/?key=/PEM/Authorization 全部 [REDACTED]，先红后绿。
  - 指标：未登记名 fail-fast；counter/gauge 标签有界。
- fastify inject 集成：装配最小 app + fake dispatch + fake provider + 内存/测试 PG/Redis，覆盖 spec 全部 Scenario：默认零 provider 请求、显式策略+预算内成功、80% 告警事件、100% 硬停 `payg_budget_exceeded`、kill switch 传播、流式 headersSent 后不切换、官方 429/403/key 无效不重试、超时映射、台账事件 schema 校验、admin API 审计与 ops 403、confirmEnable 缺失拒绝。
- 契约：`npm run gen:artifacts` 后 artifact-drift、golden-vectors（TS+ajv 双消费）、error-codes、metrics、admin-api-routes、ledger-event 测试全绿。
- 根级：`scripts/verify-all.sh`（在主检出跑，遵循全局 worktree 纪律；本立项阶段不执行 apply）。
- 真机：BLOCKED-ON-USER，按 tasks 第 6 组执行并产出验证报告（含 GCP 账单与台账对账截图/数字），未完成不得声称付费链路验收。

## 11. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 配置错误导致静默付费（验收 #26 头号风险） | 直接产生意外账单 | 默认 false + 三重授权 + confirmEnable + 无策略即拒绝 + 测试断言默认零请求 + 独立 kill switch + 预算硬闸；不做 New API 隐式 failover |
| 预算计数跨副本不准 | 硬停失效或误停 | Redis Lua 原子预留-结算，reserved 上界 + 幂等结算；日/月双窗口；Redis 故障 fail closed；真机用小额上限实测并发 |
| 预留估算过保守导致正常流量被拒 | 兜底可用性下降 | 估算系数与默认输出预留可配置；usage 结算回补；阈值告警先于硬停；runbook 说明调参方法 |
| Gemini key/SA JSON 泄漏 | 盗刷与安全事件 | 独立 Secret、请求头鉴权、脱敏模式补齐、审计无密钥、指标无密钥、runbook 轮换/吊销；SA 最小角色 |
| 出口代理或 NetworkPolicy 未放行 | 兜底超时（不影响原链路） | 域名清单提前交 harden-egress-network 与运维；超时映射 504 且不重试；原坐席池链路不依赖该出口 |
| 契约与并行 change 冲突（ledger channel3、错误码精确集合、OpenAPI） | rebase 失败/测试红 | 第 1 组先立契约；串行合并；冲突以 TS 正本重新生成工件；验证报告记录与 add-seat-dispatch 既有失配的处理 |
| 流式翻译缺陷导致 New API 解析失败 | 兜底成功但客户端收不到 | SSE 夹具 + fastify inject 逐片断言；首片后错误只能截断的语义与现有 sink 一致；真机用 curl 与 New API 渠道测试双验 |
| GCP Billing 预算延迟 | 账单告警晚于实际消耗 | 实时 Redis 硬闸为主，Billing Pub/Sub 为二期对账与兜底 kill；runbook 写明数据延迟 |
| 把现有 GE 服务账号误当 Vertex 凭据承诺 | 实施期鉴权失败 | design 明确两个平面区别；Vertex 凭据可行性由用户在目标项目实测，不承诺复用 |
| 范围蔓延到族三/员工账单/控制台 UI | 高敏感 change 失控 | Non-goals 明文排除；UI 与 Pub/Sub 仅契约/设计与任务占位；apply 范围以 tasks 勾选为准 |

## 12. 边界

本文件只在 `openspec/changes/add-payg-fallback-guard/` 内。批准前不修改任何代码、部署与其他 change 目录。批准后 apply 的实际修改面以 proposal Impact 与 tasks 为准；与 complete-ledger-pipeline（台账落库与 channel3 表结构配合）、add-observability-stack（告警规则文件）、harden-egress-network（egress 矩阵）、complete-console-operations（控制台两段式 UI）的接口在本设计中冻结为契约需求，文件修改归各 change 或经用户批准的串行顺序。
