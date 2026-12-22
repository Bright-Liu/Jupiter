# Platform Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为坐席平台建立多 New API 接入方鉴权、模型授权、来源与速率限制、审计、健康检查和最小管理界面。

**Architecture:** Fastify 服务使用 PostgreSQL 保存接入方、key 元数据与审计，使用 Redis 跨副本执行 RPM 和并发租约。所有准入在模型调度前完成；本计划不实现真实坐席转发，准入后的推理请求明确返回 501。

**Tech Stack:** Node.js 22 LTS、TypeScript、Fastify、Zod、pg、ioredis、node-pg-migrate、Vitest、prom-client。

**Spec:** `openspec/changes/add-platform-foundation/specs/caller-access/spec.md`、`openspec/changes/add-platform-foundation/specs/platform-operations/spec.md`、`openspec/changes/add-platform-foundation/design.md`

## Global Constraints

- 工作目录：`services/seat-router/`。不修改 POC 01、POC 03 与 New API 源码。
- 不实现员工账号、员工令牌、员工额度、价格、账单、部门分摊或月结。
- 不读写 New API 的 `users`、`tokens`、`logs`、`channels` 表；平台固定使用 `seat_control` schema。
- APIKey 格式为 `sk-seat-<key_id 去掉连字符>.<43 个 URL-safe 字符>`。数据库只存 prefix 与 SHA-256 hash。
- 错误响应使用 `{ error: { message, type, code, request_id } }`；拒绝响应也带 `X-Request-Id` 与 `X-Oneapi-Request-Id`。
- Redis/PostgreSQL 无法确认准入状态时返回 503 `admission_store_unavailable`，不得本地降级放行。
- 不把完整 APIKey、Authorization、管理员 token、New API 员工令牌或提示词写入日志、指标、审计与错误堆栈。
- 每个任务完成后运行对应测试与 `npm run typecheck`。不自动执行 git commit；只有用户明确要求时才提交。
- 集成测试使用真实 PostgreSQL 与 Redis。Docker 守护进程未运行时，先启动 Docker Desktop 并等待 `docker info` 成功，再运行 `docker compose up -d`。

## Review Focus

- 停用 caller 或吊销 key 后，两个服务副本都必须立即拒绝，不能依赖长 TTL 缓存。由 Task 4、Task 7 的多副本测试覆盖。
- 客户端断开、取消与上游错误都必须释放并发租约，不能只在正常响应结束时释放。由 Task 7 的生命周期测试覆盖。
- 直连调用方伪造 `X-Forwarded-For` 不能绕过 CIDR 白名单。由 Task 5 的代理信任测试覆盖。
- Redis 或 PostgreSQL 故障必须 fail closed，恢复后不需要重启。由 Task 7、Task 8 的故障注入测试覆盖。
- 管理 API、审计、日志和页面都不能泄露完整 key 或哈希。由 Task 3、Task 4、Task 9 的泄露断言覆盖。

---

### Task 1: 工程骨架、配置、错误与关联 ID

**Files:**
- Create: `services/seat-router/package.json`、`tsconfig.json`、`vitest.config.ts`
- Create: `src/config.ts`、`src/errors.ts`、`src/correlation.ts`、`src/app.ts`、`src/server.ts`
- Test: `test/unit/config.test.ts`、`test/unit/errors.test.ts`、`test/unit/correlation.test.ts`

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv): AppConfig`
- Produces: `class AppError extends Error { statusCode: number; code: string; type: string; retryAfter?: number }`
- Produces: `correlationHook(request, reply): Promise<void>`，把 `request.correlationId` 设为合法 `X-Request-Id` 或 `req_<uuid>`。

- [ ] **Step 1: 建立工程并写配置失败测试**

创建 npm 工程与依赖。测试 `loadConfig({})` 抛出只含缺失变量名的错误；提供完整最小环境时返回 `port=3000`、`trustedProxyCidrs=[]`。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd services/seat-router && npm test -- config.test.ts`
Expected: FAIL，因为 `src/config.ts` 尚不存在。

- [ ] **Step 3: 实现配置、错误与关联 ID**

实现 Zod 校验。必需项为 `DATABASE_URL`、`REDIS_URL`，以及 `ADMIN_TOKENS`、`OPS_TOKENS` 至少一组。`TRUSTED_PROXY_CIDRS` 缺省为空。`PORT` 默认 3000。

`AppError` 覆盖 401、403、409、429、503。Fastify 错误处理器输出统一 error 对象并保留 `request_id`。`correlationHook` 接受 `^[A-Za-z0-9._:-]{8,128}$`，否则重新生成；两个响应头写同一个值。

- [ ] **Step 4: 写错误与关联 ID 行为测试**

断言每个错误码对应状态：`caller_api_key_required`=401、`caller_disabled`=403、`caller_rpm_limit_exceeded`=429、`admission_store_unavailable`=503。断言非法 `X-Request-Id` 被替换，合法值原样保留，响应头一致。

- [ ] **Step 5: 运行验证**

Run: `npm test && npm run typecheck`
Expected: 所有单元测试 PASS，TypeScript 无错误。

### Task 2: PostgreSQL 迁移与 Repository

**Files:**
- Create: `migrations/`、`src/db/client.ts`、`src/db/migrate.ts`
- Create: `src/callers/caller-repository.ts`、`src/callers/key-repository.ts`、`src/audit/audit-repository.ts`
- Test: `test/integration/migrations.test.ts`、`test/integration/repositories.test.ts`

**Interfaces:**
- Consumes: `AppConfig.databaseUrl`
- Produces: `createDb(config): Promise<Pool>`，连接后执行 `SET search_path TO seat_control`
- Produces: `CallerRecord`、`CallerModelPattern`、`ApiKeyRecord`、`AuditRecord`
- Produces: `CallerRepository.findById(callerId)`、`create(input)`、`update(callerId, patch)`、`list()`、`listModelPatterns(callerId)`、`replaceModelPatterns(callerId, patterns)`
- Produces: `ApiKeyRepository.findByHash(hash)`、`create(input)`、`listByCaller(callerId)`、`revoke(keyId, callerId)`、`touchLastUsed(keyId, now)`

- [ ] **Step 1: 启动依赖并写迁移测试**

Run: `docker compose up -d`
Expected: PostgreSQL 与 Redis 容器 healthcheck 为 healthy。

测试空库执行迁移后存在 `seat_control.callers`、`caller_models`、`api_keys`、`admin_audit`；再次执行迁移不报错且不重复应用。

- [ ] **Step 2: 实现迁移与连接**

迁移创建四张表及 design.md 列出的索引、外键、check 约束。`caller_id` 主键，`api_keys.key_hash` 唯一，`admin_audit` 禁止 UPDATE/DELETE。连接池固定 `search_path`。

- [ ] **Step 3: 写 repository 集成测试**

覆盖重复 `caller_id` 抛唯一约束冲突、模型 pattern 联合主键、key 吊销、审计只能 INSERT。另用一个事务尝试查询 `public.users`，预期在平台 search_path 与最小权限下不可见或不存在；测试不得依赖 New API 的真实表数据。

- [ ] **Step 4: 实现 repository 并让测试通过**

所有 SQL 使用参数化查询。`update` 只接受白名单字段，更新后返回完整 caller。`touchLastUsed` 仅当 `last_used_at IS NULL OR last_used_at < now() - interval '1 minute'` 时更新。

- [ ] **Step 5: 运行验证**

Run: `npm run test:integration && npm run typecheck`
Expected: 迁移与 repository 测试全部 PASS。

### Task 3: 接入方与 APIKey 领域服务

**Files:**
- Create: `src/callers/validation.ts`、`src/callers/service.ts`、`src/callers/api-keys.ts`
- Test: `test/unit/caller-validation.test.ts`、`test/integration/caller-service.test.ts`

**Interfaces:**
- Consumes: Task 2 repositories
- Produces: `validateCallerInput(input)`、`matchModelPattern(model, patterns): boolean`
- Produces: `createApiKeyMaterial(keyId?)` 返回 `{ keyId, secret, prefix, hash }`
- Produces: `CallerService.createCaller(actor, input)`、`updateCaller(actor, callerId, patch)`、`createKey(actor, callerId, expiresAt?)`、`revokeKey(actor, callerId, keyId)`
- Produces: 管理审计通过 `AuditRepository.append` 写入，动作名为 `caller.create`、`caller.update`、`key.create`、`key.revoke`

- [ ] **Step 1: 写校验与密钥单元测试**

覆盖非法 `caller_id`、RPM/并发为 0、无效 CIDR、非 `*` 结尾的非法通配 pattern。断言 key 明文只包含 URL-safe 字符，prefix 可展示，hash 为 64 位十六进制；同一明文哈希稳定，错误明文比较结果为 false。

- [ ] **Step 2: 实现校验、模型匹配与 key 生成**

`matchModelPattern` 对精确名直接比较；对 `foo-*` 使用前缀 `foo-`。空授权列表表示全部拒绝，不表示全部允许。

- [ ] **Step 3: 写服务集成测试**

覆盖创建 caller、重复 ID 的 `CallerConflictError`、修改限额、停用、模型授权更新、双 key 有效、吊销旧 key、过期 key 状态。断言审计的 `beforeData/afterData` 不含 `secret`、`hash`、`authorization` 字段。

- [ ] **Step 4: 实现服务与审计**

`createKey` 先生成 UUID 与明文，再只把 hash/prefix 写入数据库，返回一次性 `secret`。`revokeKey` 必须同时匹配 `keyId` 与 `callerId`，避免跨接入方吊销。物理删除方法不提供。

- [ ] **Step 5: 运行验证**

Run: `npm test && npm run test:integration`
Expected: 新增测试全部 PASS，原有测试不回归。

### Task 4: 管理员认证、管理 API 与审计查询

**Files:**
- Create: `src/auth/admin-auth.ts`、`src/admin/routes.ts`、`src/admin/schemas.ts`
- Test: `test/integration/admin-api.test.ts`

**Interfaces:**
- Consumes: `AppConfig.adminTokens`、`opsTokens`、`CallerService`、`AuditRepository`
- Produces: `adminAuth(requiredRole: 'admin' | 'ops')` Fastify preHandler
- Produces: `registerAdminRoutes(app, deps)`，前缀 `/admin/v1`

- [ ] **Step 1: 写认证授权测试**

断言 admin 可写，ops 写操作返回 403，caller APIKey 不能访问 `/admin/v1/callers`，无效管理员 token 返回 401。

- [ ] **Step 2: 实现管理员认证**

对 admin/ops token 列表做恒定时间比较。token 只从 `Authorization: Bearer` 读取，不写日志。admin token 同时拥有 ops 读权限。

- [ ] **Step 3: 写管理 API 契约测试**

覆盖 `GET/POST /callers`、`GET/PATCH /callers/:callerId`、`GET/POST /callers/:callerId/keys`、`POST .../keys/:keyId/revoke`、`GET /audit`。验证 409、422、403、key 列表无 secret/hash、DELETE caller 返回 409。

- [ ] **Step 4: 实现路由与审计查询**

审计查询支持 `caller_id`、`action`、`from`、`to`，`limit` 默认 50、最大 200。响应不包含任何密钥字段。

- [ ] **Step 5: 运行验证**

Run: `npm run test:integration && npm run typecheck`
Expected: 管理 API 契约全部 PASS。

### Task 5: APIKey 鉴权、模型授权与来源 IP

**Files:**
- Create: `src/auth/caller-auth.ts`、`src/admission/source-ip.ts`、`src/admission/model-access.ts`
- Create: `src/routes/models.ts`
- Test: `test/integration/caller-auth.test.ts`、`test/unit/source-ip.test.ts`、`test/integration/model-access.test.ts`

**Interfaces:**
- Consumes: `ApiKeyRepository.findByHash`、`CallerRepository.findById`、`listModelPatterns`
- Produces: `callerAuthHook(request, reply)`，成功后写入 `request.caller` 与 `request.apiKeyId`
- Produces: `resolveSourceIp(remoteAddress, forwardedFor, trustedProxyCidrs): string`
- Produces: `assertSourceAllowed(sourceIp, allowedCidrs): void`
- Produces: `assertModelAllowed(model, patterns): void`

- [ ] **Step 1: 写鉴权契约测试**

覆盖缺失 header=401 `caller_api_key_required`，未知/格式错误/吊销/过期=401 `caller_api_key_invalid`，停用 caller=403 `caller_disabled`。验证每种拒绝都不调用测试下游 handler。

- [ ] **Step 2: 实现 key 鉴权**

解析 Bearer，计算 SHA-256，查询 hash。不区分 key 不存在与 hash 不匹配。每次读取 caller 状态，不做长缓存。更新 `last_used_at` 使用 Task 2 的节流。

- [ ] **Step 3: 写来源 IP 测试并实现**

覆盖空白名单放行、IPv4/IPv6 CIDR、非可信代理忽略 XFF、可信代理从右向左取第一个非可信地址、非法 XFF 回退 remote address。拒绝返回 403 `source_ip_not_allowed`。

- [ ] **Step 4: 写模型授权与 `/v1/models` 测试**

覆盖精确匹配、`agy-gemini-*`、空列表全拒、未授权 403 `model_not_allowed`。`GET /v1/models` 只返回授权模型，不要求并发租约，但仍经过 RPM。

- [ ] **Step 5: 运行验证**

Run: `npm test && npm run test:integration`
Expected: 鉴权、IP 与模型授权测试全部 PASS。

### Task 6: Redis 滑动窗口 RPM

**Files:**
- Create: `src/admission/redis.ts`、`src/admission/rpm-limiter.ts`、`src/admission/scripts/rpm.lua`
- Test: `test/integration/rpm-limiter.test.ts`

**Interfaces:**
- Produces: `RpmLimiter.consume(callerId, limit, nowMs?, requestId?): Promise<{ allowed: true } | { allowed: false; retryAfter: number }>`
- Produces: Redis key `seat:rpm:{callerId}`，ZSET score 为毫秒时间

- [ ] **Step 1: 写超限与窗口释放测试**

同一 caller limit=2，前两次 allowed，第三次 rejected 且 `retryAfter>=1`；推进测试时间或清理窗口后恢复。两个独立 limiter 实例共享同一 Redis key。

- [ ] **Step 2: 实现 Lua 滑动窗口**

原子执行清理 60 秒前成员、ZCARD、超限返回最早成员剩余秒数、允许时 ZADD 与 PEXPIRE。Redis 超时 200ms，最多一次快速重试；错误向上抛出，由准入层转 503。

- [ ] **Step 3: 写故障与错误响应测试**

关闭或 mock Redis 抛错时，请求返回 503 `admission_store_unavailable` 和 `Retry-After: 5`，不调用下游。恢复后同一进程可继续处理请求。

- [ ] **Step 4: 运行验证**

Run: `npm run test:integration`
Expected: RPM 与故障注入测试 PASS。

### Task 7: 并发租约与完整准入链

**Files:**
- Create: `src/admission/concurrency-limiter.ts`、`src/admission/scripts/concurrency.lua`、`src/admission/pipeline.ts`
- Modify: `src/app.ts`、`src/server.ts`
- Test: `test/integration/concurrency-limiter.test.ts`、`test/integration/admission-pipeline.test.ts`

**Interfaces:**
- Produces: `ConcurrencyLimiter.acquire(callerId, limit, leaseId): Promise<{ allowed: true } | { allowed: false; retryAfter: number }>`
- Produces: `release(callerId, leaseId): Promise<void>`、`startHeartbeat(callerId, leaseId): () => void`
- Produces: `admissionHook(request, reply)`，串联 caller auth、source IP、model auth、RPM、concurrency

- [ ] **Step 1: 写并发准入测试**

limit=1 时第一个请求进入测试下游并保持未结束，第二个返回 429 `caller_concurrency_limit_exceeded`；第一个正常结束、抛错、请求 aborted 三种情况都释放，随后新请求通过。

- [ ] **Step 2: 实现租约与心跳**

Hash field 为 leaseId，value 为过期时间。准入时清理过期 field；TTL 15 分钟，每 60 秒续期，结束时幂等 HDEL。测试用短 TTL 验证崩溃后自动回收，不等待 15 分钟。

- [ ] **Step 3: 串联完整顺序**

顺序为 correlation、caller auth、source IP、model auth、RPM、concurrency。所有拒绝均在测试下游之前。`onResponse`、`onError`、`onRequestAbort` 都调用一次幂等 release。

- [ ] **Step 4: 实现准入后的占位 handler**

`POST /v1/chat/completions`、`/v1/responses`、`/v1/messages` 通过准入后返回 501 `model_dispatch_not_implemented`，不得伪造模型成功。该 501 仍释放并发租约。

- [ ] **Step 5: 写多副本与 PG 故障测试**

用两个 Fastify 实例共享 PG/Redis，验证 RPM、并发与吊销一致。PG 查询失败时返回 503，不使用缓存绕过；恢复后无需重启。

- [ ] **Step 6: 运行验证**

Run: `npm run test:integration && npm run typecheck`
Expected: 并发、取消、多副本和 fail closed 测试全部 PASS。

### Task 8: 健康检查、指标与日志脱敏

**Files:**
- Create: `src/health/routes.ts`、`src/observability/metrics.ts`、`src/observability/redact.ts`
- Test: `test/integration/health.test.ts`、`test/unit/redact.test.ts`

**Interfaces:**
- Produces: `/health/live`、`/health/ready`、`/metrics`
- Produces: `httpRequestsTotal{caller_id,route,status_code,error_code}`、`admissionConcurrency{caller_id}`、`admissionRpmRejectedTotal`

- [ ] **Step 1: 写健康检查测试**

PG/Redis 正常时 live=200、ready=200；分别注入 PG 与 Redis 故障时 live=200、ready=503；恢复后 ready=200。响应体不含连接串与堆栈。

- [ ] **Step 2: 实现健康检查与指标**

`SELECT 1` 与 `PING` 设置 1 秒超时。`/metrics` 不要求 caller key，但只注册在内网管理监听或由部署网络限制。

- [ ] **Step 3: 写脱敏测试并接入 pino**

构造含 `Authorization`、`sk-seat-...`、`x-admin-token`、`prompt` 的对象，断言序列化结果为 `[REDACTED]`。错误堆栈不打印请求头与 body。

- [ ] **Step 4: 运行验证**

Run: `npm test && npm run test:integration`
Expected: 健康、指标和脱敏测试 PASS。

### Task 9: 最小管理页面

**Files:**
- Create: `public/index.html`、`public/app.js`、`public/styles.css`
- Test: `test/unit/admin-ui.test.ts`、`test/e2e/admin-ui-smoke.mjs`

**Interfaces:**
- Consumes: `/admin/v1/*`
- 页面 token 只保存在 JS 变量；fetch 使用 `Authorization: Bearer <admin token>`。

- [ ] **Step 1: 写页面行为测试**

用 happy-dom 或等价轻量 DOM 测试：渲染 caller 列表、创建 caller 后显示一次 key、关闭结果区域后不可再次读取、ops 隐藏写按钮、localStorage 没有 token/key。

- [ ] **Step 2: 实现页面**

包含 caller 列表、创建/编辑、模型授权、RPM/并发、启停、key 创建与吊销、轮换步骤提示。复制使用 Clipboard API，失败时允许手动选择。

- [ ] **Step 3: 做浏览器冒烟**

启动服务与测试依赖，用无头 Chrome 打开 `/admin/`，确认页面加载、无 JS console error。完整写操作通过 API 测试覆盖；若浏览器自动化环境可用，再走一遍创建与轮换。

- [ ] **Step 4: 核对功能边界**

grep 页面与路由，不包含员工额度申请、审批、账单、部门月结或 New API 渠道管理。

- [ ] **Step 5: 运行验证**

Run: `npm test && npm run typecheck`
Expected: UI 单元测试与类型检查 PASS。

### Task 10: 文档、全量规格追踪与发布验证

**Files:**
- Create/Modify: `services/seat-router/README.md`、`.env.example`、`Dockerfile`、`.dockerignore`
- Create: `docs/spec-traceability.md`（位于本 change 目录）

- [ ] **Step 1: 写启动与运维文档**

写明 Docker 依赖、迁移、创建 admin token、首个 caller、key 轮换、健康检查、错误码、回滚和 E6 限制。每条命令给出预期输出与失败判断。

- [ ] **Step 2: 建立场景追踪表**

逐条列出两份 spec 的 Requirement 与 Scenario，对应测试文件或「E6 外部验收」。不得把未执行的联调标为通过。

- [ ] **Step 3: 运行全量检查**

Run: `npm test && npm run test:integration && npm run typecheck && npm audit --omit=dev`
Expected: 测试与类型检查通过；高危漏洞为 0，或在追踪表记录无法立即升级的原因与处置。

Run: `cd /Users/kaixin/00.github-private/Jupiter && openspec validate add-platform-foundation --strict`
Expected: `Change 'add-platform-foundation' is valid`。

- [ ] **Step 4: 构建并运行生产镜像**

Run: `docker build -t seat-router:test . && docker run --rm seat-router:test`
Expected: 镜像以非 root 用户运行，不包含 `.env` 与开发依赖；配置齐全并连接测试依赖时 ready=200。

- [ ] **Step 5: 多副本最终演练**

两个服务实例共享 PG/Redis，完成 RPM 竞争、并发释放、key 吊销、故障 fail closed 和关联 ID 检查，结果写入验证报告。

### Task 11: E6 真实 New API 外部验收

**Files:**
- Create: `openspec/changes/add-platform-foundation/e6-verification.md`

**Interfaces:**
- Consumes: 已部署的 seat-router、测试 New API、独立 caller、管理员配合

- [ ] **Step 1: 配置测试渠道**

在测试 New API 创建独立渠道，填入 caller APIKey 与上游地址。记录 New API 版本、渠道类型、模型清单与操作时间，不记录完整 key。

- [ ] **Step 2: 验证准入行为**

验证成功鉴权、未授权模型 403、RPM/并发 429、停用 caller 403、key 双活轮换。由于真实模型 handler 尚未实现，准入后的 501 `model_dispatch_not_implemented` 是预期结果，不得把它记为模型调用成功。

- [ ] **Step 3: 验证请求关联**

检查 New API 日志的 `upstream_request_id` 是否等于本项目 `correlation_id`。若现场版本不捕获，改验 `X-Request-Id` 透传，并记录版本差异。

- [ ] **Step 4: 接入第二个实例**

使用不同 caller 重复关键用例，确认 key、限额、审计、指标和停用互不影响。

- [ ] **Step 5: 标记外部状态**

没有现场环境时，在 `e6-verification.md` 写「阻塞：缺少测试 New API 或管理员配合」，保持 tasks 第 8 组未勾选。不得用 mock 或本地假 New API 冒充现场验收。
