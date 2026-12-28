import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { Redis } from 'ioredis';

import {
  buildIdentityInflightKey,
  buildIdentityRateLimitKey,
  buildIdentityStateKey,
} from '@jupiter/contracts';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  IdentityRepository,
  type PoolIdentityCreateInput,
} from '../../src/scheduling/identity-repository.js';
import { PolicyRepository } from '../../src/scheduling/policy-repository.js';
import {
  type IdentityStateEntry,
  IdentityStateStore,
  SCHEDULING_KEY_PREFIX,
} from '../../src/scheduling/identity-state-store.js';
import { StateReconciler } from '../../src/scheduling/state-reconciler.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateBusinessTables,
  type Client,
} from './support.js';

/**
 * StateReconciler 集成测试（tasks.md 1.3：PG 持久标记 → Redis 恢复/对账）。
 *
 * - PG 与 Redis 全真实：隔离实例（DATABASE_URL/REDIS_URL 显式指定，缺省由 support 守卫报错）。
 * - 连接装配遵守 identity-state-store 的约定：一个 store 实例独占一条注入 Redis 连接——
 *   供 reconciler 使用的 store 用独立连接（storeRedis），测试断言与 reconciler 的
 *   SCAN/DEL 原始句柄用另一条（redis）；租约副本场景再各开独立连接（redisA/redisB）。
 * - beforeEach 清业务表 + SCAN 删 `seat:sched:*`，用例之间从空状态开始。
 * - 恢复时间用固定基准 T0 显式传入 restoreFromPg/reconcile，断言不依赖真实时钟；
 *   租约 TTL 过期没有精确完成信号，用轮询等待。
 */

/** 固定基准时间（毫秒）：恢复断言的时间锚，cooldown 未来/过期相对它推演。 */
const T0 = 1_700_000_000_000;

/** 等待条件成立（轮询），超时抛错。TTL 过期没有精确完成信号，用轮询断言。 */
async function waitFor(
  condition: () => Promise<boolean>,
  { timeoutMs = 2_000, stepMs = 20 }: { timeoutMs?: number; stepMs?: number } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

/** 构造一条完整合法的身份状态条目。 */
function makeEntry(overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return {
    state: 'warm_idle',
    pod: 'pod-a',
    generation: 1,
    updatedAtMs: T0,
    ...overrides,
  };
}

/** 最小合法 create 输入：可选字段全部省略，单标记用例在输入上覆盖。 */
function minimalInput(identityId: string): PoolIdentityCreateInput {
  return {
    identityId,
    channel: 'channel2',
    projectRef: 'sample-ge-project',
    credentialRef: `k8s:secret/jupiter/ge-credentials/${identityId}`,
    allowedModels: ['gemini-*'],
    maxConcurrency: 3,
  };
}

/** SCAN 遍历并删除全部调度键，让用例之间从空键空间开始。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'seat:sched:*', 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

describe('StateReconciler（真实 PG + Redis）', () => {
  let admin: Client;
  let pool: Pool;
  let redis: Redis;
  let storeRedis: Redis;
  let identities: IdentityRepository;
  let policies: PolicyRepository;
  let store: IdentityStateStore;
  let reconciler: StateReconciler;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    redis = new Redis(integrationRedisUrl());
    storeRedis = new Redis(integrationRedisUrl());
    identities = new IdentityRepository(pool);
    policies = new PolicyRepository(pool);
    // 装配约定：一个 store 实例独占一条 Redis 连接；reconciler 的原始 SCAN/DEL 句柄用另一条。
    store = new IdentityStateStore({ redis: storeRedis });
    reconciler = new StateReconciler({ identities, policy: policies, store, redis });
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    await deleteSchedulingKeys(redis);
  });

  afterAll(async () => {
    await closeDb(pool);
    await redis.quit();
    await storeRedis.quit();
    await admin.end();
  });

  describe('重启恢复（restoreFromPg）', () => {
    it('条款冻结：PG tos_frozen=true 强制覆盖 Redis busy 残留为 frozen，restoredFrozen=1', async () => {
      await identities.create(minimalInput('agy-tos'));
      await identities.update('agy-tos', { tosFrozen: true });
      // 模拟重启前的运行态残留：Redis 还停在 busy（pod-a，代次 3）。
      const stale = makeEntry({ state: 'busy', pod: 'pod-a', generation: 3 });
      await store.setState('agy-tos', stale);

      const report = await reconciler.restoreFromPg(T0);

      expect(report.restoredFrozen).toBe(1);
      expect(report.restoredCooldown).toBe(0);
      expect(report.seededReserve).toBe(0);
      // PG 是持久权威：busy 残留被覆盖为 frozen；代次在残留值之上单调 +1，pod 清空。
      await expect(store.getState('agy-tos')).resolves.toEqual({
        state: 'frozen',
        pod: null,
        generation: 4,
        updatedAtMs: T0,
      });
    });

    it('enabled=false 等价冻结：强制写 frozen 且计入 restoredFrozen', async () => {
      await identities.create({ ...minimalInput('agy-disabled'), enabled: false });

      const report = await reconciler.restoreFromPg(T0);

      expect(report.restoredFrozen).toBe(1);
      expect(report.restoredCooldown).toBe(0);
      await expect(store.getState('agy-disabled')).resolves.toMatchObject({
        state: 'frozen',
        pod: null,
      });
    });

    it('冷却截止在未来：恢复 cooldown（pod=null），restoredCooldown=1', async () => {
      await identities.create({ ...minimalInput('agy-cd-future'), cooldownUntil: new Date(T0 + 3_600_000) });

      const report = await reconciler.restoreFromPg(T0);

      expect(report.restoredCooldown).toBe(1);
      expect(report.restoredFrozen).toBe(0);
      expect(report.seededReserve).toBe(0);
      await expect(store.getState('agy-cd-future')).resolves.toEqual({
        state: 'cooldown',
        pod: null,
        generation: 1,
        updatedAtMs: T0,
      });
    });

    it('cooldown_until 已过期：不恢复 cooldown，Redis 空时走播种 reserve 分支', async () => {
      await identities.create({ ...minimalInput('agy-cd-past'), cooldownUntil: new Date(T0 - 1_000) });

      const report = await reconciler.restoreFromPg(T0);

      expect(report.restoredCooldown).toBe(0);
      expect(report.seededReserve).toBe(1);
      await expect(store.getState('agy-cd-past')).resolves.toEqual({
        state: 'reserve',
        pod: null,
        generation: 1,
        updatedAtMs: T0,
      });
    });

    it('quota_exhausted=true 恢复为 cooldown（pod=null），与冻结优先级不混淆', async () => {
      await identities.create({ ...minimalInput('agy-quota'), quotaExhausted: true });

      const report = await reconciler.restoreFromPg(T0);

      expect(report.restoredCooldown).toBe(1);
      expect(report.restoredFrozen).toBe(0);
      await expect(store.getState('agy-quota')).resolves.toMatchObject({
        state: 'cooldown',
        pod: null,
      });
    });

    it('冻结优先于冷却：tos_frozen 与 cooldown_until 未来并存时只写 frozen', async () => {
      await identities.create({
        ...minimalInput('agy-frozen-and-cd'),
        tosFrozen: true,
        cooldownUntil: new Date(T0 + 3_600_000),
      });

      const report = await reconciler.restoreFromPg(T0);

      expect(report.restoredFrozen).toBe(1);
      expect(report.restoredCooldown).toBe(0);
      await expect(store.getState('agy-frozen-and-cd')).resolves.toMatchObject({ state: 'frozen' });
    });

    it('正常身份 Redis 空时播种 reserve（generation=1），seededReserve=1', async () => {
      await identities.create(minimalInput('agy-normal'));

      const report = await reconciler.restoreFromPg(T0);

      expect(report.seededReserve).toBe(1);
      expect(report.restoredFrozen).toBe(0);
      expect(report.restoredCooldown).toBe(0);
      await expect(store.getState('agy-normal')).resolves.toEqual({
        state: 'reserve',
        pod: null,
        generation: 1,
        updatedAtMs: T0,
      });
    });

    it('正常身份 Redis 已有 warm_idle 时保留不动（运行态 Redis 权威，不覆盖不计数）', async () => {
      await identities.create(minimalInput('agy-warm'));
      const warm = makeEntry({ state: 'warm_idle', pod: 'pod-b', generation: 5, updatedAtMs: T0 - 500 });
      await store.setState('agy-warm', warm);

      const report = await reconciler.restoreFromPg(T0);

      expect(report.seededReserve).toBe(0);
      expect(report.restoredFrozen).toBe(0);
      expect(report.restoredCooldown).toBe(0);
      // 原样保留：值、pod、代次、更新时刻都不被恢复流程改写。
      await expect(store.getState('agy-warm')).resolves.toEqual(warm);
    });

    it('策略不丢失：put 后用全新实例（模拟重启）读取数据与 version 不变，checkedPolicy=true', async () => {
      const samplePolicy = { rateLimitWindowMs: 600_000, rateLimitThreshold: 2 };
      const put = await policies.put(samplePolicy, 'admin-1');
      expect(put.version).toBe(1);

      // 全新连接 + 全新实例模拟进程重启：PG 行不丢，恢复流程读得到。
      const databaseUrl = integrationDatabaseUrl();
      const restartPool = await createDb({ databaseUrl });
      const restartRedis = new Redis(integrationRedisUrl());
      const restartStoreRedis = new Redis(integrationRedisUrl());
      try {
        const restartIdentities = new IdentityRepository(restartPool);
        const restartPolicies = new PolicyRepository(restartPool);
        const restartStore = new IdentityStateStore({ redis: restartStoreRedis });
        const restartReconciler = new StateReconciler({
          identities: restartIdentities,
          policy: restartPolicies,
          store: restartStore,
          redis: restartRedis,
        });

        const loaded = await restartPolicies.get();
        expect(loaded).toEqual(put);
        expect(loaded?.policyData).toEqual(samplePolicy);
        expect(loaded?.version).toBe(1);

        const report = await restartReconciler.restoreFromPg(T0);
        expect(report.checkedPolicy).toBe(true);
      } finally {
        await closeDb(restartPool);
        await restartRedis.quit();
        await restartStoreRedis.quit();
      }
    });

    it('策略从未初始化时 checkedPolicy=false（语义：global 策略行不可读）', async () => {
      const report = await reconciler.restoreFromPg(T0);
      expect(report.checkedPolicy).toBe(false);
    });
  });

  describe('旧 Pod 过期租约释放不了新占用（核心场景，双副本真实连接）', () => {
    it('A 短 TTL 租约崩溃过期 → B 接管新租约 → A 拿旧 leaseId release=false 且 B 租约完好', async () => {
      // 两个副本各自独占一条连接、各自一个 store 实例（装配约定）。
      const redisA = new Redis(integrationRedisUrl());
      const redisB = new Redis(integrationRedisUrl());
      const storeA = new IdentityStateStore({ redis: redisA });
      const storeB = new IdentityStateStore({ redis: redisB });
      try {
        // A 副本占一个 200ms 短 TTL 租约后崩溃（不释放）。
        const leaseA = await storeA.acquireInflightLease('agy-lease-race', 200);
        expect(leaseA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        // 租约外置共享：B 副本立即可见 A 的占用。
        await expect(storeB.countInflight('agy-lease-race')).resolves.toBe(1);

        await waitFor(async () => (await storeB.countInflight('agy-lease-race')) === 0, {
          timeoutMs: 2_000,
        });

        // B 副本接管：acquire 新租约（服务端新 UUID，与 A 的旧 leaseId 不同）。
        const leaseB = await storeB.acquireInflightLease('agy-lease-race', 60_000);
        expect(leaseB).not.toBe(leaseA);
        await expect(storeB.countInflight('agy-lease-race')).resolves.toBe(1);

        // A 复活后拿旧 leaseId 释放：存储层必须拒绝（返回 false），绝不影响 B 的新租约。
        await expect(storeA.releaseInflightLease('agy-lease-race', leaseA)).resolves.toBe(false);
        await expect(storeB.countInflight('agy-lease-race')).resolves.toBe(1);
        // HGETALL 必含 B 的 field：旧租约的 field 未被复活或误删。
        // 用 toContain 而非精确相等：waitFor 按测试进程时钟做读侧过滤判过期，而 Redis 按键级
        // TTL（服务器时钟）回收整个 Hash；若 B 的 acquire 恰落在这两个时钟的间隙里，A 的过期
        // field 会被 PEXPIRE 60_000 的新哈希带走共存——这是 store 契约允许的合法行为
        // （countInflight 读侧过滤不做破坏性清理，键级 TTL 跟随最近一次 acquire）。
        const fields = Object.keys(
          await redisB.hgetall(SCHEDULING_KEY_PREFIX + buildIdentityInflightKey('agy-lease-race'))
        );
        expect(fields).toContain(leaseB);
      } finally {
        await redisA.quit();
        await redisB.quit();
      }
    });
  });

  describe('孤儿清理（reconcile = restoreFromPg + 幽灵身份键回收）', () => {
    it('PG 查无的身份 state/inflight/rate429 三键全删，removedOrphans=1；真实身份键不受影响', async () => {
      // 真实身份：PG 有登记，三键齐全（经 store 正本写入）。
      await identities.create(minimalInput('agy-real'));
      await store.setState('agy-real', makeEntry({ state: 'busy', pod: 'pod-a', generation: 2 }));
      await store.acquireInflightLease('agy-real', 60_000);
      await store.recordRate429('agy-real', 60_000);

      // 幽灵身份：PG 无登记，三键直接写入 Redis（模拟身份被删后的残留占用）。
      const ghostState = SCHEDULING_KEY_PREFIX + buildIdentityStateKey('ghost-001');
      const ghostInflight = SCHEDULING_KEY_PREFIX + buildIdentityInflightKey('ghost-001');
      const ghostRate429 = SCHEDULING_KEY_PREFIX + buildIdentityRateLimitKey('ghost-001');
      await redis.set(ghostState, JSON.stringify(makeEntry({ state: 'busy', generation: 1 })));
      await redis.hset(ghostInflight, 'stale-lease', String(T0 + 60_000));
      await redis.hset(ghostRate429, 'count', '1');

      const report = await reconciler.reconcile(T0);

      expect(report.removedOrphans).toBe(1);
      // 幽灵三键全删。
      expect(await redis.exists(ghostState, ghostInflight, ghostRate429)).toBe(0);
      // 真实身份的三键原样保留（state 值不变、租约仍存活、429 计数仍在）。
      await expect(store.getState('agy-real')).resolves.toEqual(
        makeEntry({ state: 'busy', pod: 'pod-a', generation: 2 })
      );
      await expect(store.countInflight('agy-real', T0 + 1)).resolves.toBe(1);
      await expect((await store.getRate429('agy-real', T0 + 1)).count).toBe(1);
    });

    it('无孤儿时 removedOrphans=0；restore 部分照常执行（正常身份播种 reserve）', async () => {
      await identities.create(minimalInput('agy-clean'));

      const report = await reconciler.reconcile(T0);

      expect(report.removedOrphans).toBe(0);
      expect(report.seededReserve).toBe(1);
      await expect(store.getState('agy-clean')).resolves.toMatchObject({ state: 'reserve' });
    });
  });
});

describe('StateReconciler 死节点重置与限速迁回（真实 PG + Redis，harden-dispatch-state-machine 3.2/5.3）', () => {
  let redisDead: Redis;
  let redisReconciler: Redis;
  let adminDead: Client;
  let poolDead: Pool;
  let storeDead: IdentityStateStore;
  let identitiesDead: IdentityRepository;
  let reconcilerDead: StateReconciler;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    adminDead = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(adminDead);
    await runMigrations({ databaseUrl });
    poolDead = await createDb({ databaseUrl });
    redisDead = new Redis(integrationRedisUrl());
    redisReconciler = new Redis(integrationRedisUrl());
    identitiesDead = new IdentityRepository(poolDead);
    // 装配约定：store 独占一条连接，reconciler 的 SCAN/DEL 句柄用另一条。
    storeDead = new IdentityStateStore({ redis: redisDead });
    reconcilerDead = new StateReconciler({
      identities: identitiesDead,
      policy: new PolicyRepository(poolDead),
      store: storeDead,
      redis: redisReconciler,
    });
  });

  beforeEach(async () => {
    await truncateBusinessTables(adminDead);
    await deleteSchedulingKeys(redisDead);
  });

  afterAll(async () => {
    await redisDead?.quit();
    await redisReconciler?.quit();
    if (poolDead !== undefined) await closeDb(poolDead);
    await adminDead?.end();
  });

  it('死 pod busy 且零存活租约 → 重置为 reserve pod=null，deadPodResets=1', async () => {
    await identitiesDead.create(minimalInput('agy-dead-pod'));
    await storeDead.setState('agy-dead-pod', makeEntry({ state: 'busy', pod: 'pod-gone', generation: 4 }));

    const report = await reconcilerDead.reconcile(T0, { healthyPods: new Set(['pod-live']) });

    expect(report.deadPodResets).toBe(1);
    const entry = await storeDead.getState('agy-dead-pod');
    expect(entry?.state).toBe('reserve');
    expect(entry?.pod).toBeNull();
    expect(entry?.generation).toBe(5);
  });

  it('死 pod 但有未过期租约 → 跳过重置（在途回合保护）', async () => {
    await identitiesDead.create(minimalInput('agy-dead-busy'));
    await storeDead.setState('agy-dead-busy', makeEntry({ state: 'busy', pod: 'pod-gone', generation: 2 }));
    await storeDead.acquireInflightLease('agy-dead-busy', 60_000, T0);

    const report = await reconcilerDead.reconcile(T0, { healthyPods: new Set(['pod-live']) });

    expect(report.deadPodResets).toBe(0);
    const entry = await storeDead.getState('agy-dead-busy');
    expect(entry?.state).toBe('busy');
    expect(entry?.pod).toBe('pod-gone');
  });

  it('空健康集合与 null 健康集合 → 全部跳过（fail-open，不批量重置）', async () => {
    await identitiesDead.create(minimalInput('agy-empty-1'));
    await identitiesDead.create(minimalInput('agy-empty-2'));
    await storeDead.setState('agy-empty-1', makeEntry({ state: 'busy', pod: 'pod-gone', generation: 1 }));
    await storeDead.setState('agy-empty-2', makeEntry({ state: 'busy', pod: 'pod-gone', generation: 1 }));

    const emptyReport = await reconcilerDead.reconcile(T0, { healthyPods: new Set() });
    expect(emptyReport.deadPodResets).toBe(0);
    expect((await storeDead.getState('agy-empty-1'))?.state).toBe('busy');

    const nullReport = await reconcilerDead.reconcile(T0, { healthyPods: null });
    expect(nullReport.deadPodResets).toBe(0);
    expect((await storeDead.getState('agy-empty-2'))?.state).toBe('busy');
  });

  it('rate_limited 到期迁回：pod 非空写 warm_idle 保留原 pod，generation+1，rateLimitRecovered=1', async () => {
    await identitiesDead.create(minimalInput('agy-rate-recover'));
    await storeDead.setState('agy-rate-recover', makeEntry({ state: 'rate_limited', pod: 'pod-a', generation: 6 }));

    const report = await reconcilerDead.reconcile(T0);

    expect(report.rateLimitRecovered).toBe(1);
    const entry = await storeDead.getState('agy-rate-recover');
    expect(entry?.state).toBe('warm_idle');
    expect(entry?.pod).toBe('pod-a');
    expect(entry?.generation).toBe(7);
    // 只写 state 键：inflight HASH 的 field 不被触碰（预置一个存活租约后核对）。
  });

  it('到期后出现新的活跃冷却（截止 > now）→ 跳过迁回', async () => {
    await identitiesDead.create(minimalInput('agy-rate-active'));
    await storeDead.setState('agy-rate-active', makeEntry({ state: 'rate_limited', pod: 'pod-a', generation: 2 }));
    await storeDead.setRate429Cooldown('agy-rate-active', T0 + 60_000, T0);

    const report = await reconcilerDead.reconcile(T0);

    expect(report.rateLimitRecovered).toBe(0);
    expect((await storeDead.getState('agy-rate-active'))?.state).toBe('rate_limited');
  });

  it('rate_limited 且 pod 为空 → 写 reserve pod=null', async () => {
    await identitiesDead.create(minimalInput('agy-rate-nopod'));
    await storeDead.setState('agy-rate-nopod', makeEntry({ state: 'rate_limited', pod: null, generation: 1 }));

    const report = await reconcilerDead.reconcile(T0);

    expect(report.rateLimitRecovered).toBe(1);
    const entry = await storeDead.getState('agy-rate-nopod');
    expect(entry?.state).toBe('reserve');
    expect(entry?.pod).toBeNull();
  });
});
