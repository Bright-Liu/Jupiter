import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Pool } from 'pg';
import { Redis } from 'ioredis';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  IdentityRepository,
  type PoolIdentityCreateInput,
} from '../../src/scheduling/identity-repository.js';
import {
  type IdentityStateEntry,
  IdentityStateStore,
} from '../../src/scheduling/identity-state-store.js';
import { CandidateSelector } from '../../src/scheduling/candidate-selector.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * CandidateSelector 集成测试（tasks.md 2.2 的选择侧）。
 *
 * - 真实 PG（IdentityRepository）+ 真实 Redis（IdentityStateStore）：PG 字段类与 Redis
 *   状态类排除走真实存储读写，验证的是选择器消费上游的完整链路。
 * - breaker 与模型封锁是注入的最小接口（实现由 403 处置任务落 PG），测试里自建桩按用例
 *   拨动开关，不依赖真实 PG 表。
 * - 每类排除各一例，且每例都配一个健康身份：健康身份必须保留在 candidates，
 *   excluded.reason 与过滤规则一一对应（reason 词汇表由本测试固定，实现与测试同步对齐）。
 * - 全部 select 显式传 nowMs=T0，时间推演不依赖 Date.now，断言稳定。
 */

/** 固定基准时间（毫秒）。 */
const T0 = 1_700_000_000_000;

/** 各用例共用的请求模型；健康身份的 allowedModels 都包含它。 */
const MODEL = 'gemini-2.5-pro';

/** SCAN 遍历并删除全部调度键，让用例之间从空键空间开始（与 state-store 测试同口径）。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'seat:sched:*', 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/** breaker 桩的可拨动状态：pool 与 channel2 两个 scope 各一个开关。 */
interface BreakerStubState {
  pool: boolean;
  channel2: boolean;
}

/** breaker 桩：isBreaked 按可拨动状态返回，满足注入接口的最小形状。 */
function createBreakerStub(state: BreakerStubState = { pool: false, channel2: false }) {
  return {
    state,
    probe: {
      async isBreaked(scope: 'pool' | 'channel:channel2'): Promise<boolean> {
        return scope === 'pool' ? state.pool : state.channel2;
      },
    },
  };
}

/** 模型封锁桩：活跃封锁集合按 `identityId:model` 记录，时间无关（是否到期由用例语义决定）。 */
function createModelBlockStub() {
  const blocked = new Set<string>();
  return {
    blocked,
    probe: {
      // 桩不消费 nowMs：封锁是否活跃由用例直接写集合决定，时间语义在选择器侧与 now 比较。
      async hasActiveBlock(identityId: string, model: string): Promise<boolean> {
        return blocked.has(`${identityId}:${model}`);
      },
    },
  };
}

/** 构造一条完整合法的身份状态条目（缺省为占 Pod 槽位的暖空闲、无 Pod）。 */
function makeStateEntry(overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return {
    state: 'warm_idle',
    pod: null,
    generation: 1,
    updatedAtMs: T0,
    ...overrides,
  };
}

/** 最小合法 create 输入：默认为全健康身份（启用、未冻结、无冷却、有余量），单字段用例覆盖它。 */
function healthyInput(
  identityId: string,
  overrides: Partial<PoolIdentityCreateInput> = {}
): PoolIdentityCreateInput {
  return {
    identityId,
    channel: 'channel2',
    projectRef: 'sample-ge-project',
    credentialRef: `k8s:secret/jupiter/ge-credentials/${identityId}`,
    allowedModels: [MODEL],
    maxConcurrency: 2,
    ...overrides,
  };
}

describe('CandidateSelector（真实 PG + Redis，breaker/模型封锁注入桩）', () => {
  let admin: Client;
  let pool: Pool;
  let redis: Redis;
  let identities: IdentityRepository;
  let store: IdentityStateStore;
  let breakerStub: ReturnType<typeof createBreakerStub>;
  let modelBlockStub: ReturnType<typeof createModelBlockStub>;
  let healthyPods: Set<string>;
  let selector: CandidateSelector;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    redis = new Redis(integrationRedisUrl());
    identities = new IdentityRepository(pool);
    store = new IdentityStateStore({ redis });
  });

  beforeEach(async () => {
    await truncateSchedulingTables(admin);
    await deleteSchedulingKeys(redis);
    // 每个用例重建桩与选择器：breaker 双 scope 关闭、无模型封锁、pod-a/pod-b 健康。
    breakerStub = createBreakerStub();
    modelBlockStub = createModelBlockStub();
    healthyPods = new Set(['pod-a', 'pod-b']);
    selector = new CandidateSelector({
      identities,
      store,
      breakers: breakerStub.probe,
      modelBlocks: modelBlockStub.probe,
      healthyPods: () => Promise.resolve(healthyPods),
    });
  });

  afterAll(async () => {
    await redis.quit();
    await closeDb(pool);
    await admin.end();
  });

  describe('PG 字段类排除', () => {
    it('enabled=false → reason=disabled，健康身份保留', async () => {
      await identities.create(healthyInput('agy-disabled', { enabled: false }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-disabled', reason: 'disabled' }]);
    });

    it('tosFrozen=true → reason=tos_frozen，健康身份保留', async () => {
      await identities.create(healthyInput('agy-tos-frozen', { tosFrozen: true }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-tos-frozen', reason: 'tos_frozen' }]);
    });

    it('cooldownUntil > now → reason=cooldown，健康身份保留', async () => {
      await identities.create(healthyInput('agy-pg-cooldown', { cooldownUntil: new Date(T0 + 60_000) }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-pg-cooldown', reason: 'cooldown' }]);
    });

    it('cooldownUntil 已到点或已过期（<= now）→ 不排除（边界）', async () => {
      await identities.create(healthyInput('agy-cool-now', { cooldownUntil: new Date(T0) }));
      await identities.create(healthyInput('agy-cool-past', { cooldownUntil: new Date(T0 - 1) }));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.excluded).toEqual([]);
      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-cool-now', 'agy-cool-past']);
    });

    it('quotaExhausted=true → reason=quota_exhausted，健康身份保留', async () => {
      await identities.create(healthyInput('agy-quota-out', { quotaExhausted: true }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-quota-out', reason: 'quota_exhausted' }]);
    });
  });

  describe('Redis 状态类排除', () => {
    it('state=frozen → reason=state_frozen，健康身份保留', async () => {
      await identities.create(healthyInput('agy-redis-frozen'));
      await store.setState('agy-redis-frozen', makeStateEntry({ state: 'frozen' }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-redis-frozen', reason: 'state_frozen' }]);
    });

    it('state=cooldown → reason=state_cooldown，健康身份保留', async () => {
      await identities.create(healthyInput('agy-redis-cooldown'));
      await store.setState('agy-redis-cooldown', makeStateEntry({ state: 'cooldown' }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-redis-cooldown', reason: 'state_cooldown' }]);
    });

    it('state=rate_limited 且无冷却字段 → 不再排除（harden-dispatch-state-machine：冷却截止是唯一活跃判据）', async () => {
      // 旧口径（状态位 OR 冷却）已被 D1 取代：状态位不再单独锁死身份，到期后
      // 第一次 select 即放行；状态位迁回归对账 rate_limit_recovered。
      await identities.create(healthyInput('agy-rate-state'));
      await store.setState('agy-rate-state', makeStateEntry({ state: 'rate_limited' }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.excluded).toEqual([]);
      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok', 'agy-rate-state']);
    });

    it('rate429 冷却未到期（cooldownUntilMs > now）→ reason=rate_limited', async () => {
      await identities.create(healthyInput('agy-rate-cool'));
      await store.setRate429Cooldown('agy-rate-cool', T0 + 60_000, T0);
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-rate-cool', reason: 'rate_limited' }]);
    });

    it('rate429 冷却已过截止（cooldownUntilMs <= now）→ 不排除（边界）', async () => {
      await identities.create(healthyInput('agy-rate-past'));
      // 写入一段现在未到的冷却，再把 select 的 now 推进到截止之后：
      // 快照原样返回存储值，由选择侧与 now 比较判活跃性。
      await store.setRate429Cooldown('agy-rate-past', T0 + 60_000, T0);

      const result = await selector.select({ model: MODEL, nowMs: T0 + 120_000 });

      expect(result.excluded).toEqual([]);
      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-rate-past']);
    });
  });

  describe('模型类排除', () => {
    it('请求模型不在 allowedModels → reason=model_mismatch', async () => {
      await identities.create(healthyInput('agy-model-mismatch', { allowedModels: ['gemini-2.5-flash'] }));
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-model-mismatch', reason: 'model_mismatch' }]);
    });

    it('scheduling_model_blocks 该模型未到期 → reason=model_blocked（注入桩）', async () => {
      await identities.create(healthyInput('agy-model-blocked'));
      modelBlockStub.blocked.add(`agy-model-blocked:${MODEL}`);
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([{ identityId: 'agy-model-blocked', reason: 'model_blocked' }]);
    });
  });

  describe('并发与 Pod 排除', () => {
    it('并发满（countInflight >= maxConcurrency）→ reason=concurrency_full', async () => {
      await identities.create(healthyInput('agy-concurrency-full', { maxConcurrency: 2 }));
      await store.acquireInflightLease('agy-concurrency-full', 60_000, T0);
      await store.acquireInflightLease('agy-concurrency-full', 60_000, T0);
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-ok']);
      expect(result.excluded).toEqual([
        { identityId: 'agy-concurrency-full', reason: 'concurrency_full' },
      ]);
    });

    it('并发未满（countInflight < maxConcurrency）→ 保留（边界）', async () => {
      await identities.create(healthyInput('agy-partial', { maxConcurrency: 2 }));
      await store.acquireInflightLease('agy-partial', 60_000, T0);

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.excluded).toEqual([]);
      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-partial']);
    });

    it('所在 Pod 不在健康集合 → reason=pod_unhealthy，健康 Pod 保留', async () => {
      await identities.create(healthyInput('agy-pod-dead'));
      await store.setState('agy-pod-dead', makeStateEntry({ state: 'warm_idle', pod: 'pod-dead' }));
      await identities.create(healthyInput('agy-pod-live'));
      await store.setState('agy-pod-live', makeStateEntry({ state: 'warm_idle', pod: 'pod-b' }));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-pod-live']);
      expect(result.excluded).toEqual([{ identityId: 'agy-pod-dead', reason: 'pod_unhealthy' }]);
    });
  });

  describe('breaker 类排除', () => {
    it('整池熔断 active → 全部排除且 reason=pool_breaked，candidates 为空', async () => {
      await identities.create(healthyInput('agy-pool-a'));
      await identities.create(healthyInput('agy-pool-b'));
      breakerStub.state.pool = true;

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates).toEqual([]);
      expect(result.excluded).toEqual([
        { identityId: 'agy-pool-a', reason: 'pool_breaked' },
        { identityId: 'agy-pool-b', reason: 'pool_breaked' },
      ]);
    });

    it('channel2 熔断 active → channel2 身份 reason=channel_breaked，channel1 身份保留', async () => {
      await identities.create(healthyInput('agy-c2', { channel: 'channel2' }));
      await identities.create(healthyInput('agy-c1', { channel: 'channel1' }));
      breakerStub.state.channel2 = true;

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-c1']);
      expect(result.excluded).toEqual([{ identityId: 'agy-c2', reason: 'channel_breaked' }]);
    });

    it('熔断恢复（两 scope 都 inactive）→ 重新保留', async () => {
      await identities.create(healthyInput('agy-recovered'));
      breakerStub.state.pool = true;
      expect((await selector.select({ model: MODEL, nowMs: T0 })).candidates).toEqual([]);

      breakerStub.state.pool = false;
      const result = await selector.select({ model: MODEL, nowMs: T0 });
      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-recovered']);
      expect(result.excluded).toEqual([]);
    });

    it('整池熔断优先于逐身份规则：有 PG 缺陷的身份也归因 pool_breaked', async () => {
      await identities.create(healthyInput('agy-tos-frozen', { tosFrozen: true }));
      breakerStub.state.pool = true;

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.excluded).toEqual([{ identityId: 'agy-tos-frozen', reason: 'pool_breaked' }]);
    });
  });

  describe('请求级排除与排序', () => {
    it('excludeIdentityId 命中健康身份 → reason=excluded_by_request', async () => {
      await identities.create(healthyInput('agy-ok'));

      const result = await selector.select({ model: MODEL, excludeIdentityId: 'agy-ok', nowMs: T0 });

      expect(result.candidates).toEqual([]);
      expect(result.excluded).toEqual([{ identityId: 'agy-ok', reason: 'excluded_by_request' }]);
    });

    it('candidates 按 identityId 字典序输出（不依赖库层 ORDER BY）', async () => {
      await identities.create(healthyInput('agy-zulu'));
      await identities.create(healthyInput('agy-alpha'));
      await identities.create(healthyInput('agy-mike'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-alpha', 'agy-mike', 'agy-zulu']);
    });
  });

  describe('综合映射', () => {
    it('一次 select 中逐规则排除各一例，reason 与规则一一对应，健康身份保留', async () => {
      // PG 字段类四例。
      await identities.create(healthyInput('agy-disabled', { enabled: false }));
      await identities.create(healthyInput('agy-tos-frozen', { tosFrozen: true }));
      await identities.create(healthyInput('agy-pg-cooldown', { cooldownUntil: new Date(T0 + 60_000) }));
      await identities.create(healthyInput('agy-quota-out', { quotaExhausted: true }));
      // Redis 状态类三例（frozen / cooldown / rate429 冷却）。
      await identities.create(healthyInput('agy-redis-frozen'));
      await store.setState('agy-redis-frozen', makeStateEntry({ state: 'frozen' }));
      await identities.create(healthyInput('agy-redis-cooldown'));
      await store.setState('agy-redis-cooldown', makeStateEntry({ state: 'cooldown' }));
      await identities.create(healthyInput('agy-rate-cool'));
      await store.setRate429Cooldown('agy-rate-cool', T0 + 60_000, T0);
      // 模型类两例（不匹配 / 封锁）。
      await identities.create(healthyInput('agy-model-mismatch', { allowedModels: ['gemini-2.5-flash'] }));
      await identities.create(healthyInput('agy-model-blocked'));
      modelBlockStub.blocked.add(`agy-model-blocked:${MODEL}`);
      // 并发满类。
      await identities.create(healthyInput('agy-concurrency-full', { maxConcurrency: 1 }));
      await store.acquireInflightLease('agy-concurrency-full', 60_000, T0);
      // Pod 不健康类。
      await identities.create(healthyInput('agy-pod-dead'));
      await store.setState('agy-pod-dead', makeStateEntry({ state: 'warm_idle', pod: 'pod-dead' }));
      // 健康身份两个，创建顺序打乱以同时验证字典序。
      await identities.create(healthyInput('agy-z-ok'));
      await identities.create(healthyInput('agy-a-ok'));

      const result = await selector.select({ model: MODEL, nowMs: T0 });

      expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-a-ok', 'agy-z-ok']);
      expect(result.excluded).toEqual([
        { identityId: 'agy-concurrency-full', reason: 'concurrency_full' },
        { identityId: 'agy-disabled', reason: 'disabled' },
        { identityId: 'agy-model-blocked', reason: 'model_blocked' },
        { identityId: 'agy-model-mismatch', reason: 'model_mismatch' },
        { identityId: 'agy-pg-cooldown', reason: 'cooldown' },
        { identityId: 'agy-pod-dead', reason: 'pod_unhealthy' },
        { identityId: 'agy-quota-out', reason: 'quota_exhausted' },
        { identityId: 'agy-rate-cool', reason: 'rate_limited' },
        { identityId: 'agy-redis-cooldown', reason: 'state_cooldown' },
        { identityId: 'agy-redis-frozen', reason: 'state_frozen' },
        { identityId: 'agy-tos-frozen', reason: 'tos_frozen' },
      ]);
    });
  });
});
