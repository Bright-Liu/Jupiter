# add-seat-pool-scheduling 组 1（身份登记与状态存储）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付 add-seat-pool-scheduling tasks 1.1–1.3：身份表与策略配置表迁移、Redis 七态状态存储（contracts 键格式）、PG 持久标记与 Redis 短期状态的恢复/对账，全部带真实 PG/Redis 集成测试。

**Architecture:** 全部为 seat-router 内新增文件（`src/scheduling/` 模块 + 一个迁移 + 独立 compose）。PG 侧沿用 `seat_control` 固定 search_path 与既有 node-pg-migrate 流程；Redis 侧复用 contracts 的键构造函数（session-keys.ts）与七态枚举（identity-state.ts），部署层前缀 `seat:sched:` 整体外拼（contracts 明文允许）。并发租约采用与既有 admission 并发限制器相同的「HASH + field=服务端 UUID + value=过期毫秒」成熟形态，字段级过期回收天然满足「旧 Pod 过期租约释放不了新占用」。原子性优先用纯命令，需要多步原子处用 ioredis WATCH/MULTI 乐观锁，不新增 Lua 文件（避免动 Dockerfile 拷贝链）。

**Tech Stack:** TypeScript (NodeNext, strict)、pg、node-pg-migrate、ioredis、vitest（unit + integration 双配置）、@jupiter/contracts（只读消费）、docker compose（隔离实例）。

**Spec:** `openspec/changes/add-seat-pool-scheduling/specs/seat-scheduling/spec.md`（本计划覆盖「池身份登记与敏感信息边界」「多副本状态外置」两个 Requirement 的存储层部分）+ `design.md` D1/D2 + `tasks.md` 1.1–1.3。

## Global Constraints

- 工作目录：worktree `/Users/kaixin/00.github-private/Jupiter/.worktrees/add-seat-pool-scheduling`，分支 `add-seat-pool-scheduling`，小步提交，不合并不推送。
- 禁改：根 package.json 与 package-lock.json（不新增依赖）、shared/contracts（只读）、web/ 全部、`services/seat-router/src/admission/` 既有文件（adapter-3x 在飞）、openspec 其他 change 目录、`openspec/changes/add-contracts-neutral-artifacts/`、pocs/。
- 不接线 app.ts/server.ts；本组只交付模块、迁移与测试。
- draft 错误码 `daily_quota_exhausted` / `identity_unavailable` / `channel_frozen_by_tos` 不得对外使用；本组模块不抛这些码。
- 不保存凭据明文：PG 只存部署系统可解析的卷/密钥引用列；任何测试/日志不出现真实凭据。
- 任何客户端可控输入不得进计数键/租约键/ZSET member/Hash field：租约 field 一律服务端 `randomUUID()` 生成。
- 本地依赖隔离：`docker compose -f services/seat-router/compose.scheduling.yaml up -d`（项目名 `jupiter-scheduling`，PG 宿主 5434、Redis 宿主 6380）；禁止触碰 5432/6379 上其他会话的容器；测试必须显式设 `DATABASE_URL=postgres://postgres:postgres@localhost:5434/seat_router` 与 `REDIS_URL=redis://localhost:6380/0`，未设时 support.ts 既有守卫直接报错（不许假绿）。
- 冷启动顺序（否则假红）：worktree 根 `npm ci --prefer-offline` → `npm run build --prefix shared/contracts` → `npm ci`（services/seat-router 内，服务有自己的 package-lock.json）。
- 文案 zh-CN；commit message 标题一行一件事、正文分点。

## File Structure

```
services/seat-router/compose.scheduling.yaml                          # 隔离开发依赖（组1新增，仅本地）
services/seat-router/migrations/20261223000001_scheduling_identity_storage.js  # 身份表+策略配置表
services/seat-router/src/scheduling/identity-repository.ts            # pool_identities CRUD（PG）
services/seat-router/src/scheduling/policy-repository.ts              # scheduling_policy 读写（PG）
services/seat-router/src/scheduling/identity-state-store.ts           # Redis 七态/并发租约/429 计数/粘滞
services/seat-router/src/scheduling/state-reconciler.ts               # PG→Redis 恢复 + 双向对账
services/seat-router/test/integration/support.ts                      # Modify：新增表清空与键清理 helper
services/seat-router/test/integration/scheduling-identity-repository.test.ts
services/seat-router/test/integration/scheduling-state-store.test.ts
services/seat-router/test/integration/scheduling-reconciler.test.ts
```

不新增：Lua 脚本文件、任何依赖、app/server 接线、管理 API。通道级熔断存储归组 3 自己的迁移（本组不做，避免 schema 先于用途）。

---

### Task 1: 隔离开发依赖 compose + 冷启动验证

**Files:**
- Create: `services/seat-router/compose.scheduling.yaml`

**Interfaces:**
- Produces: 本地 PG `postgres://postgres:postgres@localhost:5434/seat_router`、Redis `redis://localhost:6380/0`，compose 项目名 `jupiter-scheduling`，容器名 `jupiter-scheduling-postgres` / `jupiter-scheduling-redis`。

- [ ] **Step 1: 写 compose.scheduling.yaml**

```yaml
# seat-router 调度开发专用隔离依赖：项目名 jupiter-scheduling，宿主端口 5434/6380，
# 与 seat-router 默认 compose（5432/6379）完全隔离，多会话并行时互不影响。
# 凭据仅供本地开发（postgres/postgres），不得用于生产部署。
name: jupiter-scheduling
services:
  postgres:
    image: postgres:16
    container_name: jupiter-scheduling-postgres
    environment:
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: seat_router
    ports:
      - '5434:5432'
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U postgres -d seat_router']
      interval: 5s
      timeout: 3s
      retries: 20
  redis:
    image: redis:7
    container_name: jupiter-scheduling-redis
    ports:
      - '6380:6379'
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 5s
      timeout: 3s
      retries: 20
```

- [ ] **Step 2: 冷启动并起容器**

```bash
cd /Users/kaixin/00.github-private/Jupiter/.worktrees/add-seat-pool-scheduling
npm ci --prefer-offline
npm run build --prefix shared/contracts
npm ci --prefix services/seat-router
docker compose -f services/seat-router/compose.scheduling.yaml up -d
docker compose -f services/seat-router/compose.scheduling.yaml ps
```

预期：`jupiter-scheduling-postgres` 与 `jupiter-scheduling-redis` 状态 healthy；`docker ps` 里不出现对 5432/6379 的任何新映射。

- [ ] **Step 3: 验证既有套件在隔离实例上基线绿**

```bash
cd services/seat-router
DATABASE_URL=postgres://postgres:postgres@localhost:5434/seat_router \
REDIS_URL=redis://localhost:6380/0 \
npm test && DATABASE_URL=postgres://postgres:postgres@localhost:5434/seat_router \
REDIS_URL=redis://localhost:6380/0 npm run test:integration
```

预期：unit 全过；integration 全过（含 migrations.test 在 5434 上重建 seat_control）。这条先固化组 1 开工前的基线，翻红即停下修环境，不带病开工。

- [ ] **Step 4: Commit**

```bash
git add services/seat-router/compose.scheduling.yaml
git commit -m "chore: 调度开发隔离 compose（jupiter-scheduling 项目，5434/6380）"
```

### Task 2: 迁移——pool_identities 与 scheduling_policy（tasks.md 1.1 存储层）

**Files:**
- Create: `services/seat-router/migrations/20261223000001_scheduling_identity_storage.js`
- Modify: `services/seat-router/test/integration/support.ts`（`truncateBusinessTables` 追加两张新表；新增 `truncateSchedulingTables`）

**Interfaces:**
- Produces: `seat_control.pool_identities`（列见 Step 1）、`seat_control.scheduling_policy`（单行策略）。后续任务与组 2+ 的仓库层按这些列名读写。

- [ ] **Step 1: 写迁移文件**

设计要点（写进文件头注释）：
- 显式 `{ schema: 'seat_control' }` 限定，与既有迁移一致；只提供 up，无 down。
- `pool_identities` 列：
  - `identity_id text PRIMARY KEY`，CHECK `identity_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'`（是 contracts `KEY_COMPONENT_PATTERN` 的子集，保证任何库内 id 都能安全进 Redis 键段）；
  - `channel text NOT NULL` CHECK `IN ('channel1','channel2')`；
  - `project_ref text NOT NULL`（项目/许可域）；
  - `credential_ref text NOT NULL` CHECK `char_length(credential_ref) <= 256`（凭据卷/密钥引用，绝不存明文——表注释写明红线）；
  - `allowed_models text[] NOT NULL` CHECK `cardinality(allowed_models) >= 1`（空模型范围在库层即拒绝；用 cardinality 而非 array_length——后者对空数组返回 NULL，CHECK 对 NULL 放行，拦不住空数组。2026-12-24 实施裁定）；
  - `max_concurrency integer NOT NULL` CHECK `> 0`；
  - `enabled boolean NOT NULL DEFAULT true`（管理启停，独立于七态）；
  - `tos_frozen boolean NOT NULL DEFAULT false`（条款类 403 永久标记）；
  - `cooldown_until timestamptz`（可空，冷却截止持久标记）；
  - `quota_exhausted boolean NOT NULL DEFAULT false`（用完状态持久标记）；
  - `notes text`、`created_at/updated_at timestamptz NOT NULL DEFAULT now()`。
- `scheduling_policy` 列：`policy_key text PRIMARY KEY` CHECK `policy_key = 'global'`（一期单行全局策略）、`policy_data jsonb NOT NULL`、`version integer NOT NULL DEFAULT 1`、`updated_by text NOT NULL`、`updated_at timestamptz NOT NULL DEFAULT now()`。`policy_data` 结构校验归应用层 zod（策略字段语义 blocked-on-E3/E8，库层不做形状预设）。

- [ ] **Step 2: support.ts 追加清理**

`truncateBusinessTables` 的 TRUNCATE 列表追加 `seat_control.pool_identities, seat_control.scheduling_policy`（新文件测试也走它，保持用例互不干扰）。

- [ ] **Step 3: 在 scheduling-identity-repository.test.ts 落库层约束测试（先写失败测试）**

测试文件骨架（本步只写「迁移与约束」describe 块；beforeAll 与 repositories.test.ts 同构：`integrationDatabaseUrl()` → `dropSeatControlSchema` → `runMigrations` → `createDb`）：

- 迁移后 `information_schema.tables`（schema=seat_control）包含 `pool_identities` 与 `scheduling_policy`，且两者都不出现在 public；
- 合法插入成功：`identity_id='agy-001'`, `channel='channel2'`, `project_ref='sample-ge-project'`, `credential_ref='k8s:secret/jupiter/ge-credentials/agy-001'`, `allowed_models=['gemini-*']`, `max_concurrency=3`；
- 非法全拒（23514）：重复 identity_id（23505）、`channel='channel3'`、`max_concurrency=0`、`allowed_models='{}'`、`identity_id='Bad_Id'`；
- 无凭据明文列：断言 `pool_identities` 全部列名集合恰好等于设计列集合（多一列即失败——防止未来顺手加 `credential_secret` 之类），并断言不存在名字含 `token`/`secret`/`password` 的列。

- [ ] **Step 4: 跑测试确认失败（无迁移文件时）→ 写迁移 → 再跑通过**

```bash
cd services/seat-router
DATABASE_URL=postgres://postgres:postgres@localhost:5434/seat_router \
REDIS_URL=redis://localhost:6380/0 \
npx vitest run --config vitest.integration.config.ts test/integration/scheduling-identity-repository.test.ts
```

预期：Step 3 先 FAIL（表不存在），补迁移后 PASS；同时既有 `migrations.test.ts` 的列形态断言不受影响（它按白名单表断言，不校验新表，天然兼容）。

- [ ] **Step 5: Commit**

```bash
git add services/seat-router/migrations/20261223000001_scheduling_identity_storage.js \
  services/seat-router/test/integration/support.ts \
  services/seat-router/test/integration/scheduling-identity-repository.test.ts
git commit -m "feat: 调度身份表与策略配置表迁移"
```

### Task 3: IdentityRepository（pool_identities CRUD）

**Files:**
- Create: `services/seat-router/src/scheduling/identity-repository.ts`
- Test: `services/seat-router/test/integration/scheduling-identity-repository.test.ts`（追加 CRUD describe 块）

**Interfaces:**
- Consumes: `QueryRunner`（`src/db/client.ts` 既有类型）、contracts `identityStateSchema`（持久标记→状态推导用）。
- Produces（组 2+ 与 reconciler 依赖的确切签名）:

```ts
export type IdentityChannel = 'channel1' | 'channel2';
export interface PoolIdentityRecord {
  identityId: string; channel: IdentityChannel; projectRef: string; credentialRef: string;
  allowedModels: string[]; maxConcurrency: number; enabled: boolean;
  tosFrozen: boolean; cooldownUntil: Date | null; quotaExhausted: boolean;
  notes: string | null; createdAt: Date; updatedAt: Date;
}
export interface PoolIdentityCreateInput {
  identityId: string; channel: IdentityChannel; projectRef: string; credentialRef: string;
  allowedModels: string[]; maxConcurrency: number; enabled?: boolean;
  tosFrozen?: boolean; cooldownUntil?: Date | null; quotaExhausted?: boolean; notes?: string;
}
export interface PoolIdentityPatch {  // 白名单字段，同 caller-repository 的 callerPatchAssignments 模式
  projectRef?: string; credentialRef?: string; allowedModels?: string[]; maxConcurrency?: number;
  enabled?: boolean; tosFrozen?: boolean; cooldownUntil?: Date | null; quotaExhausted?: boolean; notes?: string;
}
export class IdentityRepository {
  constructor(runner: QueryRunner)
  create(input: PoolIdentityCreateInput): Promise<PoolIdentityRecord>
  findById(identityId: string): Promise<PoolIdentityRecord | null>
  list(): Promise<PoolIdentityRecord[]>
  update(identityId: string, patch: PoolIdentityPatch): Promise<PoolIdentityRecord | null>
}
```

- [ ] **Step 1: 写失败测试**（CRUD describe 块，beforeEach `truncateBusinessTables`）
  - create→findById 往返全字段相等；create 不接受未知字段（对象字面量多传键由 TS 拦截，运行时用 `update` 白名单校验兜底）；
  - 重复 identity_id → 23505；update 空白名单/未知字段 → 抛 `/whitelisted/i`（复用 caller-repository 的 `Object.hasOwn` 防原型链写法）；
  - `list()` 按 identity_id 排序；
  - update 只改白名单字段，identity_id/channel/created_at 不可变；
  - update 不存在的 id → null。
- [ ] **Step 2: 跑测试确认 FAIL**（模块不存在）：`npx vitest run --config vitest.integration.config.ts test/integration/scheduling-identity-repository.test.ts`
- [ ] **Step 3: 实现 IdentityRepository**：SQL 全参数化；列名只从固定映射生成（照抄 caller-repository 的 `CALLER_PATCH_COLUMNS` + `Object.hasOwn` 模式）；不提供 delete（身份下线走 `enabled=false`，与 callers 一期只停用同口径）。
- [ ] **Step 4: 跑测试 PASS**（命令同 Step 2）
- [ ] **Step 5: Commit** `feat: pool_identities 身份仓库 CRUD`

### Task 4: PolicyRepository（scheduling_policy 读写）

**Files:**
- Create: `services/seat-router/src/scheduling/policy-repository.ts`
- Test: `services/seat-router/test/integration/scheduling-identity-repository.test.ts`（追加 policy describe 块）

**Interfaces:**
- Produces:

```ts
export interface SchedulingPolicyRecord {
  policyData: Record<string, unknown>; version: number; updatedBy: string; updatedAt: Date;
}
export class PolicyRepository {
  constructor(runner: QueryRunner)
  get(): Promise<SchedulingPolicyRecord | null>            // 未初始化返回 null
  put(policyData: Record<string, unknown>, updatedBy: string): Promise<SchedulingPolicyRecord>  // upsert global 行，version 自增
}
```

- [ ] **Step 1: 写失败测试**：get 未初始化 → null；put→get 往返相等（policyData 用非敏感样例 `{ rateLimitWindowMs: 600_000, rateLimitThreshold: 2 }`）；二次 put version=2 且覆盖 data；`updatedBy` 记录写入者。
- [ ] **Step 2: 确认 FAIL → Step 3: 实现**（`INSERT ... ON CONFLICT (policy_key) DO UPDATE SET policy_data=$2, version=scheduling_policy.version+1, updated_by=$3, updated_at=now()`，单条 SQL 原子）→ **Step 4: PASS**
- [ ] **Step 5: Commit** `feat: scheduling_policy 策略配置仓库`

### Task 5: IdentityStateStore（Redis 七态/租约/429/粘滞，tasks.md 1.2）

**Files:**
- Create: `services/seat-router/src/scheduling/identity-state-store.ts`
- Test: `services/seat-router/test/integration/scheduling-state-store.test.ts`

**Interfaces:**
- Consumes: contracts `buildStickyKey`、`buildIdentityStateKey`、`buildIdentityInflightKey`、`buildIdentityRateLimitKey`、`identityStateSchema`、`IdentityState`、`IDENTITY_STATE_VALUES`；ioredis 实例由调用方注入（测试用 `createAdmissionRedis` 工厂或裸 `new Redis(url)`，本模块不建连接）。
- Produces:

```ts
export interface IdentityStateEntry {
  state: IdentityState; pod: string | null; generation: number; updatedAtMs: number;
}
export interface StickyBinding {
  identityId: string; upstreamSessionId: string | null; generation: number; boundAtMs: number;
}
export interface Rate429Snapshot { count: number; windowStartMs: number; cooldownUntilMs: number | null; }
export const SCHEDULING_KEY_PREFIX = 'seat:sched:';  // 部署层前缀，整拼在 contracts 键外（session-keys.ts D5 允许）
export class IdentityStateStore {
  constructor(deps: { redis: Redis; stickyTtlMs?: number /* 默认 1_800_000 */; logger?: { warn(obj: object, msg: string): void } })
  getState(identityId: string): Promise<IdentityStateEntry | null>
  setState(identityId: string, entry: IdentityStateEntry): Promise<void>          // 整体覆盖写（JSON）
  compareAndSetState(identityId: string, expectGeneration: number, next: IdentityStateEntry): Promise<boolean>  // WATCH/MULTI 原子 CAS，代次不符返回 false
  // 并发租约：HASH（field=服务端 randomUUID，value=过期毫秒），与 admission 并发租约同形态
  acquireInflightLease(identityId: string, ttlMs: number, nowMs?: number): Promise<string>       // 返回 leaseId（服务端生成）
  releaseInflightLease(identityId: string, leaseId: string, nowMs?: number): Promise<boolean>    // true=确有该存活租约并被本调用释放
  countInflight(identityId: string, nowMs?: number): Promise<number>             // 只数未过期 field（读侧过滤）
  // 429 计数与限速冷却（窗口滑动：windowStartMs 超窗即重置计数）
  recordRate429(identityId: string, windowMs: number, nowMs?: number): Promise<Rate429Snapshot>
  setRate429Cooldown(identityId: string, cooldownUntilMs: number, nowMs?: number): Promise<void>
  getRate429(identityId: string, nowMs?: number): Promise<Rate429Snapshot>       // 窗口已过期时 count 归零展示
  // 粘滞绑定
  setStickyBinding(callerId: string, sessionDigest: string, binding: StickyBinding): Promise<void>  // SETEX stickyTtlMs
  getStickyBinding(callerId: string, sessionDigest: string): Promise<StickyBinding | null>
  clearStickyBinding(callerId: string, sessionDigest: string): Promise<void>
}
```

实现要点（写进文件头注释）：
- 键一律 `SCHEDULING_KEY_PREFIX + buildXxxKey(...)`；非法组件让 contracts 的 Zod 直接抛，不本地复刻校验。
- 状态值 JSON 存 `state/pod/generation/updatedAtMs`；`generation` 由调用方管理（读出+1 再 CAS），是组 2 状态机与组 1.3 租约安全的代次锚。
- 租约 release 语义：`HDEL` 前先 `HGET` 校验 field 存在且未过期（WATCH/MULTI 保证原子），过期/不存在返回 false 且绝不影响其他 field——这就是「旧 Pod 过期租约释放不了新占用」的存储层保证。
- `recordRate429` 用 WATCH/MULTI 乐观锁重试（最多 3 次，仍冲突抛错），窗口键 TTL = `windowMs + 余量`（取 windowMs，单字段窗口足够；冷却由独立 field 承载，setRate429Cooldown 顺带刷新键 TTL 至冷却截止）。
- 粘滞 value JSON 存 `identityId/upstreamSessionId/generation/boundAtMs`；TTL 默认 30 分钟，构造可注入。
- **客户端可控输入红线**：本模块全部键组件来自 PG 登记数据或服务端生成；`sessionDigest` 由调用方传入且必须来自 contracts `computeSessionDigest`（32 hex），contracts 的 schema 校验是第二道闸。

- [ ] **Step 1: 写失败测试**（真实 Redis；beforeEach SCAN 删除 `seat:sched:*`）
  - 键编解码往返：`getState/setState` 往返相等；contracts 键格式断言——直接 `redis.keys('seat:sched:identity:agy-001:state')` 长度 1（证明前缀拼接后仍匹配 contracts 段结构）；
  - CAS：期望代次命中返回 true 并写入；代次不符返回 false 且值不变；
  - 租约：acquire 返回 UUID 形态 id；HLEN=1；release 返回 true；重复 release 返回 false（幂等）；
  - 多副本共享（必做）：两个 store 实例（两条独立连接）——A `setState` B 可见；A acquire 租约后 B `countInflight`=1；B release 后 A 计数为 0；A/B 交替 `recordRate429` 同一身份计数累计到 2；A 写粘滞 B 读到；
  - TTL：短 `stickyTtlMs`（200ms）写入后轮询至 `getStickyBinding` 为 null；租约短 ttl（300ms）过期后 `countInflight`=0 且 `releaseInflightLease` 返回 false；
  - 429 窗口：windowMs=200ms 内两次 record → count=2；跨窗后第三次 → count=1 且 windowStartMs 更新；`setRate429Cooldown` 后 `getRate429.cooldownUntilMs` 可读；
  - 非法组件拒收：`identityId='bad:id'`（含分隔符）调 `setState` → 抛 ZodError。
- [ ] **Step 2: 确认 FAIL**（模块不存在）
- [ ] **Step 3: 实现 IdentityStateStore**（按上面要点；JSON.parse 外包 try/catch，坏值 warn + 返回 null/视为空，不让一条脏数据炸掉读路径）
- [ ] **Step 4: 跑测试 PASS**
- [ ] **Step 5: Commit** `feat: Redis 身份七态状态存储（contracts 键格式）`

### Task 6: StateReconciler（PG 持久标记恢复/对账，tasks.md 1.3）

**Files:**
- Create: `services/seat-router/src/scheduling/state-reconciler.ts`
- Test: `services/seat-router/test/integration/scheduling-reconciler.test.ts`

**Interfaces:**
- Consumes: `IdentityRepository`（Task 3）、`IdentityStateStore`（Task 5）、`PolicyRepository`（Task 4）。
- Produces:

```ts
export interface ReconcileReport {
  restoredFrozen: number; restoredCooldown: number; seededReserve: number;
  removedOrphans: number; checkedPolicy: boolean;
}
export class StateReconciler {
  constructor(deps: { identities: IdentityRepository; policy: PolicyRepository; store: IdentityStateStore })
  restoreFromPg(nowMs?: number): Promise<ReconcileReport>   // 重启恢复：PG 标记 → Redis
  reconcile(nowMs?: number): Promise<ReconcileReport>       // restoreFromPg + 孤儿清理（Redis 有、PG 无的身份键全删）
}
```

恢复规则（写进文件头注释，测试逐条钉死）：
- `enabled=false` 或 `tos_frozen=true` → 强制写 Redis `frozen`（PG 持久权威，覆盖任何 Redis 现值）；
- `cooldown_until` 在未来或 `quota_exhausted=true` → 强制写 `cooldown`（pod=null）；
- 以上都不满足时：Redis 已有状态 → 保留不动（运行态以 Redis 为权威，不回写）；Redis 无状态 → 播种 `reserve`；
- 孤儿清理：Redis 存在 state/inflight/rate429 键但 PG 查无此 identity → 三键全删（防身份被删后残留幽灵占用）；
- 策略不恢复到 Redis（策略是 PG 读型配置，不进状态键），`checkedPolicy` 只报告 `get()` 是否可读（重启后不丢即验收）。

- [ ] **Step 1: 写失败测试**（PG+Redis 全真实；beforeEach 清表 + SCAN 清 `seat:sched:*`）
  - **重启恢复条款冻结**：PG 插入 `tos_frozen=true` 身份 → 人为在 Redis 写 `busy`（模拟重启前残留）→ `restoreFromPg()` → Redis 变 `frozen`，报告 `restoredFrozen=1`；
  - **重启恢复冷却截止**：PG `cooldown_until=now+1h` → Redis 被清空 → restore → 状态 `cooldown` 且 pod=null，`restoredCooldown=1`；`cooldown_until` 已过期 → 走播种 reserve 分支；
  - **enabled=false 等价冻结**；
  - **quota_exhausted → cooldown**；
  - **正常身份播种 reserve**：PG 正常身份 + Redis 空 → `seededReserve=1`；Redis 已有 `warm_idle` → 保留不被覆盖（计数不变）；
  - **策略不丢失**：`policy.put(...)` → new 三个新实例（模拟重启）→ `policy.get()` 数据与 version 不变，`checkedPolicy=true`；
  - **旧 Pod 过期租约释放不了新占用**（核心场景）：A 副本短 TTL（200ms）acquire 租约 → 不释放（模拟崩溃）→ 等过期 → B 副本 acquire 新租约 → A 拿旧 leaseId 调 `releaseInflightLease` → 返回 false，且 B 的租约仍在（`countInflight`=1、HGETALL 仍有 B 的 field）；
  - **孤儿清理**：直接往 Redis 写 `seat:sched:identity:ghost-001:state/inflight/rate429` 三键（PG 无此身份）→ `reconcile()` → 三键全删，`removedOrphans=1`；真实身份的键不受影响。
- [ ] **Step 2: 确认 FAIL → Step 3: 实现** → **Step 4: PASS**
- [ ] **Step 5: Commit** `feat: 调度状态恢复与对账（PG 持久标记权威）`

### Task 7: 全量验证 + 收尾

- [ ] **Step 1: 全套件回归**

```bash
cd services/seat-router
DATABASE_URL=postgres://postgres:postgres@localhost:5434/seat_router \
REDIS_URL=redis://localhost:6380/0 \
npm test && DATABASE_URL=postgres://postgres:postgres@localhost:5434/seat_router \
REDIS_URL=redis://localhost:6380/0 npm run test:integration
npm run typecheck
```

预期：unit、integration（含既有 admission/admin/migrations 全套）全绿；typecheck 干净。既有套件翻红即回归修复，不带病收尾。

- [ ] **Step 2: 根 workspace 校验**（根目录）：`npm run typecheck --workspaces --if-present`（contracts/console 不受影响）。
- [ ] **Step 3: OpenSpec 严格校验**：worktree 根 `npx openspec validate add-seat-pool-scheduling --strict` 预期 valid（本组不改四工件，tasks.md 勾选在 Step 4）。
- [ ] **Step 4: 勾选 tasks.md 1.1–1.3**（仅这三行 `- [ ]` → `- [x]`，其他组不动）+ 提交。
- [ ] **Step 5: 禁改清单自查**：`git diff --stat 010e620..HEAD` 核对变更文件仅限 File Structure 清单 + tasks.md + 本计划文档；根 package.json/package-lock.json、shared/contracts、web/、src/admission/ 零触碰。
- [ ] **Step 6: 写验证报告** `openspec/changes/add-seat-pool-scheduling/verification-report.md`：组 1 范围声明（仅 1.1–1.3）、实测命令与结果、组 2–6 未实施逐项登记、遗留项（如 stateTtl 策略、通道熔断存储归组 3、真实多副本双进程测试归 6.1）。

## Review Focus

- **凭据明文边界**：PG 只有 `credential_ref` 引用列，无任何明文/令牌列；测试断言列名集合封闭（Task 2）。
- **键格式契约漂移**：一切键经 contracts 构造函数产出，测试直接断言 Redis 里的完整键名（Task 5）；谁私改键格式测试即红。
- **客户端可控输入进键段**：identity_id 有 DB CHECK + contracts Zod 双闸；session digest 必须来自 `computeSessionDigest`；租约 field 服务端 UUID（Task 5 头注释 + Task 2/5 测试）。
- **旧租约复活**：过期租约 release 必须是 no-op 且不能影响新占用——Task 6 专测该时序。
- **跨容器串扰**：全部测试只连 5434/6380；env 未设由 support.ts 既有守卫硬报错，绝不静默回退默认端口（Task 1 Step 3 基线先行验证）。
