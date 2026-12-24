import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { type Client as PgAdminClient, type Pool } from 'pg';

import { buildIdentityRateLimitKey } from '@jupiter/contracts';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { IdentityRepository, type PoolIdentityCreateInput } from '../../src/scheduling/identity-repository.js';
import {
  type IdentityStateEntry,
  IdentityStateStore,
  SCHEDULING_KEY_PREFIX,
} from '../../src/scheduling/identity-state-store.js';
import {
  DEFAULT_CLASSIFICATION_RULES,
  DEFAULT_RATE_BACKOFF_LADDER_MS,
  FaultHandler,
  RATE429_WINDOW_MS,
  type IdentityRejectionMetrics,
} from '../../src/scheduling/fault-handler.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import { classifyUpstreamError, type UpstreamErrorKind } from '../../src/scheduling/upstream-error-classifier.js';
import { type Handle429Classification } from '../../src/scheduling/fault-handler.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * FaultHandler.handle429 集成测试（tasks.md 3.1 的 429 路径）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）与
 * npm run typecheck。运行前置与其余集成测试一致：`docker compose up -d` 后以
 * DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 覆盖面（brief Step 3 逐条）：
 * - quota 一次判完：PG exhausted+cooldown、Redis cooldown、事件三断言。
 * - 限速窗口内第 1 次只计数（状态不变），第 2 次进 rate_limited 且冷却截止落 rate429 键。
 * - 超窗重置：注入 nowMs 跨过 10 分钟窗口，第二次仍是 count=1 只记录。
 * - unknown 只落事件，PG/Redis 状态断言不变。
 */

/** 固定基准时间（毫秒），时间推演基于它，避免依赖 Date.now 造成断言不稳定。 */
const T0 = 1_700_000_000_000;

/** 捕获桩指标：记录全部 incIdentityRejection 调用供断言。 */
function createMetricsStub(): IdentityRejectionMetrics & {
  calls: () => Array<{ identityId: string; reason: '403' | '429' }>;
} {
  const calls: Array<{ identityId: string; reason: '403' | '429' }> = [];
  return {
    incIdentityRejection(identityId: string, reason: '403' | '429'): void {
      calls.push({ identityId, reason });
    },
    calls: () => calls,
  };
}

/** 构造一条完整合法的身份状态条目（默认暖空闲、占 pod-a、代次 3）。 */
function makeEntry(overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return {
    state: 'warm_idle',
    pod: 'pod-a',
    generation: 3,
    updatedAtMs: T0,
    ...overrides,
  };
}

/** 登记一条最小合法身份（pool_identities），可选覆盖字段。 */
async function seedIdentity(
  identities: IdentityRepository,
  identityId: string,
  overrides: Partial<PoolIdentityCreateInput> = {}
): Promise<void> {
  await identities.create({
    identityId,
    channel: 'channel1',
    projectRef: 'proj-a',
    credentialRef: 'cred-ref-a',
    allowedModels: ['model-a'],
    maxConcurrency: 2,
    ...overrides,
  });
}

/**
 * 把分类器的完整 kind 收窄到 handle429 可接受的子集（生产调用方必须做的同一道窄化）。
 * 403 四类与 server_5xx 在类型上进不了 handle429：传给本函数会被运行时护栏拒绝。
 */
function asHandle429Classification(kind: UpstreamErrorKind): Handle429Classification {
  if (kind === 'quota_429' || kind === 'rate_limit_429' || kind === 'unknown') return kind;
  throw new Error(`classification not routable to handle429: ${kind}`);
}

/** SCAN 遍历并删除全部调度键，让用例之间从空键空间开始。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${SCHEDULING_KEY_PREFIX}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

describe('FaultHandler.handle429（真实 PostgreSQL + Redis）', () => {
  let admin: PgAdminClient;
  let pool: Pool;
  let redis: Redis;
  let identities: IdentityRepository;
  let store: IdentityStateStore;
  let events: SchedulingEventRepository;
  let metrics: ReturnType<typeof createMetricsStub>;
  let handler: FaultHandler;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    redis = new Redis(integrationRedisUrl());
    identities = new IdentityRepository(pool);
    store = new IdentityStateStore({ redis });
    events = new SchedulingEventRepository(pool);
    metrics = createMetricsStub();
    // defaultQuotaCooldownMs 注入 5s：无 reset_time 的配额冷却断言可精确等值。
    handler = new FaultHandler({
      identities,
      store,
      events,
      metrics,
      defaultQuotaCooldownMs: 5_000,
    });
  });

  beforeEach(async () => {
    await truncateSchedulingTables(admin);
    await deleteSchedulingKeys(redis);
    metrics.calls().length = 0;
  });

  afterAll(async () => {
    await closeDb(pool);
    await admin.end();
    await redis.quit();
  });

  describe('quota_429 配额类一次判完', () => {
    it('带 reset_time：PG quotaExhausted+cooldownUntil、Redis 状态 cooldown（pod 清空）、事件三断言、指标 429、返回 exhausted', async () => {
      await seedIdentity(identities, 'agy-quota');
      await store.setState('agy-quota', makeEntry({ state: 'busy', pod: 'pod-a', generation: 3 }));

      const resetTime = new Date(T0 + 604_800_000);
      const result = await handler.handle429('agy-quota', 'quota_429', {
        resetTime,
        correlationId: 'corr-quota-1',
        nowMs: T0,
      });
      expect(result).toBe('exhausted');

      // PG 三断言之一：持久标记权威。
      const record = await identities.findById('agy-quota');
      expect(record?.quotaExhausted).toBe(true);
      expect(record?.cooldownUntil?.getTime()).toBe(T0 + 604_800_000);

      // Redis：状态 cooldown、pod 清空、代次在现值 3 之上推进、updatedAtMs 取注入 now。
      const entry = await store.getState('agy-quota');
      expect(entry?.state).toBe('cooldown');
      expect(entry?.pod).toBeNull();
      expect(entry?.generation).toBe(4);
      expect(entry?.updatedAtMs).toBe(T0);

      // 事件三断言之三：kind/correlation/前后状态/details。
      const listed = await events.list({ identityId: 'agy-quota', kind: 'quota_exhausted', limit: 10, offset: 0 });
      expect(listed.total).toBe(1);
      const evt = listed.events[0]!;
      expect(evt.correlationId).toBe('corr-quota-1');
      expect(evt.beforeState).toBe('busy');
      expect(evt.afterState).toBe('cooldown');
      expect(evt.details).toMatchObject({
        classification: 'quota_429',
        resetTimeIso: resetTime.toISOString(),
      });

      // 指标：identity_rejections{reason='429'}，恰好一次。
      expect(metrics.calls()).toEqual([{ identityId: 'agy-quota', reason: '429' }]);
    });

    it('无 reset_time：cooldownUntil = now + 注入的 defaultQuotaCooldownMs（5s）', async () => {
      await seedIdentity(identities, 'agy-quota-nort');
      await store.setState('agy-quota-nort', makeEntry());

      const result = await handler.handle429('agy-quota-nort', 'quota_429', { nowMs: T0 });
      expect(result).toBe('exhausted');

      const record = await identities.findById('agy-quota-nort');
      expect(record?.quotaExhausted).toBe(true);
      expect(record?.cooldownUntil?.getTime()).toBe(T0 + 5_000);
    });

    it('PG 查无身份：不写 Redis 状态（防幽灵键），事件照记 identityMissingInPg，返回 recorded、无指标', async () => {
      const result = await handler.handle429('agy-gone', 'quota_429', { nowMs: T0 });
      expect(result).toBe('recorded');
      await expect(store.getState('agy-gone')).resolves.toBeNull();

      const listed = await events.list({ identityId: 'agy-gone', kind: 'quota_exhausted', limit: 10, offset: 0 });
      expect(listed.total).toBe(1);
      expect(listed.events[0]?.details).toMatchObject({ identityMissingInPg: true });
      expect(metrics.calls()).toHaveLength(0);
    });
  });

  describe('rate_limit_429 限速类两次冷却', () => {
    it('窗口内第 1 次：只计数返回 recorded，状态/PG/冷却/事件/指标全不动', async () => {
      await seedIdentity(identities, 'agy-rate1');
      await store.setState('agy-rate1', makeEntry());

      const result = await handler.handle429('agy-rate1', 'rate_limit_429', { nowMs: T0 });
      expect(result).toBe('recorded');

      // 计数落在 rate429 键，窗口内 count=1、无冷却。
      const snapshot = await store.getRate429('agy-rate1', T0 + 1);
      expect(snapshot.count).toBe(1);
      expect(snapshot.cooldownUntilMs).toBeNull();

      // 状态不变：仍是播种时的 warm_idle/generation=3（未被处置覆盖写）。
      await expect(store.getState('agy-rate1')).resolves.toEqual(makeEntry());
      const record = await identities.findById('agy-rate1');
      expect(record?.quotaExhausted).toBe(false);
      expect(record?.cooldownUntil).toBeNull();

      const listed = await events.list({ identityId: 'agy-rate1', limit: 10, offset: 0 });
      expect(listed.total).toBe(0);
      expect(metrics.calls()).toHaveLength(0);
    });

    it('窗口内第 2 次（无 reset_time）：状态 rate_limited（pod 保留）、冷却截止 = now + 阶梯[2]，落 rate429 键', async () => {
      await seedIdentity(identities, 'agy-rate2');
      await store.setState('agy-rate2', makeEntry());

      await handler.handle429('agy-rate2', 'rate_limit_429', { nowMs: T0 });
      const result = await handler.handle429('agy-rate2', 'rate_limit_429', { nowMs: T0 + 10_000 });
      expect(result).toBe('rate_limited');

      const entry = await store.getState('agy-rate2');
      expect(entry?.state).toBe('rate_limited');
      expect(entry?.pod).toBe('pod-a'); // rate_limited 占槽位，pod 不清。

      // 冷却截止落 rate429 键：now(T0+10s) + DEFAULT_RATE_BACKOFF_LADDER_MS[2](5min)。
      const expectedCooldown = T0 + 10_000 + DEFAULT_RATE_BACKOFF_LADDER_MS[2]!;
      const raw = await redis.hget(SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey('agy-rate2'), 'cooldown_until_ms');
      expect(Number(raw)).toBe(expectedCooldown);

      const evt = (
        await events.list({ identityId: 'agy-rate2', kind: 'rate_limited_cooldown', limit: 10, offset: 0 })
      ).events[0]!;
      expect(evt.beforeState).toBe('warm_idle');
      expect(evt.afterState).toBe('rate_limited');
      expect(evt.details).toMatchObject({
        count: 2,
        cooldownUntilMs: expectedCooldown,
        resetTimeSource: 'backoff_ladder',
        backoffLadderMs: DEFAULT_RATE_BACKOFF_LADDER_MS[2],
      });
    });

    it('窗口内第 2 次带 reset_time：冷却截止取服务端值（reset_time 优先于退避阶梯）', async () => {
      await seedIdentity(identities, 'agy-rate3');
      await store.setState('agy-rate3', makeEntry());

      await handler.handle429('agy-rate3', 'rate_limit_429', { nowMs: T0 });
      const resetTime = new Date(T0 + 45_000);
      await handler.handle429('agy-rate3', 'rate_limit_429', { resetTime, nowMs: T0 + 10_000 });

      const raw = await redis.hget(SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey('agy-rate3'), 'cooldown_until_ms');
      expect(Number(raw)).toBe(T0 + 45_000);

      const evt = (
        await events.list({ identityId: 'agy-rate3', kind: 'rate_limited_cooldown', limit: 10, offset: 0 })
      ).events[0]!;
      expect(evt.details).toMatchObject({ resetTimeSource: 'server_reset_time', backoffLadderMs: null });
    });

    it('超窗重置（注入 nowMs 跨过 10 分钟窗口）：第二次仍是 count=1，只记录不冷却', async () => {
      await seedIdentity(identities, 'agy-window');
      await store.setState('agy-window', makeEntry());

      await handler.handle429('agy-window', 'rate_limit_429', { nowMs: T0 });
      const result = await handler.handle429('agy-window', 'rate_limit_429', {
        nowMs: T0 + RATE429_WINDOW_MS + 1,
      });
      expect(result).toBe('recorded');

      // 新窗口起点已重置为第二次的 nowMs：窗口内读 count=1。
      const snapshot = await store.getRate429('agy-window', T0 + RATE429_WINDOW_MS + 2);
      expect(snapshot.count).toBe(1);
      expect(snapshot.cooldownUntilMs).toBeNull();
      expect(snapshot.windowStartMs).toBe(T0 + RATE429_WINDOW_MS + 1);

      // 状态未被迁移。
      await expect(store.getState('agy-window')).resolves.toEqual(makeEntry());
    });
  });

  describe('unknown 未知 429 只记录', () => {
    it('只落 upstream_unknown_429 事件：PG/Redis 状态断言不变，返回 recorded、无指标', async () => {
      await seedIdentity(identities, 'agy-unk');
      const seeded = makeEntry();
      await store.setState('agy-unk', seeded);

      const result = await handler.handle429('agy-unk', 'unknown', { correlationId: 'corr-unk-1', nowMs: T0 });
      expect(result).toBe('recorded');

      // PG 不动。
      const record = await identities.findById('agy-unk');
      expect(record?.quotaExhausted).toBe(false);
      expect(record?.cooldownUntil).toBeNull();

      // Redis 不动：状态条目原样相等，rate429 键不存在。
      await expect(store.getState('agy-unk')).resolves.toEqual(seeded);
      await expect(redis.exists(SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey('agy-unk'))).resolves.toBe(0);

      // 只落事件。
      const listed = await events.list({ identityId: 'agy-unk', kind: 'upstream_unknown_429', limit: 10, offset: 0 });
      expect(listed.total).toBe(1);
      expect(listed.events[0]?.correlationId).toBe('corr-unk-1');
      expect(metrics.calls()).toHaveLength(0);
    });
  });

  describe('分类器与处置器接线（默认分类规则驱动）', () => {
    it('classifyUpstreamError 的产物可直接驱动 handle429：配额一次判完、限速走计数、unknown 只记录', async () => {
      await seedIdentity(identities, 'agy-wire');
      await store.setState('agy-wire', makeEntry());

      const quota = classifyUpstreamError({ httpStatus: 429, errorClass: 'RESOURCE_EXHAUSTED', rules: DEFAULT_CLASSIFICATION_RULES });
      const rate = classifyUpstreamError({ httpStatus: 429, errorClass: 'RATE_LIMIT_EXCEEDED', rules: DEFAULT_CLASSIFICATION_RULES });
      const unknown = classifyUpstreamError({ httpStatus: 429, message: 'mystery', rules: DEFAULT_CLASSIFICATION_RULES });
      expect(quota.kind).toBe('quota_429');
      expect(rate.kind).toBe('rate_limit_429');
      expect(unknown.kind).toBe('unknown');

      await expect(handler.handle429('agy-wire', asHandle429Classification(rate.kind), { nowMs: T0 })).resolves.toBe('recorded');
      await expect(handler.handle429('agy-wire', asHandle429Classification(quota.kind), { nowMs: T0 + 1 })).resolves.toBe('exhausted');
      await expect(handler.handle429('agy-wire', asHandle429Classification(unknown.kind), { nowMs: T0 + 2 })).resolves.toBe('recorded');

      const record = await identities.findById('agy-wire');
      expect(record?.quotaExhausted).toBe(true);
      expect((await events.list({ identityId: 'agy-wire', kind: 'upstream_unknown_429', limit: 10, offset: 0 })).total).toBe(1);
    });
  });
});
