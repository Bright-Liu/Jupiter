import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { type Client as PgAdminClient, type Pool } from 'pg';

import { buildIdentityRateLimitKey } from '@jupiter/contracts';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  AUTH_CONFIRM_WINDOW_MS,
  DEFAULT_MODEL_BLOCK_MS,
  FAULT_CLASS_AUTH,
  FAULT_CLASS_HUMAN_VERIFICATION,
  FaultHandler,
  HV_ISOLATION_MS,
  HV_POOL_WINDOW_MS,
  type Handle403Classification,
} from '../../src/scheduling/fault-handler.js';
import { IdentityFaultRepository, SchedulingBreakerStore } from '../../src/scheduling/breaker-store.js';
import { IdentityRepository, type PoolIdentityCreateInput } from '../../src/scheduling/identity-repository.js';
import {
  type IdentityStateEntry,
  IdentityStateStore,
  SCHEDULING_KEY_PREFIX,
} from '../../src/scheduling/identity-state-store.js';
import { ModelBlockStore } from '../../src/scheduling/model-block-store.js';
import { CandidateSelector, CANDIDATE_EXCLUSION_REASONS } from '../../src/scheduling/candidate-selector.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * FaultHandler.handle403 + SchedulingBreakerStore + ModelBlockStore 集成测试
 * （tasks.md 3.2：403 四分类、双重确认与熔断）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）与
 * npm run typecheck。运行前置与其余集成测试一致：`docker compose up -d` 后以
 * DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 覆盖面（brief Step 1 逐条 + 控制台授权追加例）：
 * - tos → PG tosFrozen + Redis frozen + 通道 breaker active + channel_frozen 事件含前后状态。
 * - auth 第一次 pending（身份可用）；宽限（30s，first_at 锚定）内第二次 isolated
 *   （enabled=false + Redis frozen + 计数=2）；宽限窗外第二次仍是 pending（计数重置）。
 * - model_deny 只加模型封锁（until=now+24h），身份 state 与 PG enabled 不动。
 * - hv 单身份隔离 10 分钟（fault until + rate429 冷却），状态机不动。
 * - 24h 内第二身份 hv → pool breaker active + pool_breaked 事件。
 * - Google 5xx 传给 handle403 → 'ignored'：不换号、不冻结、无状态迁移。
 * - restore 后 breaker inactive + channel_restored 事件含 actor；重复恢复幂等 false。
 * - 模型封锁已到期 → 身份保留（T4 接线例：真实 ModelBlockStore 经 nowMs 通路接进
 *   CandidateSelector，封锁活跃时排除、到期后保留为候选）。
 */

/** 固定基准时间（毫秒），时间推演基于它，避免依赖 Date.now 造成断言不稳定。 */
const T0 = 1_700_000_000_000;

/** 捕获桩指标：记录全部 incIdentityRejection 调用供断言。 */
function createMetricsStub(): { incIdentityRejection(identityId: string, reason: '403' | '429'): void; calls(): Array<{ identityId: string; reason: '403' | '429' }> } {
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

/** SCAN 遍历并删除全部调度键，让用例之间从空键空间开始。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${SCHEDULING_KEY_PREFIX}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

describe('FaultHandler.handle403 与熔断存储（真实 PostgreSQL + Redis）', () => {
  let admin: PgAdminClient;
  let pool: Pool;
  let redis: Redis;
  let identities: IdentityRepository;
  let store: IdentityStateStore;
  let events: SchedulingEventRepository;
  let breakers: SchedulingBreakerStore;
  let faults: IdentityFaultRepository;
  let modelBlocks: ModelBlockStore;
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
    breakers = new SchedulingBreakerStore(pool);
    faults = new IdentityFaultRepository(pool);
    modelBlocks = new ModelBlockStore(pool);
    metrics = createMetricsStub();
    handler = new FaultHandler({ identities, store, events, metrics, faults, breakers, modelBlocks });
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

  describe('tos_403 条款类：身份冻结 + 通道熔断', () => {
    it('PG tosFrozen、Redis frozen（pod 清空）、通道 breaker active、channel_frozen 事件含前后状态', async () => {
      await seedIdentity(identities, 'agy-tos', { channel: 'channel2' });
      await store.setState('agy-tos', makeEntry({ state: 'busy', pod: 'pod-a', generation: 5 }));

      const result = await handler.handle403('agy-tos', 'tos_403', {
        correlationId: 'corr-tos-1',
        actor: 'system-403',
        nowMs: T0,
      });
      expect(result).toBe('frozen_channel');

      // 断言一：PG 持久权威标记。
      const record = await identities.findById('agy-tos');
      expect(record?.tosFrozen).toBe(true);

      // 断言二：Redis 状态 frozen（非槽位，pod 清空），代次在现值 5 之上推进。
      const entry = await store.getState('agy-tos');
      expect(entry?.state).toBe('frozen');
      expect(entry?.pod).toBeNull();
      expect(entry?.generation).toBe(6);

      // 断言三：通道熔断 active。
      await expect(breakers.isActive('channel:channel2')).resolves.toBe(true);

      // 熔断事件：channel_frozen，审计红线字段齐全，before/after 取熔断器自身状态。
      const evt = (
        await events.list({ kind: 'channel_frozen', limit: 10, offset: 0 })
      ).events[0]!;
      expect(evt.correlationId).toBe('corr-tos-1');
      expect(evt.actor).toBe('system-403');
      expect(evt.beforeState).toBe('inactive');
      expect(evt.afterState).toBe('active');
      expect(evt.reason).toBe('tos_403');
      expect(evt.details).toMatchObject({ scope: 'channel:channel2', reasonClass: 'tos_403' });

      // 指标：403 拒绝计数恰好一次。
      expect(metrics.calls()).toEqual([{ identityId: 'agy-tos', reason: '403' }]);
    });
  });

  describe('auth_403 认证类：30s 宽限双重确认', () => {
    it('第一次 → auth_pending：身份保持可用（PG enabled、Redis 状态不动），故障计数=1', async () => {
      await seedIdentity(identities, 'agy-auth1');
      const seeded = makeEntry();
      await store.setState('agy-auth1', seeded);

      const result = await handler.handle403('agy-auth1', 'auth_403', { correlationId: 'corr-auth-1', nowMs: T0 });
      expect(result).toBe('auth_pending');

      const record = await identities.findById('agy-auth1');
      expect(record?.enabled).toBe(true);
      await expect(store.getState('agy-auth1')).resolves.toEqual(seeded);

      const fault = await faults.findByIdentityAndClass('agy-auth1', FAULT_CLASS_AUTH);
      expect(fault?.confirmCount).toBe(1);
      expect(fault?.firstAt.getTime()).toBe(T0);
      expect(fault?.until).toBeNull();
    });

    it('宽限内第二次 → auth_isolated：PG enabled=false、Redis frozen、计数=2、first_at 保留', async () => {
      await seedIdentity(identities, 'agy-auth2');
      await store.setState('agy-auth2', makeEntry({ state: 'busy', pod: 'pod-a', generation: 2 }));

      await handler.handle403('agy-auth2', 'auth_403', { nowMs: T0 });
      const result = await handler.handle403('agy-auth2', 'auth_403', { nowMs: T0 + 10_000 });
      expect(result).toBe('auth_isolated');

      const record = await identities.findById('agy-auth2');
      expect(record?.enabled).toBe(false);

      // Redis frozen（非槽位，pod 清空），代次推进；隔离无自动到期（until=null，解除走人工 API）。
      const entry = await store.getState('agy-auth2');
      expect(entry?.state).toBe('frozen');
      expect(entry?.pod).toBeNull();
      expect(entry?.generation).toBe(3);

      const fault = await faults.findByIdentityAndClass('agy-auth2', FAULT_CLASS_AUTH);
      expect(fault?.confirmCount).toBe(2);
      expect(fault?.firstAt.getTime()).toBe(T0);
      expect(fault?.until).toBeNull();
    });

    it(`宽限窗外（>${AUTH_CONFIRM_WINDOW_MS}ms）第二次 → 仍是 pending：计数重置、first_at 重锚`, async () => {
      await seedIdentity(identities, 'agy-auth3');

      await handler.handle403('agy-auth3', 'auth_403', { nowMs: T0 });
      const result = await handler.handle403('agy-auth3', 'auth_403', {
        nowMs: T0 + AUTH_CONFIRM_WINDOW_MS + 1,
      });
      expect(result).toBe('auth_pending');

      const record = await identities.findById('agy-auth3');
      expect(record?.enabled).toBe(true);

      const fault = await faults.findByIdentityAndClass('agy-auth3', FAULT_CLASS_AUTH);
      expect(fault?.confirmCount).toBe(1);
      expect(fault?.firstAt.getTime()).toBe(T0 + AUTH_CONFIRM_WINDOW_MS + 1);
      await expect(breakers.isActive('pool')).resolves.toBe(false);
    });
  });

  describe('model_deny_403 模型白名单拒绝：只封锁该模型', () => {
    it('upsert 封锁行 until=now+24h；身份 state 与 PG enabled/tosFrozen 一律不动', async () => {
      await seedIdentity(identities, 'agy-model');
      const seeded = makeEntry();
      await store.setState('agy-model', seeded);

      const result = await handler.handle403('agy-model', 'model_deny_403', {
        model: 'model-x',
        nowMs: T0,
      });
      expect(result).toBe('model_blocked');

      // 封锁行精确落库：同身份同模型一行，until = now + 24h。
      await expect(modelBlocks.hasActiveBlock('agy-model', 'model-x', T0)).resolves.toBe(true);
      await expect(modelBlocks.hasActiveBlock('agy-model', 'model-x', T0 + DEFAULT_MODEL_BLOCK_MS)).resolves.toBe(false);

      // 身份与通道不动：Redis 状态逐字段原样，PG enabled/tosFrozen 不变，无熔断。
      await expect(store.getState('agy-model')).resolves.toEqual(seeded);
      const record = await identities.findById('agy-model');
      expect(record?.enabled).toBe(true);
      expect(record?.tosFrozen).toBe(false);
      await expect(breakers.isActive('channel:channel2')).resolves.toBe(false);
      await expect(events.list({ kind: 'channel_frozen', limit: 10, offset: 0 })).resolves.toMatchObject({ total: 0 });
    });
  });

  describe('human_verification_403 人机验证：隔离与整池熔断', () => {
    it('单身份 → hv_isolated：故障行 until=now+10min、rate429 冷却 10 分钟、七态状态机不动、整池不熔断', async () => {
      await seedIdentity(identities, 'agy-hv1');
      const seeded = makeEntry();
      await store.setState('agy-hv1', seeded);

      const result = await handler.handle403('agy-hv1', 'human_verification_403', {
        correlationId: 'corr-hv-1',
        nowMs: T0,
      });
      expect(result).toBe('hv_isolated');

      // PG 故障行：until = now + 10min（持久隔离记录）。
      const fault = await faults.findByIdentityAndClass('agy-hv1', FAULT_CLASS_HUMAN_VERIFICATION);
      expect(fault?.until?.getTime()).toBe(T0 + HV_ISOLATION_MS);
      expect(fault?.confirmCount).toBe(1);

      // Redis rate429 冷却 10 分钟（运行期隔离），冷却截止精确落键。
      const raw = await redis.hget(SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey('agy-hv1'), 'cooldown_until_ms');
      expect(Number(raw)).toBe(T0 + HV_ISOLATION_MS);

      // hv 处置不动七态状态机（隔离靠 rate429 规则挡单，不迁移状态）。
      await expect(store.getState('agy-hv1')).resolves.toEqual(seeded);

      // 单身份不触发整池熔断。
      await expect(breakers.isActive('pool')).resolves.toBe(false);
    });

    it(`24h 内第二身份 hv → pool_breaked：整池熔断 active + pool_breaked 事件（回看窗口 ${HV_POOL_WINDOW_MS}ms）`, async () => {
      await seedIdentity(identities, 'agy-hv-a');
      await seedIdentity(identities, 'agy-hv-b');

      await handler.handle403('agy-hv-a', 'human_verification_403', { nowMs: T0 });
      const result = await handler.handle403('agy-hv-b', 'human_verification_403', {
        correlationId: 'corr-hv-2',
        actor: 'system-403',
        nowMs: T0 + 3_600_000,
      });
      expect(result).toBe('pool_breaked');

      // 整池熔断 active，事件审计字段齐全。
      await expect(breakers.isActive('pool')).resolves.toBe(true);
      const evt = (await events.list({ kind: 'pool_breaked', limit: 10, offset: 0 })).events[0]!;
      expect(evt.correlationId).toBe('corr-hv-2');
      expect(evt.actor).toBe('system-403');
      expect(evt.beforeState).toBe('inactive');
      expect(evt.afterState).toBe('active');
      expect(evt.reason).toBe('human_verification_403');

      // 第二身份的隔离动作也已先行完成（rate429 冷却 + 故障行 until）。
      const raw = await redis.hget(SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey('agy-hv-b'), 'cooldown_until_ms');
      expect(Number(raw)).toBe(T0 + 3_600_000 + HV_ISOLATION_MS);
    });
  });

  describe('server_5xx 防御性入参：ignored', () => {
    it("Google 5xx 传给 handle403 → 'ignored'：不换号、不冻结、无状态迁移、无事件、无指标", async () => {
      await seedIdentity(identities, 'agy-5xx');
      const seeded = makeEntry();
      await store.setState('agy-5xx', seeded);

      const result = await handler.handle403('agy-5xx', 'server_5xx', {
        correlationId: 'corr-5xx-1',
        nowMs: T0,
      });
      expect(result).toBe('ignored');

      // PG / Redis 一律不动：状态逐字段原样、enabled/tosFrozen 不变、无 rate429 键。
      await expect(store.getState('agy-5xx')).resolves.toEqual(seeded);
      const record = await identities.findById('agy-5xx');
      expect(record?.enabled).toBe(true);
      expect(record?.tosFrozen).toBe(false);
      await expect(redis.exists(SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey('agy-5xx'))).resolves.toBe(0);

      // 无任何事件与指标。
      await expect(events.list({ identityId: 'agy-5xx', limit: 10, offset: 0 })).resolves.toMatchObject({ total: 0 });
      await expect(breakers.isActive('pool')).resolves.toBe(false);
      await expect(breakers.isActive('channel:channel2')).resolves.toBe(false);
      expect(metrics.calls()).toHaveLength(0);
    });
  });

  describe('熔断恢复（人工审批位）', () => {
    it('restore 后 breaker inactive，channel_restored 事件含 actor 与前后状态；重复恢复幂等返回 false', async () => {
      await breakers.freeze('channel:channel2', { reasonClass: 'tos_403', actor: 'system-403' });
      await expect(breakers.isActive('channel:channel2')).resolves.toBe(true);

      const restored = await breakers.restore('channel:channel2', {
        actor: 'ops-admin',
        sourceIp: '10.0.0.8',
        correlationId: 'corr-restore-1',
      });
      expect(restored).toBe(true);
      await expect(breakers.isActive('channel:channel2')).resolves.toBe(false);

      const evt = (await events.list({ kind: 'channel_restored', limit: 10, offset: 0 })).events[0]!;
      expect(evt.actor).toBe('ops-admin');
      expect(evt.sourceIp).toBe('10.0.0.8');
      expect(evt.correlationId).toBe('corr-restore-1');
      expect(evt.beforeState).toBe('active');
      expect(evt.afterState).toBe('inactive');
      expect(evt.reason).toBe('tos_403');

      // 幂等：本已 inactive，重复恢复无事发生（false 且不写事件）。
      const again = await breakers.restore('channel:channel2', { actor: 'ops-admin', correlationId: 'corr-restore-2' });
      expect(again).toBe(false);
      await expect(events.list({ kind: 'channel_restored', limit: 10, offset: 0 })).resolves.toMatchObject({ total: 1 });
    });

    it('从未熔断的 scope 恢复 → false，不写事件', async () => {
      await expect(breakers.restore('pool', { actor: 'ops-admin', correlationId: 'corr-restore-3' })).resolves.toBe(false);
      await expect(events.list({ kind: 'channel_restored', limit: 10, offset: 0 })).resolves.toMatchObject({ total: 0 });
    });
  });

  describe('模型封锁读侧接线（T4 选择器注入）', () => {
    it('模型封锁已到期 → 身份保留：真实 ModelBlockStore 经 nowMs 通路接进 CandidateSelector', async () => {
      await seedIdentity(identities, 'agy-block');
      await modelBlocks.upsertBlock('agy-block', 'model-a', new Date(T0 + 5_000));

      const selector = new CandidateSelector({
        identities,
        store,
        breakers,
        modelBlocks,
        healthyPods: async () => new Set(['pod-a']),
      });

      // 封锁活跃（until > nowMs）：排除，reason=model_blocked。
      const active = await selector.select({ model: 'model-a', nowMs: T0 });
      expect(active.candidates.map((c) => c.identityId)).not.toContain('agy-block');
      expect(active.excluded).toContainEqual({ identityId: 'agy-block', reason: CANDIDATE_EXCLUSION_REASONS.modelBlocked });

      // 注入 nowMs 跨过 until（到期边界即放行）：身份保留为候选。
      const expired = await selector.select({ model: 'model-a', nowMs: T0 + 5_000 });
      expect(expired.candidates.map((c) => c.identityId)).toContain('agy-block');
      expect(expired.excluded).toHaveLength(0);
    });
  });
});
