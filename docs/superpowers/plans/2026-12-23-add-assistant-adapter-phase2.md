# add-assistant-adapter 阶段二实施计划（3.1–3.3 + 4.1 本地化部分）

> **For agentic workers**: 逐任务执行，每任务一次小步提交到分支 `add-assistant-adapter-3x`。任务内的验收命令必须全绿才算完成。工作目录固定为 worktree `/Users/kaixin/00.github-private/Jupiter/.worktrees/add-assistant-adapter-3x`，所有命令先 `cd` 到该目录。禁改主检出文件。

## Goal

- 3.1：把 seat-router 的准入机制（APIKey 鉴权、模型授权、可信代理 IP、RPM、并发租约、correlation、错误响应）抽为共享 workspace 包 `shared/admission`（`@jupiter/admission`），形态对齐 `shared/contracts`（TS src + tsc build + vitest）。抽取后 seat-router 全量测试回归通过。
- 3.2：assistant-adapter 装配共享准入链，顺序「关联 ID → 鉴权（含 IP）→ 模型授权 → RPM → 并发 → 上游」，未授权/超限/依赖故障都在调用 Google 前拒绝。
- 3.3：adapter 提供 `/v1/models`、`/health/live`、`/health/ready`、`/metrics` 与优雅关闭；Redis/PG 故障时 fail closed。
- 4.1（本地化部分）：fake upstream + 真实本地 Redis/PG 集成测试，覆盖 401/403/429/503、取消、多副本 RPM/并发共享。
- 承接阶段一验证报告 6 条加固项中可在本地落地的 5 条；第 6 条（query_count=0）登记为契约变更遗留。

## Architecture

抽取方向单一：seat-router 与 assistant-adapter 都依赖 `@jupiter/admission`；共享包不依赖任何 service。共享包内是「机制」，调用方存储是「策略」：PG 仓库（key-repository / caller-repository）留在 seat-router，共享包定义结构化接口，adapter 自带只读 PG 存储实现同一接口、查同一套 control-plane 表。

关键约束与解法（本计划的三条核心裁定）：

1. **contracts 文本测试钉死了两个文件路径**。`shared/contracts/test/error-codes.test.ts` 与 `test/correlation.test.ts` 以文本正则解析 `services/seat-router/src/errors.ts` 与 `src/correlation.ts`（联合类型行、STATUS_BY_CODE、RETRYABLE_CODES、关联 ID 常量）。因此：
   - seat-router 的这两个文件**保留原文与原有行为导出**，一个字节不改（contracts 测试零影响）；
   - `errors.ts` 的 `AppError` 改为**继承共享包 AppError 的空子类**（`export class AppError extends SharedAppError {}`），instanceof 双向兼容：admin 侧 4 个文件（admin/routes.ts、callers/service.ts、callers/validation.ts、auth/admin-auth.ts）继续抛本地类，共享 errorHandler 照常识别；
   - `correlation.ts` 保留常量字面量，`correlationHook`/`generateCorrelationId` 改为从共享包 re-export（不同名，可与字面量共存）；
   - 新增 `shared/admission/test/sync-with-seat-router.test.ts`：文本解析 seat-router 两文件（复用 contracts 测试同款正则），与共享包运行时导出逐项比对。漂移链路 = contracts 测试钉 seat-router 文本↔目录；新同步测试钉共享包运行值↔seat-router 文本。共享包**不依赖 @jupiter/contracts**（避免 dist 构建顺序耦合），同步靠测试不靠导入。
2. **pipeline 对 observability 的反向类型依赖切断**。`pipeline.ts` 只用 `import type { ServiceMetrics }`；共享包定义最小结构接口（按 pipeline 实际调用的方法签名），seat-router 的 `ServiceMetrics` 结构化满足，metrics.ts 一行不改。
3. **Lua 脚本内联进 TS**。redis.ts 的三个 defineCommand 脚本由 `readFileSync('./scripts/*.lua')` 改为 TS 模块导出的字符串常量（内容逐字保留）。彻底消除「tsc 不拷 .lua」这一失败类，共享包 build 纯 tsc。代价：seat-router Dockerfile 的 `cp src/admission/scripts/*.lua` 与 README 的 `ls dist/admission/scripts/` 检查同步删除/改写。

D6 清单之外的两个移入项（计划内明示，验证报告登记）：`health/routes.ts` 工厂与 `app.ts` 的 `errorHandler`。理由：3.3 要求两个服务 ready/live 语义与错误响应体逐字一致，复制违反 D6「禁止复制一份后各自漂移」的本意。

## Tech Stack

- 与 shared/contracts 完全同构：`type: module`、NodeNext、strict、`noUncheckedIndexedAccess`、vitest run、tsc -p。
- 运行时依赖：`fastify`（hooks 类型）、`ioredis`（限流器与 Redis 工厂）、`ipaddr.js`（CIDR）。devDependencies：typescript、vitest、@types/node。无 zod、无 @jupiter/contracts。
- adapter 新增依赖：`@jupiter/admission`（file:）、`fastify`、`ioredis`、`pg`、`ipaddr.js` 经共享包传递（直接依赖仍需显式声明用到的包）。

## Spec

- `openspec/changes/add-assistant-adapter/specs/assistant-adapter/spec.md`：OpenAI 兼容对话接口（准入前置）、健康与运行指标（ready 验证必需依赖、live 不因配额耗尽死亡）。
- design.md D6（抽取点原文）、D1 分层。
- 本计划不改 specs/；spec 场景已覆盖 3.x/4.1 全部验收点。

## Global Constraints（评审重点，每条都可单独判 P1）

1. **铁律**：任何客户端可控输入不得进入计数键、租约键、ZSET member、Hash field。共享包抽取是移动不是重写——`RpmLimiter`（member=服务端 randomUUID）、`ConcurrencyLimiter`（field=服务端 leaseId）键构造逐字保留。
2. **对外错误码只能来自 AVAILABLE_ERROR_CODES**；adapter 出站码恒 `internal_error` 的行为由既有测试锁定，不改。不私改 shared/contracts 任何文件（本计划零改动 contracts）。
3. **准入装配顺序不得重排**：correlation(onRequest) → callerAuth(含 IP) → modelAuth → RPM → 并发 → 路由处理器。
4. **seat-router 行为语义零变化**：等价抽取。全量回归 = unit 176 + integration 169 全绿（DATABASE_URL/REDIS_URL 未设时集成测试显式失败，不是假绿）。
5. **不真实访问 Google**；4.2 不做。
6. **禁改**：root package.json；shared/contracts/**；pocs/；web/；其他 change 目录；.worktrees/ 其他目录；主检出。
7. **root package-lock.json** 只允许 `npm install --package-lock-only` 产生的纯增量登记（新增 @jupiter/admission 条目），diff 逐行核对。
8. **服务级 lockfile**：seat-router / assistant-adapter 的 package-lock.json 根 devDependencies 会出现 `"yaml": "^2.6.1"` 增量——这是既有惯例（eb09ac2、95e2a35 先例），这次**允许提交**。
9. commit message：标题一行只讲一件事，正文分点每点一个事实。
10. 服务内 `npm install` 一律 `--prefer-offline`；contracts dist 必须先 build（冷启动已做，任务 1 复验）。

## Baselines（回归对照基准，全绿状态）

- seat-router unit 176/9 文件；integration 169/12 文件（env：`DATABASE_URL='postgres://postgres:postgres@localhost:5432/seat_router' REDIS_URL='redis://localhost:6379/0'`）。
- assistant-adapter unit 172/12 文件。
- shared/contracts 53；ledger-client 32（根 workspace）。
- Docker 容器已在跑：seat-router-postgres、seat-router-redis、jupiter-ledger-postgres。

## Review Focus

- 抽取是否纯等价：diff 语义审（移动的函数体逐字比对），import 路径调整除外。
- 同步测试是否真能抓漂移：手动改一行 seat-router errors.ts 文本跑共享包测试应红。
- adapter 集成测试 env 缺失必须显式失败（镜像 seat-router support.ts 的 throw 模式），禁止 skipIf 假绿。
- 铁律复核：共享包内所有 Redis 键构造点逐一过目。

---

## Task 1：SDD 台账建立与冷启动复验

**Files**: `.superpowers/sdd/2026-12-23-add-assistant-adapter-3x/{plan-path,progress.md}`（gitignored，无提交）

**Steps**:
1. mkdir worktree `.superpowers/sdd/2026-12-23-add-assistant-adapter-3x/`；写 `plan-path`（指向本文件）与 `progress.md`（BASE sha = eb09ac2、Rulings 记上述三条裁定、任务进度行）。
2. 复验冷启动：`npm run build --prefix shared/contracts` 成功；`docker ps` 三容器在跑，缺则 `docker compose` 拉起（按 seat-router README 的 compose 配置）。

**验收**: 台账文件存在；contracts dist 新鲜；容器健康。

## Task 2：@jupiter/admission 包骨架

**Files**:
- `shared/admission/package.json`（镜像 contracts：name/version 0.1.0/private/type module/engines >=22.13.0 <23/main+types+exports 指 dist、files:[dist]、scripts build/typecheck/test；deps: `fastify ^4`、`ioredis`、`ipaddr.js`——版本号从 services/seat-router/package.json 抄现值）
- `shared/admission/tsconfig.json`（逐字复制 contracts 的）
- `shared/admission/vitest.config.ts`（unit only，同 contracts）
- `shared/admission/src/index.ts`（空出口占位）、`shared/admission/test/.gitkeep`
- 根 `package-lock.json`：仓库根跑 `npm install --package-lock-only --ignore-scripts`，`git diff package-lock.json` 确认纯增量（只出现 @jupiter/admission 相关行）

**Steps**: 建包 → `npm install --prefer-offline --workspaces=false`（在 shared/admission 内，防动根锁）→ `npm run build` → `npx vitest run`（0 测试通过即绿）。

**验收**: `npm run typecheck --prefix shared/admission` 绿；根 lockfile diff 纯增量。

## Task 3：抽取纯逻辑层（errors / correlation / IP / 模型匹配 / 哈希）

**Files**:
- 新建 `shared/admission/src/{errors.ts,correlation.ts,ip.ts,model-match.ts,api-key-hash.ts}`
- 新建 `shared/admission/test/{errors.test.ts,correlation.test.ts,ip.test.ts,model-match.test.ts,api-key-hash.test.ts,sync-with-seat-router.test.ts}`
- 改 seat-router：`src/errors.ts`（AppError 改继承子类）、`src/correlation.ts`（hook 与 generateCorrelationId 改 re-export）、`src/callers/validation.ts`（admission 侧 4 函数改 re-export）、`src/callers/api-keys.ts`（hash/secureEqual/两常量改 re-export）

**Interfaces**:
- `src/errors.ts`（共享包）：AppError/AppErrorInit/AppErrorCode/STATUS_BY_CODE/RETRYABLE_CODES/DEFAULT_RETRY_AFTER_SECONDS，函数体与类型逐字从 seat-router 复制；文件头注释写明「运行时正本；seat-router 同名文件保留字面量供 contracts 文本测试钉住」。
- `src/correlation.ts`：CORRELATION_ID_PATTERN/两响应头常量/CORRELATION_ID_PREFIX/generateCorrelationId/correlationHook，从 seat-router 复制。
- `src/ip.ts`：isStrictIp、isValidCidrEntry（自 seat-router validation.ts 移入）+ parseStrictIp、matchesCidrs、resolveSourceIp、assertSourceAllowed（自 source-ip.ts 移入）。
- `src/model-match.ts`：matchModelPattern、findMatchedModelPattern（自 validation.ts 移入）。
- `src/api-key-hash.ts`：hashApiKeySecret、secureEqual、API_KEY_TEMPLATE_PREFIX、API_KEY_RANDOM_LENGTH（自 callers/api-keys.ts 移入；createApiKeyMaterial 留 seat-router）。
- seat-router `src/errors.ts` 保留：union 字面量、STATUS_BY_CODE、RETRYABLE_CODES、DEFAULT_RETRY_AFTER_SECONDS 字面量与注释（text-pin），`export class AppError extends SharedAppError {}` 替换原类体；原 AppErrorInit 接口删除、从共享包 re-export 类型。**契约：子类构造签名与原类一致**。
- seat-router `src/correlation.ts` 保留常量字面量；`export { correlationHook, generateCorrelationId } from '@jupiter/admission'`；本地 `isLegalCorrelationId` 等仅文本钉住的私有物如无运行时引用可留原样。
- seat-router `validation.ts` 尾部追加 `export { isStrictIp, isValidCidrEntry, matchModelPattern, findMatchedModelPattern } from '@jupiter/admission';`（caller-validation.test.ts 75 测试零改动）。
- seat-router `api-keys.ts` 同法 re-export（13 测试零改动）。

**Steps**: 写共享包测试（先红后绿可选，纯移动类任务直接伴随实现）→ 移动实现 → seat-router 改 shim → seat-router `npm install --prefer-offline`（挂上 @jupiter/admission file: 依赖）→ typecheck 三处。

**测试要点**（sync-with-seat-router.test.ts）：用 `new URL('../../../services/seat-router/src/errors.ts', import.meta.url)` 读文本（contracts 测试同款手法），正则提 union 行/STATUS_BY_CODE 块/RETRYABLE_CODES 数组，与共享包运行值断言相等；correlation 同法比对 pattern.source、头名、前缀。

**验收**: seat-router `npm test`（unit 176 全绿）+ `npm run typecheck`；shared/admission typecheck+test 绿；contracts 包测试不跑也知不受影响（零文件改动）。

**提交**: `refactor(admission): 抽取错误关联与 IP 模型匹配哈希到共享包`

## Task 4：抽取限流器、Redis 工厂、caller-auth、pipeline、errorHandler、health

**Files**:
- 新建 `shared/admission/src/admission/{rpm-limiter.ts,concurrency-limiter.ts,redis.ts,scripts.ts,pipeline.ts}`、`src/auth/caller-auth.ts`、`src/error-handler.ts`、`src/health/routes.ts`
- 新建对应测试：`shared/admission/test/`（rpm/concurrency 用假 Redis 打桩测键构造与重试语义；pipeline/caller-auth 的行为测试留在 seat-router 集成套，共享包只测纯逻辑）
- 改 seat-router：`src/admission/{rpm-limiter,concurrency-limiter,redis,pipeline}.ts`、`src/admission/source-ip.ts`、`src/admission/model-access.ts`、`src/auth/caller-auth.ts`、`src/health/routes.ts` 全部改为 `export ... from '@jupiter/admission/...'` 纯 re-export shim；`src/app.ts` 的 errorHandler 函数体删除改 re-export
- 删除 seat-router `src/admission/scripts/*.lua`（内容已内联）

**Interfaces**:
- `src/admission/redis.ts`：`AdmissionRedis` 类型、`createAdmissionRedis`、`waitForAdmissionReady`、`closeAdmissionRedis`，逐字移动；defineCommand 的 script 改从 `./scripts.js` 导入字符串常量（rpm/concurrency/concurrencyRenew 三个，内容与 .lua 文件逐字一致）。
- `src/auth/caller-auth.ts`：逐字移动，类型依赖改结构化接口——`ApiKeyStore`（findByHash/touchLastUsed）、`CallerStore`（findById/listModelPatterns）、`CallerRecordShape`（按 caller-repository.ts 的 CallerRecord 字段抄结构）；`API_KEY_TEMPLATE_PREFIX` 等改从 `../api-key-hash.js` 导入。seat-router 的两个 Repository 类结构化满足接口（typecheck 证明）。
- `src/admission/pipeline.ts`：逐字移动；`import type { ServiceMetrics }` 替换为本地最小接口 `PipelineMetrics`（按 pipeline 实际调用 metrics 的方法签名定义）；attachLeaseReleaseHooks/createAdmissionHook/createLeaseReleaser 导出不变。
- `src/error-handler.ts`：app.ts 的 errorHandler 函数体逐字移动（AppError/correlation 改共享包导入），命名导出 `errorHandler`；app.ts 处 `export { errorHandler } from '@jupiter/admission'` 保持兼容。
- `src/health/routes.ts`：registerHealthRoutes/HealthCheckers 逐字移动。
- seat-router 侧所有 shim 只做 re-export，集成测试 12 文件 import 路径零改动。

**Steps**: 移动 → shim → seat-router unit + **integration 全量**（env 显式带 DATABASE_URL/REDIS_URL，预期 169 全绿）→ 共享包测试。

**验收**: seat-router 345 全绿；三处 typecheck 绿；`git diff` 复核移动文件函数体无语义改动。

**提交**: `refactor(admission): 抽取限流器鉴权管线与健康错误处理到共享包`

## Task 5：seat-router Docker 与 README 适配

**Files**: `services/seat-router/Dockerfile`、`services/seat-router/Dockerfile.dockerignore`、`services/seat-router/README.md`（仅 docker 构建验证小节）

**Steps**:
1. Dockerfile：build 与 prod-deps 两阶段加 `COPY shared/admission/ shared/admission/`；build 阶段 contracts 之后加 `RUN cd shared/admission && npm install --no-audit --no-fund && npm run build`；build 阶段删除 `mkdir -p dist/admission/scripts && cp src/admission/scripts/*.lua ... && ls dist/admission/scripts` 三行；final 阶段加 `COPY --from=build /build/shared/admission /app/shared/admission`。注意相对符号链接布局注释同步补 @jupiter/admission。
2. Dockerfile.dockerignore：`!shared/contracts` 旁加 `!shared/admission`，及 `shared/admission/node_modules`。
3. README 构建验证小节：`ls dist/admission/scripts/` 预期改为校验 `node_modules/@jupiter/admission/dist/index.js` 存在；lua 三文件描述改为「脚本内联于 @jupiter/admission」。
4. 本地验证：`cd <仓库根> && docker build -f services/seat-router/Dockerfile -t seat-router:3x-check .`（在 worktree 根跑）。若 docker 内 `npm ci` 因网络失败，重试一次 `--network=host` 不行则登记 E6 遗留并附命令，不硬闯。

**验收**: docker build 成功或登记遗留；README 改动仅限构建验证小节。

**提交**: `chore(seat-router): 镜像构建适配共享准入包并内联准入脚本`

## Task 6：adapter 接入依赖与只读准入存储

**Files**:
- `services/assistant-adapter/package.json`：deps 加 `@jupiter/admission: file:../../shared/admission`、`fastify`、`ioredis`、`pg`（版本对齐 seat-router 现值）；`npm install --prefer-offline`（yaml 行增量随惯例保留）
- 新建 `src/admission/pg-store.ts`：只读实现共享包 `ApiKeyStore`/`CallerStore`——先读 seat-router `src/callers/key-repository.ts` 与 `caller-repository.ts` 的 findByHash/touchLastUsed/findById/listModelPatterns SQL，逐字复制查询（同一 control-plane schema），只暴露鉴权链需要的 4 个方法
- 新建 `src/admission/pg-store.test.ts`（unit：SQL 字符串含必需列、不出现写语句）
- `src/config.ts`：加 `databaseUrl`、`redisUrl`、`trustedProxyCidrs`（逗号分隔 env），对应 config.test.ts 用例

**验收**: adapter typecheck+unit 全绿（172+新增）。

**提交**: `feat(adapter): 接入共享准入依赖与只读准入存储`

## Task 7：3.2 装配准入链与对话路由

**Files**:
- 新建 `src/server/app.ts`：`buildAdapterApp(deps)`——onRequest 挂共享 `correlationHook` → `errorHandler` → `/v1/chat/completions` 路由（preHandler=`createAdmissionHook({callerAuth, rpmLimiter, concurrency})`，deps 由 config 组装：PG store、`RpmLimiter`/`ConcurrencyLimiter` 接共享 Redis、`attachLeaseReleaseHooks`）
- 路由处理器：parseChatRequest → caller 模型授权已在链内 → 构建 AbortController，`request.raw.on('close')` 触发 abort → **完整消费 executeAssist 生成器到结束（try/finally 保证 attempt 收尾与租约释放）** → 流式走 openai-response SSE 编码、非流式走 JSON
- 新建 `src/server/app.test.ts`：app.inject 打桩 identity/upstream——链序断言（未授权模型 403 在上游 mock 调用前、无 key 401、RPM 429）、取消场景 abort 后租约释放（finally 生效，验证加固项 b 的路由层纪律）

**纪律**: 装配顺序即 spec 顺序，代码里用注释逐段标注「关联 ID → 鉴权(IP) → 模型授权 → RPM → 并发 → 上游」。

**验收**: adapter unit 全绿；app.test 断言含「上游未被调用」的反证。

**提交**: `feat(adapter): 装配共享准入链与对话路由`

## Task 8：3.3 健康、模型、指标端点与优雅关闭

**Files**:
- `src/server/app.ts` 扩展：`/v1/models`（caller 授权 patterns ∩ config.modelMap 键集；未鉴权 401）、`/health/live`+`/health/ready`（共享 `registerHealthRoutes`，checkers=PG SELECT 1 + Redis PING，1s 超时）、`/metrics`（现有 createAttemptMetrics registry + onResponse 小钩子按 rejectionCode 累加 `jupiter_request_rejections_total`——contracts 已登记名）
- `src/index.ts`（替换空占位）：读 config → buildAdapterApp → `app.listen` → SIGTERM/SIGINT 优雅关闭（停止接新 → `app.close()` → `closeAdmissionRedis` → `pool.end()`）
- 对应 unit 测试：models 过滤、ready 在依赖故障桩下 503、live 恒 200、关闭顺序

**验收**: adapter unit 全绿；typecheck 绿。

**提交**: `feat(adapter): 健康模型指标端点与优雅关闭`

## Task 9：4.1 真实 Redis/PG 集成测试

**Files**:
- 新建 `services/assistant-adapter/test/integration/support.ts`：**env 未设直接 throw**（镜像 seat-router 模式，禁止 skipIf）；种子数据用裸 SQL INSERT 复刻 seat-router callers/api_keys 列布局（先读 seat-router migrations 定列名），密钥哈希用共享包 `hashApiKeySecret` 生成；SCAN 清理 RPM/并发键
- 新建 `vitest.integration.config.ts`（fileParallelism:false）+ `test:integration` script
- 新建 `test/integration/admission.e2e.test.ts`：
  - 401：无 Authorization / 伪 key / 吊销 key
  - 403：未授权模型（断言上游 mock 零调用）、caller 停用、IP 白名单外
  - 429：RPM 超限带 Retry-After；并发租约超限
  - **多副本共享**：同一 Redis 起两个 app 实例，A 实例耗尽 RPM 后 B 实例同 caller 也 429；并发同理（租约在 B 实例可见）
  - 503：PG 故障注入（代理 store 方法 throw，镜像 seat-router 集成测试同款手法）与 Redis 断开，恢复后同进程自愈
  - 取消：客户端 abort → 上游 fetch 中止、租约与身份释放（Redis HASH 字段消失）
  - 上游一律 fake（打桩 fetch 或 phase-1 upstream-client 的既有注入缝），断言全程无真实网络

**验收**: `npm run test:integration` 全绿；env 缺失时显式失败验证一次（unset 后跑应红）。

**提交**: `test(adapter): 真实 Redis PG 准入集成测试`

## Task 10：加固项落地（4 条代码项）

**Files**: `src/redact.ts`+`test/unit/redact.test.ts`（TDD：先加 4 组失败用例）、`src/upstream/client.ts`+测试（组件白名单）、`src/protocol/openai-request.ts`+测试（回显截断）、`src/identity/single-identity.ts`+测试（容量上限）

**Steps**（每项独立小改）:
1. **redactText 4 新模式**（阶段一报告 a 项）：Google API Key `AIza[0-9A-Za-z_-]{30,}`、PEM 私钥块（`-----BEGIN.*PRIVATE KEY-----` 起止整段）、OAuth refresh_token 赋值形、资源名内数字项目号 `projects/<digits>`。先红后绿。
2. **上游 URL 组件白名单**（d 项）：projectId/location/appId/assistantId 拼接前过 `/^[A-Za-z0-9._-]{1,64}$/`（测试现值 'proj'/'engine'/'us'/'asst_x' 必须通过），非法即启动期 fail-fast（config 校验处）。
3. **model_not_allowed 回显截断**（e 项）：model 参数截到 64 字符再加省略号，消息仍含 `model_not_allowed:` 前缀（既有断言兼容）。
4. **releasedAttemptIds 容量上限**（f 项）：Set 超过 1000 时先删最早插入值（FIFO）；既有幂等测试（同租约 3 次释放、异租约静默）必须原样通过。

**验收**: adapter unit 全绿（新增用例计入）；不触碰 429/403 出站码行为。

**提交**: `fix(adapter): 落地阶段一加固项四条`

## Task 11：全量验证、验证报告与任务勾选

**Steps**:
1. 全门禁：三包 typecheck；seat-router unit+integration（345）；adapter unit + integration；根 workspace contracts 53 + ledger-client 32；`npx openspec validate add-assistant-adapter --strict`。
2. `verification-report.md` 追加阶段二章节：3.x/4.1 场景追踪表（spec 场景↔测试文件↔结果）、6 条加固项处置（b→Task 7 finally 纪律、a/d/e/f→Task 10、c→登记遗留需契约变更：ledger-event `query_count: z.literal(1)` 放行 0 需走 OpenSpec 契约变更）、D6 超集两项（health/errorHandler）与裁定说明、遗留清单（docker build 若未本地验证则记 E6 遗留、4.2/4.3 待办、contracts 文本钉路径的长期解法=将来契约变更时把锚迁到共享包）。
3. `tasks.md` 勾 3.1/3.2/3.3/4.1，4.2/4.3 保持未勾。
4. SDD 台账 progress.md 收尾。

**提交**: `docs(verification): 阶段二验证报告与任务勾选`

## Execution Handoff

- 执行方式：subagent-driven-development，台账落 worktree `.superpowers/sdd/2026-12-23-add-assistant-adapter-3x/`。
- 串行执行（任务间有依赖链，不并行）；Task 3/4 涉及 seat-router 大范围移动，各自完成后立即跑对应回归。
- 不合并、不推送、不归档；完成后汇报计划执行摘要、提交清单、测试数字、遗留项。
