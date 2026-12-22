# Seat Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 落地 OpenSpec change `add-seat-ledger`：台账写入 SDK（`shared/ledger-client/`）、`seat_ledger` PostgreSQL schema 与迁移、只读查询 HTTP API（`services/seat-ledger/`）、官方额度快照与对账，共 13 个 tasks.md 条目（跳过 5.1 控制台接线）。

**Architecture:** 写入端为独立 workspace SDK `@jupiter/ledger-client`：进程内持有界队列，批量把 contracts `LedgerEvent` upsert 进 `seat_ledger.attempts`，并在同一事务内重算受影响分组的聚合表，保证重复投递不重复累加。查询端为独立 Fastify 服务 `services/seat-ledger`：分页明细、按模型/身份聚合、快照与对账报告，admin/ops 凭证恒定时间校验。两包都以相对路径 `file:` 依赖 `@jupiter/contracts`，`seat_ledger` schema 固定 `search_path`，不访问 `seat_control` 与 New API 表。

**Tech Stack:** Node.js 22、TypeScript、Fastify、pg、node-pg-migrate、prom-client、Vitest。

**Spec:** `openspec/changes/add-seat-ledger/specs/seat-ledger/spec.md`、`openspec/changes/add-seat-ledger/design.md`、契约 `shared/contracts/src/ledger-event.ts`、`correlation.ts`、`metrics.ts`。

## Global Constraints

- 工作目录：worktree `/Users/kaixin/00.github-private/Jupiter/.worktrees/add-seat-ledger`，所有命令先 `cd` 进该目录。
- 禁止修改：`services/seat-router/`、`web/console/`、`pocs/`、根 `package.json` 与根 `package-lock.json`、`.superpowers/`。
- 不接入根 workspaces：`shared/ledger-client/` 与 `services/seat-ledger/` 各自维护独立 `package.json` 与 `package-lock.json`；contracts 以相对路径 `file:` 依赖（ledger-client 用 `file:../contracts`，seat-ledger 用 `file:../../shared/contracts` 与 `file:../../shared/ledger-client`）。
- 消费 contracts 前先构建：`cd shared/contracts && npm install --prefer-offline && npm run build`（产物 `dist/` 已 gitignore）。
- schema 固定 `seat_ledger`；每个物理连接 `SET search_path TO seat_ledger`；绝不读写 `seat_control` 与 New API 的 public 表。迁移记账表 `pgmigrations` 也落 `seat_ledger`。
- 台账禁存字段：`employee_email`、`new_api_token`、`prompt_text`、`employee_amount`（contracts `FORBIDDEN_LEDGER_FIELDS`）；错误与校验日志只允许出现字段名路径，禁止回显字段值。
- 台账事件 schema 是 contracts `ledgerEventSchema`（strict，未知键一律拒绝）；本计划不新增、不修改 contracts 任何文件。
- 指标名遵循 contracts `METRIC_NAME_PATTERN`（`jupiter_` 前缀全小写 snake_case，计数器 `_total`、直方图 `_ms`）：`jupiter_ledger_write_success_total`、`jupiter_ledger_write_failures_total`、`jupiter_ledger_write_dropped_total`、`jupiter_ledger_hung_attempts`、`jupiter_ledger_query_duration_ms`、`jupiter_ledger_reconciliation_diffs_total`。这些条目尚不在 contracts `METRIC_CATALOG` 注册表中，登记走后续 contracts change（记入 verification-report）。
- 真实外部调用（New API、Google）禁止；集成测试只用本地 Docker PostgreSQL（compose 项目名 `jupiter-ledger`，端口 `5433`，库名 `seat_ledger`，凭据 postgres/postgres）。
- Docker 未运行时先启动 Docker Desktop 并等待 `docker info` 成功再跑集成测试。
- 每个任务小步提交到 `add-seat-ledger` 分支；commit message 标题一行一件事，细节放正文分点。
- 不合并 master、不推送、不删除 worktree。

## Review Focus

- 台账写入失败不得中断模型流：数据库故障注入下调用方调用必须立即返回，事件留在队列或按策略丢弃并计数，恢复后继续写入。由 Task 5（writer 故障注入）测试覆盖。
- 重复投递不产生重复账：同一 attempt_id 结束事件重复、同一 `(correlation_id, attempt_no)` 冲突、快照重复导入，三种场景聚合值都必须不增。由 Task 6、Task 11 测试覆盖。
- 聚合永远从 attempts 重算而非增量累加：聚合与明细在任意写序列后一致。由 Task 6、Task 7 集成测试覆盖。
- 鉴权边界：无 token 401、ops 打 admin 专属端点 403、caller key（`sk-seat-` 前缀）403；写端点（快照导入、对账触发、New API 导入）仅 admin。由 Task 9 测试覆盖。
- schema 隔离：连接只能看到 `seat_ledger`，访问 `seat_control.callers` 必须报错；ready 随数据库故障翻转。由 Task 4 测试覆盖。
- 响应与日志脱敏：任何 API 响应、错误消息、日志不得出现禁存字段值；校验错误只含字段路径。由 Task 2、Task 10 测试覆盖。

---

### Task 1: 工程骨架与 contracts 构建（tasks 1.1）

**Files:**
- Create: `shared/ledger-client/package.json`、`tsconfig.json`、`src/index.ts`（空出口）
- Create: `services/seat-ledger/package.json`、`tsconfig.json`、`vitest.config.ts`、`vitest.integration.config.ts`、`compose.yaml`、`src/index.ts`（空出口）、`src/app.ts`（`/health/live`）

**Interfaces:**
- Produces: 包名 `@jupiter/ledger-client`（main `./dist/index.js`）与 `seat-ledger`，两包 `npm run typecheck`、`npm test` 可执行。
- Produces: `compose.yaml` 起项目名 `jupiter-ledger` 的 postgres:16（端口 `5433:5432`，库 `seat_ledger`）。

- [ ] **Step 1: 构建 contracts**

```bash
cd shared/contracts && npm install --prefer-offline && npm run build
```

Expected: 生成 `dist/index.js` 与 `dist/index.d.ts`，无报错。

- [ ] **Step 2: 创建 `shared/ledger-client/` 骨架**

`package.json`：`"@jupiter/ledger-client": "0.1.0"`，`type: module`，engines node `>=22.13.0 <23`，scripts `test`/`typecheck`/`build`，dependencies `@jupiter/contracts: file:../contracts`、`pg: ^8.23.1`，devDependencies `typescript: ^7.1.2`、`vitest: ^5.1.2`、`@types/node: ^22.20.8`、`@types/pg: ^8.23.1`。`tsconfig.json` 复制 `shared/contracts/tsconfig.json`（module NodeNext、strict、outDir dist）。`src/index.ts` 先导出空对象占位。

- [ ] **Step 3: 创建 `services/seat-ledger/` 骨架**

`package.json` 依赖：`fastify: ^5.12.10`、`pg: ^8.23.1`、`node-pg-migrate: ^9.0.1`、`prom-client: ^15.3.2`、`@jupiter/contracts: file:../../shared/contracts`、`@jupiter/ledger-client: file:../../shared/ledger-client`；scripts 增加 `migrate: node-pg-migrate -m migrations up --migrations-schema seat_ledger --create-migrations-schema`、`test:integration`。`compose.yaml`：

```yaml
name: jupiter-ledger
services:
  postgres:
    image: postgres:16
    container_name: jupiter-ledger-postgres
    environment:
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: seat_ledger
    ports:
      - '5433:5432'
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U postgres -d seat_ledger']
      interval: 5s
      timeout: 3s
      retries: 20
```

`src/app.ts`：`buildApp(): FastifyInstance` 挂 `GET /health/live` 返回 `{ status: 'ok' }`（对齐 seat-router 形态，不带数据库依赖）。

- [ ] **Step 4: 安装依赖并验证**

```bash
cd shared/ledger-client && npm install --prefer-offline && npm run typecheck && npm test
cd ../../services/seat-ledger && npm install --prefer-offline && npm run typecheck && npm test
```

Expected: 两个包各自生成 `package-lock.json`，typecheck 与空测试通过。

- [ ] **Step 5: Commit**

```bash
git add shared/ledger-client services/seat-ledger
git commit -m "feat: 台账 SDK 与服务工程骨架"
```

### Task 2: 事件构造、attempt_id 生成与校验（tasks 2.1）

**Files:**
- Create: `shared/ledger-client/src/events.ts`
- Test: `shared/ledger-client/test/unit/events.test.ts`

**Interfaces:**
- Consumes: contracts `ledgerEventSchema`、`LedgerEvent`、`channel1LedgerEventSchema`、`channel2LedgerEventSchema`、`attemptIdSchema`、`correlationIdSchema`、`ATTEMPT_ID_PREFIX`、`FORBIDDEN_LEDGER_FIELDS`。
- Produces:
  - `generateAttemptId(): string` — 形如 `att_<uuid>`，匹配 contracts `ATTEMPT_ID_PATTERN`。
  - `interface StartAttemptInput { channel: 'channel1' | 'channel2'; caller_id: string; correlation_id: string; new_api_request_id?: string; model: string; identity_id: string; scope: string; pod: string | null; slot: number | null; internal_session_id: string; switched_identity: boolean; attempt_no: number; received_at?: string; started_at?: string | null; window_reset_at?: string | null; }`
  - `interface StartRecord extends StartAttemptInput { attempt_id: string; received_at: string; }`（received_at 缺省补 `new Date().toISOString()`）
  - `buildStartRecord(input: StartAttemptInput): StartRecord` — 用 contracts schema 校验 correlation_id / new_api_request_id；非法抛 `LedgerValidationError`。
  - `validateEndEvent(event: unknown): LedgerEvent` — `ledgerEventSchema.parse`；`attempt_id` 缺失时生成并回填。
  - `class LedgerValidationError extends Error { issues: string[] }` — `message` 为 `ledger event validation failed`，`issues` 只含 zod issue 的字段路径（如 `correlation.caller_id`），绝不含字段值。

- [ ] **Step 1: 写失败测试 `test/unit/events.test.ts`**

用例：
1. `generateAttemptId()` 匹配 `ATTEMPT_ID_PATTERN` 且两次调用不同。
2. `buildStartRecord` 合法输入返回含 `attempt_id` 的 StartRecord；显式传 `attempt_id` 之外的未知键抛 `LedgerValidationError`。
3. `validateEndEvent` 用一条合法 channel2 事件（含六 token 字段 + quotatype）通过且原样返回；channel1 事件（`query_count: 1`）通过。
4. 篡改 `usage.total_tokens` 为负数 → 抛 `LedgerValidationError`；`issues` 含字段路径且 `message` 与 `issues` 都不含具体数值。
5. 对四条 `FORBIDDEN_LEDGER_FIELDS` 逐项：向事件对象追加该键 → 校验拒绝（strict 拒绝未知键），`issues`/`message` 不含键值。
6. `validateEndEvent` 事件缺 `attempt_id` 时回填合法 `att_` 值；显式传入非法 attempt_id（如 `att_x`）被拒。

- [ ] **Step 2: 运行确认失败**

Run: `cd shared/ledger-client && npm test`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/events.ts`**

实现上述导出。路径提取用 zod `error.issues` 的 `path` join 成 `.` 路径；不读取 `issue.message` 之外的内容拼进字符串，禁止把 `received`/`input` 值放进任何错误文本。

- [ ] **Step 4: 运行确认通过**

Run: `cd shared/ledger-client && npm test && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add shared/ledger-client/src/events.ts shared/ledger-client/test/unit/events.test.ts
git commit -m "feat: 台账事件构造与 contracts 校验"
```

### Task 3: 连接池与有界队列（tasks 2.2 前半、1.3 复用件）

**Files:**
- Create: `shared/ledger-client/src/db.ts`、`shared/ledger-client/src/queue.ts`
- Test: `shared/ledger-client/test/unit/queue.test.ts`

**Interfaces:**
- Produces:
  - `LEDGER_SCHEMA = 'seat_ledger'`（常量）。
  - `createLedgerPool(databaseUrl: string, overrides?: { max?: number }): Pool` — onConnect 执行 `SET search_path TO seat_ledger`。
  - `interface QueueItem { kind: 'start' | 'end'; record: StartRecord | LedgerEvent; }`
  - `class BoundedQueue { constructor(capacity: number); push(item: QueueItem, onEvicted?: (item: QueueItem) => void): void; drain(max: number): QueueItem[]; restore(items: QueueItem[]): void; get size(): number; }` — 满时驱逐最旧的 `end` 项；队列里只有 `start` 项时驱逐最旧 `start` 项；被驱逐项经 `onEvicted` 回调计数。`push` 同步返回、永不阻塞、永不抛错。

- [ ] **Step 1: 写失败测试 `test/unit/queue.test.ts`**

用例：
1. 容量 3，push 3 个 start 后第 4 个 push（end）→ 驱逐最旧 start，size 仍 3，`onEvicted` 收到该 start 项。
2. 队列含 [start1, end1, end2]，push end3 → 驱逐 end1（不是 start1）。
3. `drain(2)` 取走最旧 2 项且剩余保持顺序；`restore` 把失败批次放回队头且顺序不变。
4. push 一万个不抛错不阻塞（容量 100，同步循环）。

- [ ] **Step 2: 运行确认失败**

Run: `cd shared/ledger-client && npm test`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/db.ts` 与 `src/queue.ts`**

queue 用数组 + `splice`/`unshift` 实现（容量 ≤ 1 万，性能足够）；db.ts 仿 `services/seat-router/src/db/client.ts` 的 onConnect 写法但 schema 换 `seat_ledger`。

- [ ] **Step 4: 运行确认通过**

Run: `cd shared/ledger-client && npm test && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add shared/ledger-client/src/db.ts shared/ledger-client/src/queue.ts shared/ledger-client/test/unit/queue.test.ts
git commit -m "feat: 台账连接池与有界写入队列"
```

### Task 4: seat_ledger 迁移与服务连接池（tasks 1.2、1.3）

**Files:**
- Create: `services/seat-ledger/migrations/20261222120000_init_ledger_schema.js`
- Create: `services/seat-ledger/src/db/client.ts`、`services/seat-ledger/src/db/migrate.ts`
- Test: `services/seat-ledger/test/integration/support.ts`、`services/seat-ledger/test/integration/migrations.test.ts`、`services/seat-ledger/test/integration/isolation.test.ts`

**Interfaces:**
- Consumes: Task 3 `LEDGER_SCHEMA`、`createLedgerPool`（seat-ledger 侧做薄封装并补迁移状态检查）。
- Produces:
  - 迁移创建五张表（全部落 `seat_ledger`）：
    - `attempts`：`attempt_id text PK`；`correlation_id text NOT NULL`、`new_api_request_id text NULL`、`caller_id text NOT NULL`、`model text NOT NULL`、`channel text NOT NULL CHECK (channel IN ('channel1','channel2'))`、`identity_id text NOT NULL`、`scope text NOT NULL`、`pod text NULL`、`slot integer NULL`、`internal_session_id text NOT NULL`、`status text NOT NULL DEFAULT 'started' CHECK (status IN ('started','success','failed'))`、`error_class text NULL`、`switched_identity boolean NOT NULL DEFAULT false`、`attempt_no integer NOT NULL CHECK (attempt_no > 0)`、`first_chunk_ms integer NULL`、`total_ms integer NULL`、`query_count integer NULL CHECK (query_count = 1)`、`prompt_tokens/candidates_tokens/thoughts_tokens/cached_tokens/total_tokens bigint NULL`、`quotatype text NULL`、`received_at timestamptz NOT NULL`、`started_at timestamptz NULL`、`finished_at timestamptz NULL`、`window_reset_at timestamptz NULL`、`created_at timestamptz NOT NULL DEFAULT now()`；`UNIQUE (correlation_id, attempt_no)`；索引 `(caller_id, finished_at)`、`(identity_id, finished_at)`、`(model, finished_at)`、`partial index (status = 'started')`。
    - `identity_usage_daily`：PK `(identity_id, ledger_kind, window_start, model)`；`ledger_kind CHECK (ledger_kind IN ('daily','functional'))`；计数列 `attempts_count integer NOT NULL DEFAULT 0`、`success_count`、`failed_count`、`query_count`（integer，均 DEFAULT 0）、`status_429_count`、`status_403_count`；token 列 `prompt_tokens/candidates_tokens/thoughts_tokens/cached_tokens/total_tokens bigint NOT NULL DEFAULT 0`；`last_used_at timestamptz NULL`、`updated_at timestamptz NOT NULL DEFAULT now()`。
    - `identity_usage_weekly`：同上但 `ledger_kind CHECK (ledger_kind = 'weekly')`。
    - `usage_snapshots`：`snapshot_id uuid PK DEFAULT gen_random_uuid()`；`identity_id text NOT NULL`、`scope text NOT NULL`、`ledger_kind text NOT NULL CHECK (ledger_kind IN ('daily','weekly','functional'))`、`bucket_type text NOT NULL`（原始桶类型）、`window_start timestamptz NULL`、`reset_time timestamptz NULL`（官方给不出时为 NULL，即 CD 兜底情形）、`used_queries bigint NULL`、`used_tokens bigint NULL`、`payload jsonb NOT NULL`（官方原始结构，允许无禁存字段之外的任意官方字段）、`collected_at timestamptz NOT NULL`、`created_at`；`UNIQUE (identity_id, ledger_kind, collected_at)`。
    - `reconciliation_reports`：`report_id uuid PK DEFAULT gen_random_uuid()`；`report_type text NOT NULL CHECK (report_type IN ('quota_diff','aggregate_check'))`、`identity_id text NULL`、`ledger_kind text NULL`、`channel text NULL`、`model text NULL`、`window_start timestamptz NOT NULL`、`window_end timestamptz NOT NULL`、`platform_value bigint NULL`、`official_value bigint NULL`、`diff_value bigint NULL`、`threshold_pct numeric NOT NULL DEFAULT 5`、`platform_requests bigint NULL`、`official_requests bigint NULL`、`platform_successes bigint NULL`、`official_successes bigint NULL`、`status text NOT NULL CHECK (status IN ('flagged','ok','aggregate_only'))`、`note text NULL`、`created_at`；索引 `(window_start, channel, model)`。
  - `runMigrations(databaseUrl: string): Promise<string[]>`（幂等，重复执行返回空数组）；`getMigrationStatus(pool): Promise<{ applied: string[]; pending: string[] }>`；`createDb(config): Promise<Pool>`（连通验证 + search_path）；`closeDb(pool)`。
  - 集成测试支撑：`integrationDatabaseUrl()`（强制显式 `DATABASE_URL`，默认提示 `postgres://postgres:postgres@localhost:5433/seat_ledger`）、`createAdminClient()`、`dropLedgerSchema()`、`truncateLedgerTables()`。

- [ ] **Step 1: 写失败测试 `test/integration/migrations.test.ts`**

用例（需 `docker compose -f services/seat-ledger/compose.yaml up -d` 且 `DATABASE_URL=postgres://postgres:postgres@localhost:5433/seat_ledger`）：
1. 空库执行 `runMigrations` → 返回含迁移名；五张表与 `pgmigrations` 都在 `seat_ledger`（查 `information_schema.tables`）。
2. 再执行一次 → 返回空数组，表不重复建。
3. `getMigrationStatus` pending 为空。
4. 迁移记账表不在 public（`SELECT count(*) FROM information_schema.tables WHERE table_schema='public'` 为 0，排除系统对象判断按业务表名）。

- [ ] **Step 2: 写失败测试 `test/integration/isolation.test.ts`**

用例：
1. 经 `createLedgerPool` 连接执行 `SELECT * FROM seat_control.callers` → 必须报错（42P01 或 schema 不存在），证明无法访问 seat-router 表。前置：用 admin client 先建 `seat_control.callers` 假表再断言；测试结束 DROP SCHEMA seat_control CASCADE。
2. `createDb` 后 `SELECT current_setting('search_path')` 含 `seat_ledger`。
3. 停库（`docker stop jupiter-ledger-postgres`）→ ready 语义函数 `checkReady(pool)` 返回不可用；起库（`docker start`）后恢复可用（本测试用函数级断言，HTTP 层在 Task 10）。

- [ ] **Step 3: 运行确认失败**

Run: `cd services/seat-ledger && DATABASE_URL=postgres://postgres:postgres@localhost:5433/seat_ledger npm run test:integration`
Expected: FAIL（迁移与模块不存在）。

- [ ] **Step 4: 实现迁移与 db 模块**

迁移文件仿 `services/seat-router/migrations/20261222000000_init_platform_schema.js`：只写 up，`pgm.createSchema(SCHEMA, { ifNotExists: true })`，所有表 `{ schema: SCHEMA, name }` 显式限定。`db/migrate.ts` 仿 seat-router 同名文件：`runner({ migrationsTable: 'pgmigrations', migrationsSchema: 'seat_ledger', createMigrationsSchema: true })`。`db/client.ts` 导出 `createDb`/`getMigrationStatus`/`closeDb`/`checkReady`（`checkReady = SELECT 1` 成功且迁移 pending 为空）。

- [ ] **Step 5: 运行确认通过**

Run: `cd services/seat-ledger && DATABASE_URL=... npm run test:integration && npm run typecheck`
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add services/seat-ledger/migrations services/seat-ledger/src/db services/seat-ledger/test
git commit -m "feat: seat_ledger schema 迁移与隔离性连接池"
```

### Task 5: LedgerClient 批量写入、退避与丢弃计数（tasks 2.2）

**Files:**
- Create: `shared/ledger-client/src/writer.ts`
- Test: `shared/ledger-client/test/unit/writer.test.ts`、`shared/ledger-client/test/integration/writer.test.ts`

**Interfaces:**
- Consumes: Task 2 events、Task 3 queue/pool、contracts `LedgerEvent`。
- Produces:
  - `interface LedgerClientOptions { capacity?: number; batchSize?: number; flushIntervalMs?: number; maxRetries?: number; baseBackoffMs?: number; onDropped?: (kind: 'start' | 'end') => void; onError?: (err: unknown) => void; }`
  - `class LedgerClient { constructor(pool: Pool, options?: LedgerClientOptions); startAttempt(input: StartAttemptInput): StartRecord; completeAttempt(event: unknown): void; flush(): Promise<void>; getCounters(): { writeSuccess: number; writeFailure: number; writeDropped: number; hungAttempts: number }; close(): Promise<void>; }`
  - `startAttempt`/`completeAttempt` 同步入队立即返回；`completeAttempt` 校验失败抛 `LedgerValidationError`，其余情况绝不抛错。
  - `flush()` 单事务：批量 upsert attempts + 重算受影响聚合分组（Task 6 实现聚合 SQL，本任务先落骨架调用点，聚合函数缺省为 no-op 注入 `recomputeAggregates?: (client, keys) => Promise<void>`）。失败时按 `baseBackoffMs * 2^n`（上限 5s）安排重试，批次经 `restore` 放回队头；超过 `maxRetries`（默认 5）失败批次按丢弃策略驱逐最旧 end 项并计 `writeDropped`。
  - `close()`：停 flush 定时器、尽力 flush 一次（失败不抛）、保留计数。

- [ ] **Step 1: 写失败单元测试（fake pool + fake timers）**

`test/unit/writer.test.ts` 用例：
1. `startAttempt` 立即返回含 `attempt_id` 的 StartRecord，不等 flush。
2. `completeAttempt` 合法事件入队、非法事件抛 `LedgerValidationError` 且不进队列。
3. fake pool（记录 SQL、可编程 resolve/reject）：flush 成功 → `writeSuccess` 按批行数增加。
4. pool reject 两次后成功 → 批次重试且不丢行，`writeFailure` 增 2，最终 `writeSuccess` 增 1 次。
5. 队列溢出 → `onDropped('end')` 触发、`writeDropped` 增加、调用方 push 仍同步返回（不阻塞、不抛错）。

- [ ] **Step 2: 写失败集成测试（真实 PostgreSQL）**

`test/integration/writer.test.ts` 用例（前置 migrations，`truncateLedgerTables`）：
1. start + end 全链路：`attempts` 出现 status `success` 行，结果/用量/时间字段与事件一致。
2. 数据库停机时连发 50 个事件：所有调用同步返回；起库后 flush 恢复写入（恢复后新事件可继续写）。
3. 溢出丢弃：容量设 4，快速压入 20 个 end → `writeDropped` > 0 且 `attempts` 行数 ≤ 4 + 已 flush 数。

- [ ] **Step 3: 运行确认失败**

Run: `cd shared/ledger-client && npm test`（unit）与集成命令
Expected: FAIL。

- [ ] **Step 4: 实现 `src/writer.ts`**

SQL 在 Task 6 前先落最小版本（已按 Ruling-10 修正）：start 行 `INSERT ... ON CONFLICT (correlation_id, attempt_no) DO NOTHING`；end 行 `INSERT ... ON CONFLICT (correlation_id, attempt_no) DO UPDATE SET status/error_class/first_chunk_ms/total_ms/query_count/token 列/quotatype/finished_at/window_reset_at/started_at`。PostgreSQL 单条 INSERT 只允许一个 ON CONFLICT 子句（计划原稿的双子句写法实测 42601 语法错误），统一以 (correlation_id, attempt_no) 作唯一仲裁键：同 attempt_id 的重复投递必然携带同 (correlation_id, attempt_no)，两条仲裁路径都覆盖。批量用单条多 VALUES 语句。

- [ ] **Step 5: 运行确认通过**

Run: 两套测试 + typecheck
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add shared/ledger-client/src/writer.ts shared/ledger-client/test
git commit -m "feat: 台账批量写入、指数退避与队列丢弃计数"
```

### Task 6: 结束事件幂等 upsert 与唯一约束（tasks 2.3）

**Files:**
- Modify: `shared/ledger-client/src/writer.ts`（验证单仲裁键幂等语义）
- Test: `shared/ledger-client/test/integration/idempotency.test.ts`

**Interfaces:**
- Consumes: Task 5 writer。
- Produces: 幂等行为本身（无新导出）；测试固化三条不变量。

- [ ] **Step 1: 写失败集成测试 `test/integration/idempotency.test.ts`**

用例：
1. 同一 attempt_id 的 end 事件 flush 两次 → `attempts` 仍 1 行，token 列不变（update 覆盖，非累加）。
2. 两个不同 attempt_id、同 `(correlation_id, attempt_no=2)` 的 end 事件 → 仍 1 行（ON CONFLICT (correlation_id, attempt_no) 直接命中更新）。
3. start 后重复 start（同 attempt_id）→ 不报错、不覆盖 status（`DO NOTHING`）。
4. 换号场景：同 correlation_id 两条 end（attempt_no 1、2）→ 两行、`switched_identity` 按事件为真。

- [ ] **Step 2: 运行确认失败**

Run: 集成测试
Expected: 预期全部 PASS（Task 5 已落单仲裁键 upsert，Ruling-10）；若有用例 FAIL 属于回归，按失败诊断。

- [ ] **Step 3: 修 writer SQL 保证通过**

如 Step 1 诊断显示有用例 FAIL，按诊断修复 writer SQL（UPDATE 列集合保持与 Ruling-10 单仲裁键一致，不引入第二个 ON CONFLICT 子句）。

- [ ] **Step 4: 运行确认通过并全量回归**

Run: `cd shared/ledger-client && npm test && npm run test:integration && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add shared/ledger-client
git commit -m "feat: 结束事件幂等 upsert（单仲裁键固化）"
```

### Task 7: 聚合更新与查询（tasks 3.1）

**Files:**
- Create: `shared/ledger-client/src/aggregate.ts`
- Modify: `shared/ledger-client/src/writer.ts`（默认注入聚合重算）
- Test: `shared/ledger-client/test/unit/aggregate.test.ts`、`shared/ledger-client/test/integration/aggregate.test.ts`

**Interfaces:**
- Consumes: Task 4 表结构、Task 5 writer 事务。
- Produces:
  - `deriveLedgerKind(channel: 'channel1' | 'channel2', model: string): 'daily' | 'weekly'` — channel1→`daily`、channel2→`weekly`；`functional`（功能账）为聚合表保留维度，写入路径暂不产出（生图/视频口径接入时按 contracts 变更扩展，见 verification-report）。
  - `windowStartFor(kind, at: Date): Date` — daily=`date_trunc('day')`、weekly=`date_trunc('week')`（UTC）。
  - `recomputeAggregates(runner: QueryRunner, keys: AffectedKey[]): Promise<void>` — `interface AffectedKey { identity_id: string; ledger_kind: string; window_start: string; model: string }`；对每个 key `DELETE` 后 `INSERT ... SELECT` 从 attempts 重算：`attempts_count = count(*)`、`success_count = count(status='success')`、`failed_count = count(status='failed')`、`query_count = count(channel='channel1' AND status<>'started')`、token 五列 = `sum(... )`（NULL 不计）、`status_429_count = count(error_class='429')`、`status_403_count = count(error_class='403')`、`last_used_at = max(coalesce(finished_at, received_at))`。约定：上游适配器对 HTTP 状态拒绝传数字字符串作 error_class（如 `'429'`/`'403'`），代码注释写明。
  - `interface IdentityUsageFilter { identity_id?: string; kinds?: string[]; models?: string[]; since?: string; until?: string; }`
  - `queryIdentityUsage(runner: QueryRunner, filter: IdentityUsageFilter): Promise<IdentityUsageRow[]>` — daily+weekly 两表 UNION ALL，`ORDER BY window_start DESC`，行含全部计数列与 `window_start`、`ledger_kind`、`model`。

- [ ] **Step 1: 写失败单元测试（纯函数）**

`deriveLedgerKind` 两通道映射；`windowStartFor` 跨日/跨周边界（用固定 ISO 时间断言）。

- [ ] **Step 2: 写失败集成测试**

用例：
1. 写入 channel2 两条成功事件（不同 token）→ weekly 聚合 attempts_count=2、token 列为和、success_count=2。
2. channel1 两条 → daily 聚合 query_count=2，token 列全 0。
3. 重复投递同一 end 事件后再重算 → 计数不变（幂等）。
4. error_class `'429'` 事件 → status_429_count=1。
5. `queryIdentityUsage({identity_id, kinds:['daily','weekly']})` 返回两表行、按 window_start 降序；带 `since`（近 7 天）过滤生效。
6. start 未结束行计入 attempts_count 但不计 query_count/token。

- [ ] **Step 3: 运行确认失败 → 实现 → 确认通过**

writer 在 flush 事务内对受影响 key 调 `recomputeAggregates`（同事务，保证聚合与明细一致）。

- [ ] **Step 4: Commit**

```bash
git add shared/ledger-client
git commit -m "feat: 身份用量聚合重算与查询"
```

### Task 8: 悬挂尝试扫描（tasks 2.4）

**Files:**
- Create: `shared/ledger-client/src/hung.ts`
- Test: `shared/ledger-client/test/integration/hung.test.ts`

**Interfaces:**
- Consumes: Task 4 表结构。
- Produces:
  - `scanHungAttempts(runner: QueryRunner, options: { hungTimeoutMs: number; now?: Date; limit?: number }): Promise<HungAttempt[]>` — `interface HungAttempt { attempt_id: string; correlation_id: string; caller_id: string; identity_id: string; channel: string; received_at: Date; }` — 条件 `status='started' AND received_at < now() - interval`，只读不改 status（spec：不伪造成功结果）。
  - `HungScanner` 简易封装：`constructor(pool, { hungTimeoutMs, intervalMs, onScan })`；`start()/stop()`；每次扫描把悬挂数累加到回调（供服务层映射指标）。

- [ ] **Step 1: 写失败集成测试**

用例：
1. 只写 start，`received_at` 回拨 10 分钟，`hungTimeoutMs=60000` → 扫描返回该行，status 仍 `started`。
2. 正常 start+end 行不出现在结果。
3. `hungTimeoutMs` 内的新 start 不返回。
4. 扫描 100 次 `hungAttempts` 计数语义由回调验证（不重复累计同一行——每次扫描快照计数而非累计去重集，回调收到当次行数）。

- [ ] **Step 2: 运行确认失败 → 实现 → 确认通过**

- [ ] **Step 3: Commit**

```bash
git add shared/ledger-client/src/hung.ts shared/ledger-client/test/integration/hung.test.ts
git commit -m "feat: 悬挂尝试扫描"
```

### Task 9: 查询 API 路由与分页（tasks 3.2、3.3 前半）

**Files:**
- Create: `services/seat-ledger/src/errors.ts`、`services/seat-ledger/src/auth.ts`、`services/seat-ledger/src/pagination.ts`、`services/seat-ledger/src/routes/attempts.ts`、`services/seat-ledger/src/routes/aggregate.ts`
- Modify: `services/seat-ledger/src/app.ts`（buildApp 接受 `{ config, pool }` 依赖注入并挂路由）
- Test: `services/seat-ledger/test/integration/api.test.ts`、`services/seat-ledger/test/integration/auth.test.ts`

**Interfaces:**
- Consumes: Task 4 db、Task 7 `queryIdentityUsage`。
- Produces:
  - `loadConfig(env)`：必需 `DATABASE_URL`；`ADMIN_TOKENS`/`OPS_TOKENS` 至少一组（语义同 seat-router `config.ts`）；`PORT` 默认 3100；`HUNG_TIMEOUT_MS` 默认 300000；`HUNG_SCAN_INTERVAL_MS` 默认 30000；`RECONCILIATION_DIFF_THRESHOLD_PCT` 默认 5。缺项抛 `ConfigError`，message 只含变量名。
  - `authenticateAdmin(request, config): 'admin' | 'ops'` — `Authorization: Bearer <token>`；先算 token 的 SHA-256，再与每个配置 token 的 SHA-256 `timingSafeEqual`（32 字节定长）；命中 admin 集→`admin`，ops 集→`ops`；未命中抛 `AppError('admin_auth_required', 401)`；token 以 `sk-seat-` 开头抛 `AppError('admin_role_denied', 403)`（识别为 caller key 的凭证类型错误）。
  - `requireAdmin`/`requireAnyAdmin` 路由前置；ops 打 admin 专属端点抛 `AppError('admin_role_denied', 403)`。
  - 路由（全部 admin+ops 可读）：
    - `GET /ledger/v1/attempts?correlation_id=&caller_id=&identity_id=&model=&channel=&status=&from=&to=&page=&page_size=` → `{ items, total, page, page_size }`；SQL 全部参数化；`page_size` 默认 20、上限 100，超过上限返回 400（错误体 `{ error: { code: 'invalid_page_size', ... } }`）；`channel`/`status` 非法值 400；时间解析失败 400。
    - `GET /ledger/v1/attempts/:attemptId` → 单行白名单投影（含关联、坐席、结果、用量、时间五组字段）；不存在 404。
    - `GET /ledger/v1/aggregate/models?from=&to=&channel=&caller_id=&page=&page_size=` → 按模型聚合（请求数、成功数、token 和、query_count 和、429/403 数），分页同上。
    - `GET /ledger/v1/aggregate/identities?identity_id=&kinds=&since=&until=` → 透传 `queryIdentityUsage`，`since` 默认近 7 天。
  - `AppError` 仿 seat-router（`code`/`statusCode`/`type`）；错误响应体 `{ error: { message, code, request_id } }`；本服务 admin API 错误码为服务局部（`admin_auth_required`、`admin_role_denied`、`invalid_page_size`、`invalid_parameter`、`not_found`、`internal_error`），不占用 contracts 平台准入码。

- [ ] **Step 1: 写失败集成测试（先 migrations + 种子数据）**

`test/integration/support.ts` 增加 `seedAttempts(adminClient, rows)`。`api.test.ts` 用例：
1. 分页：种 25 行，`page_size=20` 返回 20 行 + `total=25`；`page=2` 返回 5 行。
2. `page_size=101` → 400 `invalid_page_size`；`channel=bad` → 400。
3. 过滤：correlation_id、identity_id、channel、status、from/to 各自命中与排空。
4. 详情：合法 attempt 返回五组字段且响应 JSON 序列化后不含 `employee_email`、`new_api_token`、`prompt_text`、`employee_amount` 任一字符串；不存在 id → 404。
5. `/aggregate/models` 与 `/aggregate/identities` 数值与种子一致（对照 Task 7 语义）。

`auth.test.ts` 用例：
1. 无 Authorization → 401 `admin_auth_required`。
2. 正确 admin token → 200；正确 ops token → 200（读端点）。
3. `sk-seat-` 形态 token → 403。
4. 错误 token → 401；响应不含任何配置 token 值。
5. 认证耗时对未知 token 与已知 token 稳定（粗粒度：多次均值差 < 50ms，防明显时序泄漏）。

- [ ] **Step 2: 运行确认失败 → 实现 → 确认通过**

Run: `cd services/seat-ledger && DATABASE_URL=... npm run test:integration && npm run typecheck`

- [ ] **Step 3: Commit**

```bash
git add services/seat-ledger/src services/seat-ledger/test
git commit -m "feat: 台账查询 API、分页上限与 admin/ops 鉴权"
```

### Task 10: 健康端点、指标与日志脱敏（tasks 3.3、3.4 后半）

**Files:**
- Create: `services/seat-ledger/src/metrics.ts`、`services/seat-ledger/src/routes/health.ts`
- Modify: `services/seat-ledger/src/app.ts`、`services/seat-ledger/src/server.ts`（启动HungScanner、prom-client 注册）
- Test: `services/seat-ledger/test/integration/health-metrics.test.ts`

**Interfaces:**
- Consumes: Task 4 `checkReady`、Task 5 counters、Task 8 HungScanner。
- Produces:
  - prom-client registry：`jupiter_ledger_write_success_total`（counter）、`jupiter_ledger_write_failures_total`（counter）、`jupiter_ledger_write_dropped_total`（counter）、`jupiter_ledger_hung_attempts`（gauge，当次扫描行数）、`jupiter_ledger_query_duration_ms`（histogram，label `route`）、`jupiter_ledger_reconciliation_diffs_total`（counter，label `report_type`）。名字断言匹配 contracts `METRIC_NAME_PATTERN`。
  - `GET /health/live` 恒 200；`GET /health/ready`：DB `SELECT 1` 失败或迁移 pending 非空 → 503 `{ status: 'unavailable' }`，恢复后 200。
  - `GET /metrics`：Prometheus 文本格式，包含上述指标名。
  - 日志脱敏：Fastify logger 关闭请求体/查询串回显；错误 handler 输出不含 `Authorization` 头与任何 token。
  - server 启动流程：`createDb` → 校验迁移状态（pending 非空打日志不阻断）→ 启 HungScanner 定时器 → `app.listen`；SIGTERM 时 `scanner.stop()` → `client.close()` → `closeDb(pool)`。

- [ ] **Step 1: 写失败集成测试**

用例：
1. 正常库：live 200、ready 200、`/metrics` 含六个指标名。
2. `docker stop` 数据库 → ready 503、live 仍 200；`docker start` 后 ready 200（恢复自动回 200）。
3. 迁移未跑的空库（drop schema 后新 pool）→ ready 503。
4. `/metrics` 文本不含任何 ADMIN_TOKENS/OPS_TOKENS 值；401 响应体与日志输出不含 token。
5. LedgerClient counters（writeDropped>0 场景）映射到 `/metrics` 对应行。

- [ ] **Step 2: 运行确认失败 → 实现 → 确认通过**

- [ ] **Step 3: Commit**

```bash
git add services/seat-ledger/src services/seat-ledger/test
git commit -m "feat: 台账健康端点、指标暴露与日志脱敏"
```

### Task 11: 快照写入与查询（tasks 4.1）

**Files:**
- Create: `services/seat-ledger/src/routes/snapshots.ts`
- Test: `services/seat-ledger/test/integration/snapshots.test.ts`

**Interfaces:**
- Consumes: Task 4 `usage_snapshots`、Task 9 auth/错误处理。
- Produces:
  - `POST /ledger/v1/snapshots`（仅 admin）：body `{ identity_id, scope, ledger_kind, bucket_type, collected_at, reset_time?, window_start?, used_queries?, used_tokens?, payload }`；zod 校验；`ON CONFLICT (identity_id, ledger_kind, collected_at) DO UPDATE` 幂等（重复提交不新增行，payload/reset_time 覆盖为最新提交值）；`payload` 拒绝含 `FORBIDDEN_LEDGER_FIELDS` 键的对象（400，消息不含键值）。
  - `GET /ledger/v1/snapshots?identity_id=&ledger_kind=&from=&to=&page=&page_size=`（admin+ops）：分页，按 `collected_at` 降序。

- [ ] **Step 1: 写失败集成测试**

用例：
1. 合法快照写入 201；GET 返回一致。
2. 同 `(identity_id, ledger_kind, collected_at)` 重复 POST → 仍 1 行，reset_time 更新为新值。
3. `reset_time` 缺省 → 存 NULL（CD 兜底情形）；显式带非 UTC 偏移的 ISO 串可存。
4. `payload` 含 `employee_email` → 400 且响应不含该键对应值。
5. ops token 可 GET；ops POST → 403。

- [ ] **Step 2: 运行确认失败 → 实现 → 确认通过**

- [ ] **Step 3: Commit**

```bash
git add services/seat-ledger/src/routes/snapshots.ts services/seat-ledger/test
git commit -m "feat: 官方额度快照写入与查询"
```

### Task 12: 对账报告与 New API 聚合导入（tasks 4.2、4.3）

**Files:**
- Create: `services/seat-ledger/src/reconciliation/quota-diff.ts`、`services/seat-ledger/src/reconciliation/aggregate-check.ts`、`services/seat-ledger/src/routes/reconciliation.ts`
- Test: `services/seat-ledger/test/integration/reconciliation.test.ts`

**Interfaces:**
- Consumes: Task 4 `reconciliation_reports`、Task 7 聚合、Task 11 快照。
- Produces:
  - `runQuotaDiff(runner, { windowStart, windowEnd, ledgerKind, thresholdPct }): Promise<QuotaDiffRow[]>` — 对窗口内每个 `(identity_id, ledger_kind, model)`：`platform_value` 取聚合（ledger_kind=daily→query_count、weekly→total_tokens、functional→query_count+total_tokens 双行），`official_value` 取同窗口最新 `usage_snapshots.used_queries/used_tokens`；两者都有且 `|diff| / max(official,1) * 100 > threshold` → 行 status `flagged`，否则 `ok`；official 缺失 → 不产出行（避免误报）。结果写入 `reconciliation_reports`（report_type `quota_diff`）并返回。不触碰任何身份状态数据（无该类写入语句）。
  - `runAggregateCheck(runner, { windowStart, windowEnd, channel?, model? }): Promise<AggregateCheckRow[]>` — 数据源为已导入的 New API 聚合行（Task 12 的导入表步骤直接写 `reconciliation_reports` 候选中间结果？否——见 Step 4 实现说明：导入行进新表 `newapi_import_batches`/简化为报告行直接生成）。平台侧取 attempts 按窗/通道/模型聚合的 `platform_requests`（attempts_count，含 started）与 `platform_successes`；与导入的 official 值比对，行 status 恒 `aggregate_only`（标注聚合核对，MUST NOT 宣称逐请求还原）；无 official 导入时不产出行。
  - `POST /ledger/v1/reconciliation/newapi-import`（仅 admin）：body `{ window_start, window_end, channel?, model?, requests, successes, source }`，zod 校验，`source` 记录导出来源（如 `log_export_csv`）；立即为该窗口生成 `aggregate_check` 报告行。不建立任何到 New API 的数据库或 HTTP 连接。
  - `POST /ledger/v1/reconciliation/run`（仅 admin）：body `{ kind: 'quota_diff', window_start, window_end, ledger_kind, threshold_pct? }`；执行并返回 `{ report_rows, flagged }`。
  - `GET /ledger/v1/reconciliation?from=&to=&report_type=&channel=&model=&status=&page=&page_size=`（admin+ops）：分页报告列表。
  - 指标联动：产出的 `flagged` 行数累加 `jupiter_ledger_reconciliation_diffs_total`。

- [ ] **Step 1: 写失败集成测试**

用例：
1. 额度差异：种平台聚合（写 attempts 产生）+ 官方快照（used_tokens 差 20%）→ run 后报告行 status `flagged`，diff 值正确；不修改 attempts/身份相关数据（断言 attempts 表行不变）。
2. 差异在阈值内 → `ok`。
3. 无官方快照 → 不产出 quota_diff 行。
4. 聚合核对：newapi-import 一条 `{requests: 100, successes: 90}`，平台同窗口 95/88 → 报告行 `aggregate_only`、四计数正确、note 含 `聚合核对`。
5. 无导入数据跑 aggregate_check → 0 行。
6. GET 分页与过滤生效。
7. flagged 计数反映在 `/metrics` 的 `jupiter_ledger_reconciliation_diffs_total`。
8. ops 调两个 POST → 403；caller key → 403。

- [ ] **Step 2: 运行确认失败 → 实现 → 确认通过**

Run: `cd services/seat-ledger && DATABASE_URL=... npm run test:integration && npm run typecheck`

- [ ] **Step 3: Commit**

```bash
git add services/seat-ledger/src services/seat-ledger/test
git commit -m "feat: 额度差异报告与 New API 聚合核对导入"
```

### Task 13: 文档、全量验证与收尾（tasks 5.2、5.3）

**Files:**
- Create: `services/seat-ledger/README.md`
- Modify: `shared/ledger-client/README.md`（简短使用说明）
- Modify: `openspec/changes/add-seat-ledger/tasks.md`（勾选 1.1–1.3、2.1–2.4、3.1–3.4、4.1–4.3、5.2、5.3；5.1 保持未勾）
- Create: `openspec/changes/add-seat-ledger/verification-report.md`

**Interfaces:**
- Consumes: 前 12 个任务全部产物。
- Produces: README（迁移、保留期、队列容量、对账数据导入、回滚步骤，命令带预期输出）、验证报告（场景追踪、跳过项、阻塞项）。

- [ ] **Step 1: 写 README**

`services/seat-ledger/README.md` 必含小节：启动依赖（compose 命令与预期输出）、迁移执行与校验（`npm run migrate` + `getMigrationStatus` 检查）、环境变量表（含默认值与语义）、保留期说明（部署配置决定，当前不自动清理，列出建议的清理 SQL 形态但不默认启用）、队列容量与丢弃语义、对账数据导入格式与示例、回滚步骤（服务停机顺序、schema 保留策略）、成功与失败判断。`shared/ledger-client/README.md`：生产方接入三步（建 pool、new LedgerClient、start/complete 调用约定）与故障语义。

- [ ] **Step 2: 全量验证**

```bash
cd shared/ledger-client && npm test && npm run test:integration && npm run typecheck
cd ../../services/seat-ledger && npm test && npm run test:integration && npm run typecheck
cd ../.. && npx openspec validate add-seat-ledger --strict
```

Expected: 全部 PASS；validate 输出 `Change 'add-seat-ledger' is valid`。

- [ ] **Step 3: 勾选 tasks.md 并写 verification-report.md**

场景追踪表覆盖 spec 全部 16 个 Scenario（含「一次请求换两个身份」「重复结束事件」「禁止字段」「数据库短暂不可用」「有开始无结束」「按近七天排序使用情况」「通道一聚合」「请求下钻」「分页上限」「额度差异」「无共同请求标识」「数据库故障」）。明确记录：跳过 5.1 及原因；指标名未入 `METRIC_CATALOG` 登记（待 contracts change）；`functional` 账种维度保留未产出；tasks/design 与实现的三处偏差决定（错误码局部集、快照 POST 端点、重算式聚合）。

- [ ] **Step 4: Commit**

```bash
git add services/seat-ledger/README.md shared/ledger-client/README.md openspec/changes/add-seat-ledger
git commit -m "docs: 台账使用文档与验证报告"
```

---

## Self-Review 结论

- **Spec 覆盖**：spec 6 个 Requirement 全部有任务落点——尝试台账记录（T2/T5/T6）、写入可靠性（T3/T5/T8）、身份用量聚合（T7）、查询 API（T9）、快照与对账（T11/T12）、健康与指标（T4/T10）。tasks.md 13 条一一对应。
- **类型一致性**：`StartRecord`/`QueueItem`/`LedgerClientOptions`/`AffectedKey`/`IdentityUsageRow`/`HungAttempt` 签名跨任务一致；`LEDGER_SCHEMA`、`createLedgerPool` 在 T3 定义、T4/T5 消费。
- **Review Focus 对应测试**：故障注入（T5 unit 4/5、T5 integration 2）、重复投递（T6 全部、T7 用例 3、T11 用例 2）、聚合一致性（T7）、鉴权（T9 auth.test）、隔离（T4 isolation.test）、脱敏（T2 用例 5、T9 用例 4、T10 用例 4、T11 用例 4）。
- **比例**：计划只锁接口签名、表结构、SQL 语义与用例断言，函数体留给实现者。
