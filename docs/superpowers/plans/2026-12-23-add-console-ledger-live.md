# add-console-ledger-live 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把控制台账页与请求监控页从 mock 接到 seat-ledger 台账 API（live 模式真实筛选、分页、下钻；无数据源的块显示空态），承接 add-seat-ledger 遗留任务 5.1。

**Architecture:** 页面组件不区分数据源：两页改为「数据集」取数模型（每张表一次显式查询，mock 在 fixtures 上模拟服务端筛选分页，live 调 ledger-client）；ledger-client 复用管理 API 的传输核心（Bearer、错误分类、401 清凭证/403 降只读），错误文案用本地表与 seat-ledger 码表测试比对；PaginatedTable 扩展服务端分页受控形态。

**Tech Stack:** React 19 + TypeScript + vitest/jsdom（无路由库，hash 路由）；`@jupiter/contracts`（只读消费）；vite dev proxy。

**Spec:** `openspec/changes/add-console-ledger-live/specs/admin-console/spec.md`（delta）+ `design.md`（D1–D6）+ `proposal.md`（页面行为变化 8 条、空态块表、遗留项 11 条）。

## Global Constraints

- 禁改：`services/seat-ledger/`（只读）、`services/seat-router/`、`shared/contracts/`、`openspec/changes/add-seat-ledger/`、`.superpowers/`、`pocs/`、根 `package.json` 与 `package-lock.json`、其他 change 目录、`.worktrees/` 下其他目录。不删除任何分支或 worktree。
- 只改 `web/console/` 与本 change 的 `openspec/changes/add-console-ledger-live/`。
- 合并、推送、归档由主会话负责：本会话不合并不推送。
- commit message：标题一行只讲一件事，正文分点每点一个事实；小步提交到 `add-console-ledger-live` 分支。
- 测试与构建命令（在 `web/console/` 下）：`npm run typecheck`；`npx vitest run`；`npm run build`。
- 台账 API 语义（来自 seat-ledger 源码，只读事实）：Bearer token（admin/ops 双角色可读）；错误响应 `{ error: { message, code, request_id } }`；错误码 `admin_auth_required(401)/admin_role_denied(403)/invalid_page_size(400)/invalid_parameter(400)/not_found(404)/internal_error(500)`；分页 `page`（默认 1）+ `page_size`（默认 20、上限 100，超限 400 invalid_page_size），响应 `{ items, total, page, page_size }`，total 为 number；attempts 投影 28 列，bigint 列（token 六列）线格式为 string，integer 列为 number，timestamptz 为 ISO string；`status` 枚举 `started|success|failed`；`channel` 枚举 `channel1|channel2`；非法枚举 400 invalid_parameter；时间过滤 `from`/`to` 作用在 `coalesce(finished_at, started_at, received_at)`；排序 `received_at DESC, attempt_id ASC`；`/aggregate/identities` 不分页返回 `{ items }`，缺省查近 7 天，行含 `window_start`（ISO string）、`last_used_at`（ISO string|null）、计数 number、token 五列 string；`/reconciliation` 支持 `report_type/status/channel/model/from/to(window_start)`。
- 页面行类型不直接用 contracts `LedgerEvent`（其 status 只有 success|failed，且缺 attempt_id/new_api_request_id 等列）；fixtures 继续以 contracts 事件定义并由 `contracts-align.test.ts` 校验。

## Review Focus

1. **mock 与 live 筛选语义漂移**（时间窗口含头含尾、排序方向不一致）——预期两边对同一查询给出相同行集；测试钉在 Task 5 的同构用例。
2. **台账 401 不清凭证**（transport 复用后仍按管理面码 `admin_unauthorized` 判定，而台账码是 `admin_auth_required`）——预期 401 后清凭证回到输入页；测试钉在 Task 2/4。
3. **started 行渲染崩溃**（finished_at/tokens 为 null 时 toLocaleString/toISOString 直接调用）——预期显示「—」或「进行中」；测试钉在 Task 4/7。
4. **服务端总数与客户端切片混用**（server 模式下仍对 rows 再 slice，或 total 用 rows.length）——预期总数取服务端、翻页重新取数；测试钉在 Task 6。
5. **fixtures 改造破坏 contracts 对齐**（事件源被改成分散字面量）——预期 `contracts-align.test.ts` 三用例不改断言仍通过；测试钉在 Task 5。

---

### Task 1: 抽出共享传输核心 `transport.ts`

**Files:**
- Create: `web/console/src/api/transport.ts`
- Modify: `web/console/src/api/admin-client.ts`
- Test: 现有 `web/console/src/api/admin-client.test.ts`、`web/console/src/api/live.test.ts` 必须原样通过（行为不变的证明）

**Interfaces:**
- Consumes: `admin-errors.ts` 的 `AdminApiError/AdminNetworkError/AdminProtocolError/AdminTokenRequiredError`、`admin-session.ts` 的 `getAdminToken/clearAdminToken/demoteToReadOnly`（均为现有签名）。
- Produces（后续任务依赖）:
  - `export function isRecord(value: unknown): value is Record<string, unknown>`
  - `export async function readJson(response: Response): Promise<unknown>`（失败抛 `AdminProtocolError('成功响应不是 JSON')`）
  - `export async function toApiError(response: Response): Promise<AdminApiError>`（解析 `{error:{message,code,request_id}}`，request_id 回退响应头 `x-request-id`；不做会话联动）
  - `export function buildQueryUrl(baseUrl: string, path: string, query?: Record<string, string>): string`
  - `export interface PlaneRules { authRejected: (e: AdminApiError) => boolean; readOnlyDemoted: (e: AdminApiError) => boolean; describeError: (e: unknown) => string }`
  - `export async function bearerJsonRequest(options: { baseUrl: string; method: 'GET'|'POST'|'PATCH'; path: string; query?: Record<string, string>; body?: object; rules: PlaneRules }): Promise<unknown>`
  - 形态守卫（从 admin-client 平移）：`expectRecord/expectArray/expectString/expectOptionalString/expectNumber/expectStringArray/expectOneOf`
  - `bearerJsonRequest` 行为：无 token 抛 `AdminTokenRequiredError`；fetch 异常包 `AdminNetworkError`；!ok 走 `toApiError` 并按 `rules.authRejected` 清凭证（`clearAdminToken(rules.describeError(e))`）、按 `rules.readOnlyDemoted` 调 `demoteToReadOnly()`，然后抛出；fetch 选项与现 admin-client 完全一致（Bearer 头、`credentials:'omit'`、`cache:'no-store'`、JSON Content-Type 仅在有 body 时）。

- [ ] **Step 1: 平移实现**——把 admin-client.ts 中 `readJson/isRecord/expect*` 守卫与 `adminRequest` 的请求骨架平移到 transport.ts；`fillPath` 留在 admin-client（路径模板是管理面特有）。admin-client 保留全部现有导出与函数签名，内部改为调用 transport。
- [ ] **Step 2: 全量回归**——Run: `npx vitest run src/api/admin-client.test.ts src/api/live.test.ts && npm run typecheck`。Expected: 全 PASS、typecheck 0 error（不改任何断言）。
- [ ] **Step 3: Commit**——`git add src/api/transport.ts src/api/admin-client.ts && git commit -m "refactor: 抽出 console 共享 Bearer 传输核心 transport.ts"`。

### Task 2: 台账错误文案表与联动规则

**Files:**
- Create: `web/console/src/api/ledger-errors.ts`
- Modify: `web/console/src/api/admin-client.ts`（导出 `ADMIN_PLANE_RULES`）
- Test: Create `web/console/src/api/ledger-errors.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `PlaneRules`；`describeAdminError`（现有）。
- Produces:
  - `export const LEDGER_ERROR_TEXT: Readonly<Record<string, string>>`——六码：`admin_auth_required`（凭证缺失或无效，请重新输入 token）、`admin_role_denied`（当前凭证无权访问该台账接口）、`invalid_page_size`（分页参数非法：page_size 必须在 1 到 100 之间）、`invalid_parameter`（查询参数非法）、`not_found`（查询的对象不存在）、`internal_error`（台账服务内部错误）。
  - `export function describeLedgerError(error: unknown): string`——分支与 `describeAdminError` 同构：TokenRequired→固定文案；NetworkError→「无法连接台账 API…」；ProtocolError→「台账 API 的响应与预期不符：…」；AdminApiError→`LEDGER_ERROR_TEXT[code] ?? findErrorCodeEntry(code)?.description`，找不到码给「错误码未登记」；`invalid_page_size/invalid_parameter` 回显 serverMessage；末尾拼接 `· 关联 ID {requestId}`。
  - `export const LEDGER_PLANE_RULES: PlaneRules`——`authRejected: (e) => e.status === 401`；`readOnlyDemoted: (e) => e.code === 'admin_role_denied'`；`describeError: describeLedgerError`。
  - admin-client.ts 追加导出 `export const ADMIN_PLANE_RULES: PlaneRules`（`authRejected: e.status===401 && e.code==='admin_unauthorized'`；`readOnlyDemoted: e.code==='admin_forbidden'`；`describeError: describeAdminError`），`adminRequest` 改用它（Task 1 已铺垫则本任务只导出）。

- [ ] **Step 1: 写失败测试**——`ledger-errors.test.ts`：用 `readFileSync` 读 `../../..//services/seat-ledger/src/errors.ts`（相对 cwd `web/console` 为 `../../services/seat-ledger/src/errors.ts`），正则提取 `export type AdminErrorCode =` 联合类型里全部引号字符串，断言：`Object.keys(LEDGER_ERROR_TEXT).sort()` 与提取码表完全相等（双向）；`describeLedgerError(new AdminApiError(401,'admin_auth_required','req_x',''))` 含「重新输入」与「关联 ID req_x」；`LEDGER_PLANE_RULES.authRejected(new AdminApiError(401,'admin_auth_required',null,''))` 为 true 且对 403 为 false；`LEDGER_PLANE_RULES.readOnlyDemoted` 对 `admin_role_denied` 为 true。先运行确认因模块不存在而 FAIL。
- [ ] **Step 2: 实现**——按 Produces 契约写 ledger-errors.ts 与 admin-client 导出。
- [ ] **Step 3: 测试通过**——Run: `npx vitest run src/api/ledger-errors.test.ts src/api/admin-errors.test.ts`。Expected: PASS（admin-errors 原用例不回归）。
- [ ] **Step 4: Commit**——`git commit -am "feat: 台账 API 本地错误文案表与 401/403 联动规则"`（标题一行只讲这件事）。

### Task 3: 行类型与 ledger-client（六端点查询）

**Files:**
- Modify: `web/console/src/api/types.ts`（追加台账数据集类型段）
- Create: `web/console/src/api/ledger-client.ts`
- Test: Create `web/console/src/api/ledger-client.test.ts`

**Interfaces:**
- Consumes: Task 1 `bearerJsonRequest/buildQueryUrl/expect*`、Task 2 `LEDGER_PLANE_RULES`。
- Produces（types.ts 追加）:
  - `export type AttemptStatus = 'started' | 'success' | 'failed'`
  - `export interface AttemptRow`——camelCase 28 列：`attemptId/correlationId/newApiRequestId(string|null)/attemptNo(number)/callerId/model/channel('channel1'|'channel2')/identityId/scope/pod(string|null)/slot(number|null)/internalSessionId/switchedIdentity(boolean)/status(AttemptStatus)/errorClass(string|null)/queryCount(number|null)/promptTokens..totalTokens(string|null)/quotatype(string|null)/firstChunkMs(number|null)/totalMs(number|null)/receivedAt/startedAt(string|null)/finishedAt(string|null)/windowResetAt(string|null)`
  - `export interface AttemptsQuery { page: number; pageSize: number; correlationId?: string; callerId?: string; channel?: 'channel1'|'channel2'; status?: AttemptStatus; from?: string; to?: string }`
  - `export interface ModelUsageRow { model: string; attemptsCount: number; successCount: number; queryCount: number; status429Count: number; status403Count: number; promptTokens: string; candidatesTokens: string; thoughtsTokens: string; cachedTokens: string; totalTokens: string }`
  - `export type ModelUsageQuery = { page: number; pageSize: number; channel?: 'channel1'|'channel2'; from?: string; to?: string }`
  - `export interface IdentityAggregateRow { identityId: string; ledgerKind: string; windowStart: string; model: string; attemptsCount: number; successCount: number; failedCount: number; queryCount: number; status429Count: number; status403Count: number; promptTokens: string; candidatesTokens: string; thoughtsTokens: string; cachedTokens: string; totalTokens: string; lastUsedAt: string | null }`
  - `export type IdentityUsageQuery = { identityId?: string; kinds?: ('daily'|'weekly')[]; since?: string; until?: string }`
  - `export type ReconciliationReportType = 'quota_diff' | 'aggregate_check'`；`export type ReconciliationStatus = 'flagged' | 'ok' | 'aggregate_only'`
  - `export interface ReconciliationRow`——`reportId/reportType/identityId(string|null)/ledgerKind(string|null)/channel(string|null)/model(string|null)/windowStart/windowEnd/platformValue(string|null)/officialValue/diffValue/thresholdPct/platformRequests(number|null)/officialRequests(number|null)/platformSuccesses(number|null)/officialSuccesses(number|null)/status/note(string|null)/createdAt`（实现时对照 `services/seat-ledger/src/reconciliation/quota-diff.ts` 的 `ReconciliationReportRow` 核对每列可空性）
  - `export type ReconciliationQuery = { reportType: ReconciliationReportType; channel?: 'channel1'|'channel2'; model?: string; page: number; pageSize: number }`
  - `export interface DatasetResult<T> { items: T[]; total: number; page: number; pageSize: number }`
- Produces（ledger-client.ts）:
  - `export function ledgerApiBaseUrl(): string`——`VITE_LEDGER_API_BASE` 去尾部斜杠，缺省空串（同源相对路径）。
  - `export async function fetchAttempts(query: AttemptsQuery): Promise<DatasetResult<AttemptRow>>`——GET `/ledger/v1/attempts`，query 映射 `page/page_size/correlation_id/caller_id/channel/status/from/to`（undefined 省略）。
  - `export async function fetchModelUsage(query: ModelUsageQuery): Promise<DatasetResult<ModelUsageRow>>`——GET `/ledger/v1/aggregate/models`，映射 `page/page_size/channel/from/to`。
  - `export async function fetchIdentityUsage(query: IdentityUsageQuery): Promise<IdentityAggregateRow[]>`——GET `/ledger/v1/aggregate/identities`，映射 `identity_id/kinds(逗号连接)/since/until`，响应 `{ items }` 不分页。
  - `export async function fetchReconciliation(query: ReconciliationQuery): Promise<DatasetResult<ReconciliationRow>>`——GET `/ledger/v1/reconciliation`，映射 `report_type/channel/model/page/page_size`。
  - 私有线格式映射 `toAttemptRow/toModelUsageRow/toIdentityUsageRow/toReconciliationRow`：计数列 `expectNumber`、token 列 `expectString`（线格式是字符串）、可空列 `expectOptionalString`；`status/channel/report_type/status` 枚举用 `expectOneOf`。
- vite-env.d.ts 追加 `readonly VITE_LEDGER_API_BASE?: string`。

- [ ] **Step 1: 写失败测试**——`ledger-client.test.ts` 用 Task 4 之前的临时桩（`vi.stubGlobal('fetch', ...)` 返回 `new Response(JSON.stringify(body), {status})`）逐个断言：attempts 响应里 `total_tokens:"19576"`（字符串）映射后 `row.totalTokens==="19576"`、`status:"started"` 行 `finishedAt===null`、query 参数包含 `status=failed&page=2&page_size=20&caller_id=caller-x`；identities 响应 `{items:[...]}` 返回数组且 `kinds` 参数为 `daily,weekly`；错误响应 400 `{error:{code:'invalid_page_size',...}}` 抛出 `AdminApiError` 且 `code==='invalid_page_size'`。先 FAIL（模块不存在）。
- [ ] **Step 2: 实现**——types.ts 追加类型段；ledger-client.ts 按 Produces 契约实现；vite-env.d.ts 补声明。
- [ ] **Step 3: 测试通过**——Run: `npx vitest run src/api/ledger-client.test.ts && npm run typecheck`。Expected: PASS、0 error。
- [ ] **Step 4: dev 代理**——`vite.config.ts` 的 `server.proxy` 追加 `'/ledger/v1': { target: process.env.SEAT_LEDGER_URL ?? 'http://127.0.0.1:3100', changeOrigin: true }`（与现有 `/admin/v1` 同法，注释说明 seat-ledger 缺省 3100 端口、无 CORS）。Run: `npm run build`。Expected: 成功。
- [ ] **Step 5: Commit**——`git commit -am "feat: 台账 API 客户端、数据集行类型与 dev 代理"`。

### Task 4: fakeLedgerApi 测试替身

**Files:**
- Create: `web/console/src/testing/fakeLedgerApi.ts`
- Test: `ledger-client.test.ts` 改用本替身（替换 Task 3 的临时 fetch 桩），断言不变

**Interfaces:**
- Consumes: `fakeAdminApi.ts` 的 `ADMIN_TOKEN/OPS_TOKEN/RecordedRequest/jsonResponse/errorBody`（现有导出，直接 import 复用）。
- Produces:
  - `export interface FakeWireAttempt`——snake_case 线格式行（28 列，字段名与 ATTEMPT_PROJECTION 一致）。
  - `export function installFakeLedgerApi(): FakeLedgerApi`，`FakeLedgerApi = { requests: RecordedRequest[]; attempts: FakeWireAttempt[]; identities: Record<string, unknown>[]; reconQuotaDiff: Record<string, unknown>[]; reconAggregate: Record<string, unknown>[]; failures: Map<string, () => Response>; uninstall(): void }`。
  - 默认 seed：6 条 attempts（含 1 条 `status:'started'` 且 `finished_at/total_tokens` 为 null、1 条 channel1、两条共享同一 `correlation_id` 且 attempt_no 1/2）、2 条 identities（daily+weekly 各一）、每种 report_type 各 1 条 reconciliation 行。
  - 行为对齐 seat-ledger：路径前缀 `/ledger/v1/`；Bearer 校验（值等于 `ADMIN_TOKEN` 或 `OPS_TOKEN`，否则 401 `admin_auth_required`）；`page_size` 非 1..100 整数 → 400 `invalid_page_size`；`status/channel` 非法枚举 → 400 `invalid_parameter`；过滤 `correlation_id/caller_id/channel/status` 精确匹配、`from/to` 对 `coalesce(finished_at, started_at, received_at)` 比较（字符串 ISO 比较即可，seed 统一 UTC Z 后缀保证字典序等价时间序）；排序 `received_at DESC, attempt_id ASC`；响应 `{items, total, page, page_size}`（total=过滤后条数，number）；identities/reconciliation 同构；`failures` 命中 `METHOD path` 时优先返回注入响应。

- [ ] **Step 1: 实现替身**——参照 `fakeAdminApi.ts` 的 install/uninstall/failures 结构。
- [ ] **Step 2: ledger-client.test.ts 换替身重跑并补 401 联动断言**——把 Task 3 的临时 fetch 桩整体替换为 `installFakeLedgerApi`（seed 从测试文件灌入 `api.attempts`），断言不变。追加用例：错误 token 调 `fetchAttempts` 抛 `AdminApiError(401,'admin_auth_required')`，且随后 `getAdminSession()` 的 token 为 null（Review Focus 2：台账 401 必须清凭证）。Run: `npx vitest run src/api/ledger-client.test.ts`。Expected: PASS。
- [ ] **Step 3: Commit**——`git commit -am "test: fakeLedgerApi 台账 API 测试替身"`。

### Task 5: 数据集模式切换、mock 模拟器与 fixtures 改造

**Files:**
- Modify: `web/console/src/api/registry.ts`（`MockLoader` 放宽为 `(query?: unknown) => Promise<unknown>`；`registerMock/getMockLoader` 的 key 放宽为 `string`）
- Create: `web/console/src/api/ledger-mock.ts`（mock 模拟器）
- Create: `web/console/src/api/ledger-data.ts`（模式切换 + `useDataset` hook）
- Modify: `web/console/src/pages/ledger/data.ts`、`web/console/src/pages/requests/data.ts`（fixtures 改造与注册）
- Modify: `web/console/src/api/index.ts`（barrel 导出新模块）
- Test: Create `web/console/src/api/ledger-mock.test.ts`；`src/contracts-align.test.ts` 必须不改断言通过

**Interfaces:**
- Consumes: Task 3 全部类型与 fetch 函数、Task 4 替身（仅测试）、现有 `registerMock/getMockLoader/getApiMode/BackendNotReadyError`。
- Produces:
  - 数据集键（`ledger-data.ts` 导出）：`'ledger:attempts' | 'ledger:models' | 'ledger:identities' | 'ledger:recon-quota-diff' | 'ledger:recon-aggregate' | 'requests:attempts'`（字符串字面量联合 `DatasetKey`）。
  - `ledger-mock.ts`：
    - `export function eventToAttemptRow(e: LedgerEvent): AttemptRow`——`status: e.result.status`；token 列 channel2 取 `String(e.usage.<x>_tokens)`、channel1 为 null；`queryCount` channel1 取 `e.usage.query_count`、channel2 为 null；`receivedAt: e.time.received_at` 等；`attemptId: \`${correlation_id}-${attempt_no}\``；`newApiRequestId: null`。
    - `export function simulateAttemptsQuery(rows: AttemptRow[], query: AttemptsQuery): DatasetResult<AttemptRow>`——过滤（correlationId/callerId/channel/status 精确、from/to 作用于 `finishedAt ?? startedAt ?? receivedAt`、ISO 字符串比较）、排序 `receivedAt DESC`（并列按 attemptId ASC）、切片、`total` 为过滤后总数。
    - `export function simulateModelUsage(rows: AttemptRow[], query: ModelUsageQuery): DatasetResult<ModelUsageRow>`——channel/from/to 过滤后按 model 分组，token 用 `BigInt` 求和回字符串，排序 `attemptsCount DESC, model ASC`（与服务端 ORDER BY 一致）。
    - `export function simulateReconciliationQuery(rows: ReconciliationRow[], query: ReconciliationQuery): DatasetResult<ReconciliationRow>`——channel/model 过滤（report_type 由注册键承担）+ 分页。
    - `export function registerLedgerMockDatasets(fixtures: { events: LedgerEvent[]; identities: IdentityAggregateRow[]; reconQuotaDiff: ReconciliationRow[]; reconAggregate: ReconciliationRow[] }): void`——内部注册 5 个 ledger 数据集（attempts/models 由 events 派生）。
    - `export function registerRequestsMockDataset(events: LedgerEvent[]): void`——注册 `'requests:attempts'`。
  - `ledger-data.ts`：
    - `export type DatasetState<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; cause: 'auth' | 'request'; reason: string }`
    - `export function useDataset<T>(load: () => Promise<T>, deps: readonly unknown[]): DatasetState<T>`——useEffect + alive 标志（同 `usePageData` 姿态）；错误分类：`AdminTokenRequiredError` 或 `AdminApiError.status===401` → `auth`，其余 → `request` 且 `reason: describeLedgerError(err)`。
    - `export async function loadAttempts(query: AttemptsQuery): Promise<DatasetResult<AttemptRow>>`——live 走 `fetchAttempts`；mock 走 `getMockLoader('ledger:attempts')(query)`，未注册抛 `BackendNotReadyError('ledger')`。同理 `loadModelUsage/loadIdentityUsage（返回 IdentityAggregateRow[]）/loadReconciliation/loadRequestAttempts`。
  - `pages/ledger/data.ts`：`LEDGER.events` 保持 contracts 事件不动（contracts-align 不改断言）；删除 byModel/byCaller/bySeat/reconcile/pricing 旧静态字段与 `registerMock('ledger', ...)`，新增 `IDENTITY_FIXTURES`（≥4 行，daily/weekly、含模型列）与 `RECON_QUOTA_DIFF_FIXTURES/RECON_AGGREGATE_FIXTURES`（各 ≥2 行，一 flagged 一 ok），调 `registerLedgerMockDatasets`。
  - `pages/requests/data.ts`：`REQUESTS.attempts` 保持事件不动；删除 `registerMock('requests', ...)`，改调 `registerRequestsMockDataset(REQUESTS.attempts)`。
  - `types.ts`：删除 `LedgerPageData/RequestsPageData/ByModelRow/ByCallerRow/BySeatRow`（页面改造后无引用；若 barrel 或测试仍引用则同步清理）。

- [ ] **Step 1: 写失败测试**——`ledger-mock.test.ts`：同一份 6 事件 fixtures 分别走 mock（`registerLedgerMockDatasets` + `loadAttempts`，`getApiMode` 用 `vi.stubEnv('VITE_API_MODE','mock')`）与 live（stub 为 `'live'` + `installFakeLedgerApi`，seed 由同批事件经 `eventToAttemptRow` 转 wire 回填 `api.attempts`）断言：`status='failed'` 过滤、page=1/pageSize=5 时两边 `items.length` 与 `total` 相同、首行 `correlationId` 相同（同构）；`simulateModelUsage` 的 token 和为 BigInt 字符串；未注册时 `loadAttempts` 拒绝 `BackendNotReadyError`。先 FAIL。
- [ ] **Step 2: 实现**——按 Produces 契约写四个文件；`registry.ts` 放宽签名（`loadPageData` 行为不变）。
- [ ] **Step 3: 测试通过**——Run: `npx vitest run src/api/ledger-mock.test.ts src/contracts-align.test.ts src/App.test.tsx`。Expected: mock 测试 PASS；contracts-align 三用例不改一字 PASS。App.test.tsx 若因 `registerMock('ledger')` 删除而失败，把该用例改为断言数据集注册（见 Task 8 统一修，本任务允许先跳过 App.test）。
- [ ] **Step 4: Commit**——`git commit -am "feat: 台账数据集模式切换与 mock 服务端行为模拟"`。

### Task 6: PaginatedTable 服务端分页形态

**Files:**
- Modify: `web/console/src/pagination/PaginatedTable.tsx`、`web/console/src/pagination/Pager.tsx`、`web/console/src/pagination/index.ts`
- Test: Modify `web/console/src/pagination/PaginatedTable.test.tsx`

**Interfaces:**
- Produces:
  - `export function pagerWindow(page: number, pageCount: number): (number | '…')[]`（放 `Pager.tsx` 并从 `index.ts` 导出）——含 1、pageCount、page、page±1，间隙折叠为单个 `'…'`；pageCount≤7 时返回全量页码（等价现行为）。
  - `export interface ServerPagination { page: number; pageSize: PageSize; total: number; onPageChange: (page: number) => void; onPageSizeChange: (size: PageSize) => void }`（放 `PaginatedTable.tsx` 并导出）
  - `PaginatedTableProps<T>` 追加可选 `server?: ServerPagination`。传入时：不用 `usePagination` 切片（rows 原样渲染，本页数据已由服务端切好）；分页器 total 取 `server.total`、range 由 `page/pageSize/total` 计算、`setPage`→clamp 后 `onPageChange`、`setPageSize`→`onPageSizeChange`；页码按钮用 `pagerWindow`。不传时行为与现状逐字节一致。
  - `Pager` 追加可选 `windowed?: boolean`，true 时页码区渲染 `pagerWindow(page, pageCount)`（`'…'` 渲染为不可点 span）。

- [ ] **Step 1: 写失败测试**——`PaginatedTable.test.tsx` 追加：`server={{page:5,pageSize:20,total:250,...}}` 渲染 10 行输入时显示「共 250 条」、页码含 1/4/5/6/25 与省略号、不含 2；点击「第 6 页」回调 `onPageChange(6)`；rows 变化不再切片（传入 10 行渲染 10 个 `<tr>` 数据行）。先 FAIL。
- [ ] **Step 2: 实现**——按契约改三文件；实现 `serverPaginationState` 私有适配器把 `ServerPagination` 折算成 `Pager` 消费的形态。
- [ ] **Step 3: 测试通过**——Run: `npx vitest run src/pagination/PaginatedTable.test.tsx && npm run typecheck`。Expected: 新旧全 PASS。
- [ ] **Step 4: Commit**——`git commit -am "feat: 通用分页器支持服务端分页受控形态"`。

### Task 7: 台账页五子视图接线

**Files:**
- Modify: `web/console/src/pages/ledger/LedgerPage.tsx`、`web/console/src/api/NotReady.tsx`（若加块级占位组件则放这里并在 barrel 导出）
- Test: Create `web/console/src/pages/ledger/LedgerPage.live.test.tsx`

**Interfaces:**
- Consumes: Task 5 `useDataset/loadAttempts/loadModelUsage/loadIdentityUsage/loadReconciliation`、Task 6 `server` 分页、Task 3 行类型。
- Produces:
  - 块级占位组件 `export function MissingDataSource(props: { title: string; reason: string })`——`data-testid="missing-data"`，含标题、原因与「台账 API 未提供该数据源」说明；与页面级 `NotReadyPlaceholder` 区分。
  - 「上游请求台账」：本地状态 `range('all'|'today'|'week'|'month')/channel/caller(pageSize 20/page)`；`from/to` 由 range 换算（当天 00:00 / 本周一 00:00 / 本月 1 日 00:00，本地时区 ISO；all 不传）；caller 为受控 input（精确匹配，空=不过滤）；表格用 `server` 分页；行渲染：通道一 token 列显示「—」、合计列 channel1 显示「1 次」；导出 CSV 按钮保留不接线。
  - 「按模型」：`loadModelUsage({page:1,pageSize:100})` 一次取回全部分组，`sharePct = totalTokens / sum(totalTokens) * 100`（BigInt 计算）客户端算；「按接入方分布」卡换成 `<MissingDataSource title="按接入方分布" reason="台账 API 没有按 caller_id 分组的聚合端点" />`；折美元列显示「—」。
  - 「按坐席身份」：`loadIdentityUsage({})`（服务端缺省近 7 天）；列=身份/账种/窗口/模型/尝试数/成功/查询次数/429/403/token 合计；浏览器内翻页（普通 `PaginatedTable`）；折美元/占周上限/在岗时长/退出原因四列保留，单元格渲染「—」（spec 场景要求，不删列）。
  - 「坐席额度核对」：两表分别 `loadReconciliation({reportType:'quota_diff'|'aggregate_check',...})`，列按 proposal 行为变化 4/5 条（额度差异：身份/账种/模型/窗口/平台值/官方值/差额/状态；聚合核对：窗口/通道/模型/平台请求/官方请求/平台成功/官方成功/状态）；`server` 分页。
  - 「坐席额度系数」子视图整块换成 `<MissingDataSource title="坐席额度系数" reason="折算系数来自定价来源，台账 API 不提供" />`。
  - 各子视图独立 loading/error 态：`DatasetState.status==='error' && cause==='auth'` 渲染提示并触发凭证重新输入流程（复用现有 App 级凭证输入对 401 的响应），`cause==='request'` 渲染 `reason` 文案。

- [ ] **Step 1: 写失败测试**——`LedgerPage.live.test.tsx`：`setAdminToken(ADMIN_TOKEN)` + `installFakeLedgerApi()` + `vi.stubEnv('VITE_API_MODE','live')` 渲染 `<LedgerPage view="turns" .../>`（PageProps 按 `SubviewNav.tsx` 现有签名）；断言：seed 行出现在表格、切到「本周」后请求带 `from` 参数（`requestsTo` 查询）、翻到第 2 页发起新请求且 `page=2`、`view="pricing"` 显示 `data-testid="missing-data"`、`view="bymodel"` 显示空态卡而非接入方表。mock 模式同断言走 fixtures（stubEnv `'mock'`，同构验证）。先 FAIL。
- [ ] **Step 2: 实现**——按 Produces 改 LedgerPage 与占位组件。
- [ ] **Step 3: 测试通过**——Run: `npx vitest run src/pages/ledger/ && npm run typecheck`。Expected: PASS。
- [ ] **Step 4: Commit**——`git commit -am "feat: 台账页五子视图接台账 API 数据集"`。

### Task 8: 请求监控页接线 + live 开关与既有测试更新

**Files:**
- Modify: `web/console/src/pages/requests/RequestsPage.tsx`、`web/console/src/api/live.ts`、`web/console/src/App.test.tsx`、`web/console/src/api/live.test.ts`
- Test: Create `web/console/src/pages/requests/RequestsPage.live.test.tsx`

**Interfaces:**
- Consumes: Task 5 `loadRequestAttempts/useDataset`、Task 6 server 分页。
- Produces:
  - RequestsPage：列表一次尝试一行（`AttemptRow`），列=时间/关联 ID(按钮)/接入方/模型/身份/尝试号/结果徽标/失败分类(含 actionNote 说明)/首分片/总耗时；状态筛选 `all|success|failed|started` 四 chip 不带计数；「实时流」改 `<button>刷新</button>`（触发 `reloadKey++` 进 useDataset deps）；点击关联 ID 设 `drillCorrelationId`，查询追加 `correlationId` 过滤，详情区展示该 correlation 全部尝试（尝试数、涉及身份链、最终结果=最后一行 status）；「打分与候选明细」保留现有占位文案。
  - `live.ts`：`LIVE_READY_PAGES = ['callers','ledger','requests']`；`NOT_READY_REASONS` 删除 ledger/requests 两条；`liveLoad` 裁定：`NOT_READY_REASONS` 命中的页键照旧抛 `BackendNotReadyError`；`'callers'` 走 `loadLiveCallers`；其余已接线页键（ledger/requests 已改为数据集取数，无整页加载语义）抛 `AdminProtocolError('页面 ${key} 使用数据集取数，不经由 liveLoad')`——互补校验不变：`notReady ∪ ready = TABS`，`live.test.ts` 只改 ready 集合断言与 reject 页清单（8 页减为 6 页），并对 `liveLoad('ledger')` 断言 rejects `AdminProtocolError`。
  - `App.test.tsx`：74 行 `liveLoad('ledger')` 断言改为 `rejects.toMatchObject({ name: 'AdminProtocolError' })`；「mock 全页可用」用例中台账/请求监控两页探测词保持（mock fixtures 仍驱动渲染）。

- [ ] **Step 1: 写失败测试**——`RequestsPage.live.test.tsx`：live+fake 下渲染，断言列表一次尝试一行（两条同 correlation 的 seed 渲染两行）、`status:'started'` 的 seed 行渲染「进行中」徽标而非崩溃（Review Focus 3）、点「失败」chip 后请求带 `status=failed`、点关联 ID 后请求带 `correlation_id` 且详情区出现「2 次尝试」、点「刷新」重新发请求（requests 计数 +1）。先 FAIL。
- [ ] **Step 2: 实现**——按 Produces 改页面与 live.ts；更新 `live.test.ts` 三处断言（ready 集合、互补校验、八页改六页 reject）与 `App.test.tsx` 对应行。
- [ ] **Step 3: 全量回归**——Run: `npx vitest run && npm run typecheck && npm run build`。Expected: vitest 全 PASS、typecheck 0 error、build 成功。
- [ ] **Step 4: Commit**——`git commit -am "feat: 请求监控页接台账 API 并登记三页 live 就绪"`。

### Task 9: 收尾验证

- [ ] **Step 1: 三门全绿**——在 `web/console/` 下 Run: `npm run typecheck && npx vitest run && npm run build`，输出重定向到文件后单独取退出码（`echo $?`），Expected: 三者退出码均 0。
- [ ] **Step 2: OpenSpec 校验**——在 worktree 根 Run: `npx openspec validate add-console-ledger-live --strict`。Expected: `Change 'add-console-ledger-live' is valid`，退出码 0。
- [ ] **Step 3: 遗留核对**——对照 proposal「遗留项」11 条与 specs 场景逐条确认已实现或已登记；发现偏差回改对应任务，不新增范围。
- [ ] **Step 4: 汇报材料**——整理提交清单（`git log --oneline master..HEAD`）、测试数字、遗留项，供 /opsx:verify 与最终汇报使用。
