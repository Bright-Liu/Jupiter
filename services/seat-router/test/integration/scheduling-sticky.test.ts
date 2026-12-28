import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import type { Client, Pool } from 'pg';

import { buildStickyKey, computeSessionDigest, SESSION_DIGEST_PATTERN } from '@jupiter/contracts';

import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { type StickyBinding, IdentityStateStore, SCHEDULING_KEY_PREFIX } from '../../src/scheduling/identity-state-store.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import { resolveSessionKey, type SchedulingSessionKey } from '../../src/scheduling/session-resolver.js';
import { StickyManager } from '../../src/scheduling/sticky-manager.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * StickyManager 集成测试（tasks.md 2.1：粘滞查询与重绑定）。
 *
 * - 真实 Redis：三条独立连接建三个 IdentityStateStore（store 纪律：一实例独占一连接），
 *   副本 B 用与副本 A 不同的连接验证「状态外置跨副本生效」。
 * - 真实 PostgreSQL：scheduling_events 经 20261224000001 迁移建表，验证 sticky_rebind 事件落库。
 * - TTL 用注入短 stickyTtlMs（150ms）+ 轮询验证，不等真实默认时长。
 * - beforeEach SCAN 删除 `seat:sched:*` 并 TRUNCATE 调度表，用例之间从空状态开始。
 * - 客户端可控输入红线钉子（计划 Review Focus 1）：bind 后断言 Redis 键名只含 32 hex digest，
 *   原始 sessionId 既不在键名也不在值中。
 */

/** 固定调用方/身份样本。 */
const CALLER_A = 'new-api-1';
const CALLER_B = 'other-caller';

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

/** 固定基准时间（毫秒）：绑定值断言的时间锚。 */
const T0 = 1_700_000_000_000;

/** SCAN 遍历并删除全部调度键，让用例之间从空键空间开始（三条连接同一 Redis，删一次即可）。 */
async function deleteSchedulingKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'seat:sched:*', 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

describe('StickyManager（真实 Redis + PG）', () => {
  let redisA: Redis;
  let redisB: Redis;
  let redisTtl: Redis;
  let admin: Client;
  let pool: Pool;
  let events: SchedulingEventRepository;
  let managerA: StickyManager;
  let managerB: StickyManager;
  let managerTtl: StickyManager;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    events = new SchedulingEventRepository(pool);

    const redisUrl = integrationRedisUrl();
    redisA = new Redis(redisUrl);
    redisB = new Redis(redisUrl);
    redisTtl = new Redis(redisUrl);
    await redisA.set('probe', 'ok');
    await redisA.del('probe');

    // 三个 store 实例三条独立连接（identity-state-store.ts 装配纪律）；TTL 副本注入短时长。
    const storeA = new IdentityStateStore({ redis: redisA });
    const storeB = new IdentityStateStore({ redis: redisB });
    const storeTtl = new IdentityStateStore({ redis: redisTtl, stickyTtlMs: 150 });
    managerA = new StickyManager({ store: storeA, events });
    managerB = new StickyManager({ store: storeB, events });
    managerTtl = new StickyManager({ store: storeTtl, events });
  });

  beforeEach(async () => {
    await deleteSchedulingKeys(redisA);
    await truncateSchedulingTables(admin);
  });

  afterAll(async () => {
    await Promise.all([redisA.quit(), redisB.quit(), redisTtl.quit()]);
    await closeDb(pool);
    await admin.end();
  });

  describe('bind→resolve 往返与键红线', () => {
    it('bind 返回 generation=1 的完整绑定，resolve 查回同一绑定', async () => {
      const key = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_raw_abc' });
      const bound = await managerA.bind(key, 'agy-001', 'upstream-acp-1', {
        reason: 'first_dispatch',
        callerId: CALLER_A,
      });

      expect(bound).toEqual({
        identityId: 'agy-001',
        upstreamSessionId: 'upstream-acp-1',
        generation: 1,
        boundAtMs: expect.any(Number),
      } satisfies StickyBinding);
      await expect(managerA.resolveBinding(key)).resolves.toEqual(bound);
    });

    it('upstreamSessionId 缺省落 null（首次会话尚无上游会话号）', async () => {
      const key = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_no_upstream' });
      const bound = await managerA.bind(key, 'agy-001', undefined, {
        reason: 'first_dispatch',
        callerId: CALLER_A,
      });
      expect(bound.upstreamSessionId).toBeNull();
      await expect(managerA.resolveBinding(key)).resolves.toMatchObject({ upstreamSessionId: null });
    });

    it('键红线：Redis 键名只含 32 hex digest，原始 sessionId 不在键名也不在值中', async () => {
      const rawSessionId = 'sess_super_secret_raw_id_12345';
      const key = resolveSessionKey({ callerId: CALLER_A, sessionId: rawSessionId });
      await managerA.bind(key, 'agy-001', 'upstream-acp-1', { reason: 'first_dispatch', callerId: CALLER_A });

      const keys = await redisA.keys('seat:sched:sticky:*');
      expect(keys).toHaveLength(1);
      const keyName = keys[0] ?? '';

      // 键名结构 = 部署前缀 + contracts buildStickyKey（callerId 段 + 32 hex digest 段）。
      const digest = key.sessionDigest;
      expect(digest).toMatch(SESSION_DIGEST_PATTERN);
      expect(digest).toBe(computeSessionDigest([rawSessionId]));
      expect(keyName).toBe(SCHEDULING_KEY_PREFIX + buildStickyKey(CALLER_A, digest));
      // 原文不进键：键名与值都不含原始 sessionId。
      expect(keyName).not.toContain(rawSessionId);
      const storedValue = await redisA.get(keyName);
      expect(storedValue).not.toContain(rawSessionId);
    });

    it('resolve 不存在的键返回 null', async () => {
      const key = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_missing' });
      await expect(managerA.resolveBinding(key)).resolves.toBeNull();
    });
  });

  describe('跨副本命中', () => {
    it('副本 B（独立连接的第二个 IdentityStateStore 实例）读到副本 A 写入的绑定', async () => {
      const key = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_shared' });
      const bound = await managerA.bind(key, 'agy-007', 'upstream-acp-shared', {
        reason: 'first_dispatch',
        callerId: CALLER_A,
      });

      // 副本 B 走自己的 Redis 连接与 store 实例：状态外置后命中同一绑定（spec：跨服务副本生效）。
      await expect(managerB.resolveBinding(key)).resolves.toEqual(bound);
      // 共享的是同一 Redis 键空间：只存在这一个键，不是两份副本各自的数据。
      expect(await redisA.keys('seat:sched:sticky:*')).toHaveLength(1);
    });
  });

  describe('caller 隔离', () => {
    it('不同 callerId 同 digest 的键互相隔离：一方的绑定对另一方不可见', async () => {
      const keyA = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_same_digest' });
      const keyB = resolveSessionKey({ callerId: CALLER_B, sessionId: 'sess_same_digest' });
      // digest 由 sessionId 决定：两 caller 的 sessionDigest 相同，隔离只靠 callerId 段承担。
      expect(keyA.sessionDigest).toBe(keyB.sessionDigest);

      await managerA.bind(keyA, 'agy-001', null, { reason: 'first_dispatch', callerId: CALLER_A });
      await expect(managerB.resolveBinding(keyB)).resolves.toBeNull();

      await managerB.bind(keyB, 'agy-002', null, { reason: 'first_dispatch', callerId: CALLER_B });
      await expect(managerA.resolveBinding(keyA)).resolves.toMatchObject({
        identityId: 'agy-001',
        generation: 1,
      });
      await expect(managerB.resolveBinding(keyB)).resolves.toMatchObject({
        identityId: 'agy-002',
        generation: 1,
      });

      // clear 一方不影响另一方。
      await managerA.clear(keyA);
      await expect(managerA.resolveBinding(keyA)).resolves.toBeNull();
      await expect(managerB.resolveBinding(keyB)).resolves.toMatchObject({ identityId: 'agy-002' });
    });
  });

  describe('重绑定与 sticky_rebind 事件', () => {
    it('首次 bind 不记事件；替换已有绑定记 sticky_rebind（reason、前后 identityId、count 随代次递增）', async () => {
      const key: SchedulingSessionKey = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_rebind' });

      await managerA.bind(key, 'agy-001', 'upstream-acp-1', { reason: 'first_dispatch', callerId: CALLER_A });
      const afterFirst = await events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 });
      expect(afterFirst.total).toBe(0);

      const rebound = await managerA.bind(key, 'agy-002', 'upstream-acp-2', {
        reason: 'identity_quota_exhausted',
        correlationId: 'corr-rebind-1',
        callerId: CALLER_A,
      });
      expect(rebound.generation).toBe(2);

      const page = await events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 });
      expect(page.total).toBe(1);
      const event = page.events[0];
      expect(event).toBeDefined();
      if (!event) throw new Error('expected one sticky_rebind event');
      expect(event.kind).toBe('sticky_rebind');
      expect(event.reason).toBe('identity_quota_exhausted');
      expect(event.identityId).toBe('agy-002');
      expect(event.callerId).toBe(CALLER_A);
      expect(event.correlationId).toBe('corr-rebind-1');
      expect(event.beforeState).toBe('agy-001');
      expect(event.afterState).toBe('agy-002');
      // count = 新 generation - 1 = 第 N 次重绑定。
      expect(event.details).toEqual({ count: 1 });

      const reboundAgain = await managerA.bind(key, 'agy-003', null, {
        reason: 'identity_tos_frozen',
        callerId: CALLER_A,
      });
      expect(reboundAgain.generation).toBe(3);
      const afterSecond = await events.list({ kind: 'sticky_rebind', limit: 10, offset: 0 });
      expect(afterSecond.total).toBe(2);
      const secondEvent = afterSecond.events[1];
      expect(secondEvent).toBeDefined();
      if (!secondEvent) throw new Error('expected second sticky_rebind event');
      expect(secondEvent.beforeState).toBe('agy-002');
      expect(secondEvent.afterState).toBe('agy-003');
      expect(secondEvent.details).toEqual({ count: 2 });

      // 重绑定后 resolve 指向新身份与新代次。
      await expect(managerA.resolveBinding(key)).resolves.toMatchObject({
        identityId: 'agy-003',
        generation: 3,
      });
    });
  });

  describe('clear 与 TTL 过期', () => {
    it('clear 后 resolve 为 null，且重复 clear 幂等不抛错', async () => {
      const key = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_clear' });
      await managerA.bind(key, 'agy-001', null, { reason: 'first_dispatch', callerId: CALLER_A });
      await expect(managerA.resolveBinding(key)).resolves.toMatchObject({ identityId: 'agy-001' });

      await managerA.clear(key);
      await expect(managerA.resolveBinding(key)).resolves.toBeNull();
      // DEL 天然幂等：键已不存在时再次 clear 为 no-op。
      await expect(managerA.clear(key)).resolves.toBeUndefined();
      await expect(managerA.resolveBinding(key)).resolves.toBeNull();
    });

    it('同一绑定 TTL 过期后 resolve 为 null（注入 stickyTtlMs=150ms）', async () => {
      const key = resolveSessionKey({ callerId: CALLER_A, sessionId: 'sess_ttl' });
      await managerTtl.bind(key, 'agy-ttl-1', null, { reason: 'first_dispatch', callerId: CALLER_A });
      await expect(managerTtl.resolveBinding(key)).resolves.toMatchObject({ identityId: 'agy-ttl-1' });

      await waitFor(async () => (await managerTtl.resolveBinding(key)) === null);
      await expect(managerTtl.resolveBinding(key)).resolves.toBeNull();
    });
  });
});

describe('renewStickyBinding 命中续期（真实 Redis，harden-dispatch-state-machine 7.1）', () => {
  let redis: Redis;
  let store: IdentityStateStore;

  beforeAll(async () => {
    redis = new Redis(integrationRedisUrl());
    // 短 TTL（300ms）：不用等真实 30 分钟即可观测 PEXPIRE 顺延。
    store = new IdentityStateStore({ redis, stickyTtlMs: 300 });
  });

  afterAll(async () => {
    await redis.quit();
  });

  beforeEach(async () => {
    await deleteSchedulingKeys(redis);
  });

  it('存在键 TTL 被重置且 JSON 值逐字段不变', async () => {
    const callerId = 'caller-renew';
    const digest = computeSessionDigest(['sess-renew']);
    const stickyKey = SCHEDULING_KEY_PREFIX + buildStickyKey(callerId, digest);
    const binding = {
      identityId: 'agy-renew',
      upstreamSessionId: 'acp-1',
      generation: 3,
      boundAtMs: T0,
    };
    await store.setStickyBinding(callerId, digest, binding);
    // 消耗一部分 TTL 后再续期：PTTL 明显低于初始 300。
    await new Promise((resolve) => setTimeout(resolve, 120));
    const beforePttl = await redis.pttl(stickyKey);
    expect(beforePttl).toBeGreaterThan(0);
    expect(beforePttl).toBeLessThan(300);

    await store.renewStickyBinding(callerId, digest);

    const afterPttl = await redis.pttl(stickyKey);
    expect(afterPttl).toBeGreaterThan(beforePttl);
    expect(JSON.parse(await redis.get(stickyKey) ?? 'null')).toEqual(binding);
  });

  it('不存在键续期为 no-op 不抛错（Redis 返回 0）', async () => {
    await expect(
      store.renewStickyBinding('caller-none', computeSessionDigest(['none']))
    ).resolves.toBeUndefined();
    expect(
      await redis.exists(SCHEDULING_KEY_PREFIX + buildStickyKey('caller-none', computeSessionDigest(['none'])))
    ).toBe(0);
  });
});
