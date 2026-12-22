import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  CONCURRENCY_LEASE_TTL_MS,
  CONCURRENCY_RENEW_INTERVAL_MS,
  ConcurrencyLimiter,
} from '../../src/admission/concurrency-limiter.js';
import type { AdmissionRedis } from '../../src/admission/redis.js';
import { closeAdmissionRedis, createAdmissionRedis, waitForAdmissionReady } from '../../src/admission/redis.js';
import { deleteConcurrencyKeys, integrationRedisUrl } from './support.js';

/**
 * 并发租约集成测试（specs/caller-access「并发回合限制」、design.md §6「并发使用 hash 租约」）。
 *
 * - Step 1：limit=1 时第一个 acquire 占位、第二个被拒；release（含重复调用）幂等释放。
 * - Step 2 契约：Hash field=leaseId（服务端内部生成）、value=过期毫秒时间；准入脚本清理过期
 *   field；TTL 15 分钟、每 60 秒续期（测试用短 TTL/短间隔验证，不等真实时长）；
 *   崩溃未释放的租约在 TTL 过后被下一次准入自动回收。
 * - 故障语义：acquire 失败快速重试一次（同一 leaseId，幂等重写同一 field）、错误上抛；
 *   release 失败不向调用方抛错（租约靠 TTL 兜底回收）。
 */

/** 固定基准时间（毫秒），窗口推演基于它，避免依赖 Date.now 造成断言不稳定。 */
const T0 = 1_700_000_000_000;

/** 等待条件成立（轮询），超时抛错。abort 等异步释放路径没有精确完成信号，用轮询断言。 */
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

describe('ConcurrencyLimiter.acquire / release（真实 Redis hash 租约）', () => {
  let redis: ReturnType<typeof createAdmissionRedis>;
  let limiter: ConcurrencyLimiter;

  beforeAll(async () => {
    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);
    limiter = new ConcurrencyLimiter({ redis });
  });

  beforeEach(async () => {
    await deleteConcurrencyKeys(redis);
  });

  afterAll(async () => {
    await closeAdmissionRedis(redis);
  });

  it('limit=1：第一个 acquire allowed 且返回 UUID 形态 leaseId，第二个 rejected 且 retryAfter>=1', async () => {
    const first = await limiter.acquire('conc-basic', 1, T0);
    if (!first.allowed) throw new Error('first acquire should be allowed');
    expect(first.leaseId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    const second = await limiter.acquire('conc-basic', 1, T0 + 1);
    expect(second).toEqual({ allowed: false, retryAfter: expect.any(Number) });
    if (second.allowed) throw new Error('second acquire should be rejected');
    expect(Number.isInteger(second.retryAfter)).toBe(true);
    expect(second.retryAfter).toBeGreaterThanOrEqual(1);
  });

  it('release 释放名额；重复 release 幂等不报错；释放后新请求通过（spec「并发名额释放」）', async () => {
    const first = await limiter.acquire('conc-release', 1, T0);
    if (!first.allowed) throw new Error('first acquire should be allowed');
    await expect(limiter.acquire('conc-release', 1, T0 + 1)).resolves.toEqual({
      allowed: false,
      retryAfter: expect.any(Number),
    });

    // release 是幂等的：同一 leaseId 释放两次，第二次 HDEL 命中 0 个 field 也不报错。
    await expect(limiter.release('conc-release', first.leaseId)).resolves.toBeUndefined();
    await expect(limiter.release('conc-release', first.leaseId)).resolves.toBeUndefined();

    await expect(limiter.acquire('conc-release', 1, T0 + 2)).resolves.toEqual({
      allowed: true,
      leaseId: expect.any(String),
    });
  });

  it('键与字段约定：HASH seat:conc:{callerId}，field=服务端生成的 leaseId，value=未来的过期毫秒时间', async () => {
    const result = await limiter.acquire('conc-shape', 5, T0);
    if (!result.allowed) throw new Error('acquire should be allowed');

    expect(await redis.hlen('seat:conc:conc-shape')).toBe(1);
    const entries = await redis.hgetall('seat:conc:conc-shape');
    const expireAt = entries[result.leaseId];
    expect(expireAt).toBeDefined();
    expect(Number(expireAt)).toBe(T0 + CONCURRENCY_LEASE_TTL_MS);
    expect(Number(expireAt)).toBeGreaterThan(T0);
  });

  it('崩溃回收：持有租约的进程「崩溃」未 release，TTL 过后下一次准入自动清理（spec「服务实例崩溃后的租约恢复」）', async () => {
    const shortLimiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 300 });
    await expect(shortLimiter.acquire('conc-crash', 1)).resolves.toEqual({
      allowed: true,
      leaseId: expect.any(String),
    });

    // 模拟崩溃：不调用 release，直接丢弃 limiter。TTL 内名额仍被占用。
    await expect(shortLimiter.acquire('conc-crash', 1)).resolves.toEqual({
      allowed: false,
      retryAfter: expect.any(Number),
    });

    // TTL（300ms）过后，准入脚本清理过期 field，名额自动恢复。
    await waitFor(async () => (await redis.hlen('seat:conc:conc-crash')) === 0);
    await expect(shortLimiter.acquire('conc-crash', 1)).resolves.toEqual({
      allowed: true,
      leaseId: expect.any(String),
    });
  });

  it('两个独立 limiter 实例（独立连接）共享同一 hash（spec：限制 MUST 跨服务副本生效）', async () => {
    const redisB = createAdmissionRedis(integrationRedisUrl());
    try {
      await waitForAdmissionReady(redisB);
      const limiterB = new ConcurrencyLimiter({ redis: redisB });

      await expect(limiter.acquire('conc-shared', 2)).resolves.toEqual({
        allowed: true,
        leaseId: expect.any(String),
      });
      // 另一个实例（模拟另一个服务副本）占用第二个名额。
      await expect(limiterB.acquire('conc-shared', 2)).resolves.toEqual({
        allowed: true,
        leaseId: expect.any(String),
      });
      // 任一实例都能看到共享计数已满。
      await expect(limiter.acquire('conc-shared', 2)).resolves.toEqual({
        allowed: false,
        retryAfter: expect.any(Number),
      });
      await expect(limiterB.acquire('conc-shared', 2)).resolves.toEqual({
        allowed: false,
        retryAfter: expect.any(Number),
      });
    } finally {
      await closeAdmissionRedis(redisB);
    }
  });

  it('不同 caller 的租约互不影响', async () => {
    await expect(limiter.acquire('conc-x', 1)).resolves.toEqual({ allowed: true, leaseId: expect.any(String) });
    await expect(limiter.acquire('conc-x', 1)).resolves.toEqual({
      allowed: false,
      retryAfter: expect.any(Number),
    });
    await expect(limiter.acquire('conc-y', 1)).resolves.toEqual({ allowed: true, leaseId: expect.any(String) });
  });

  it('并发拒绝的 Retry-After 指向最早过期租约的释放时刻，且不超过租约 TTL（秒）', async () => {
    const shortLimiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 5_000 });
    await expect(shortLimiter.acquire('conc-retry-window', 1)).resolves.toEqual({
      allowed: true,
      leaseId: expect.any(String),
    });
    const rejected = await shortLimiter.acquire('conc-retry-window', 1);
    if (rejected.allowed) throw new Error('expected rejection');
    expect(rejected.retryAfter).toBeGreaterThanOrEqual(1);
    expect(rejected.retryAfter).toBeLessThanOrEqual(5);
  });
});

describe('ConcurrencyLimiter.startHeartbeat（Step 2：续期与停止）', () => {
  let redis: ReturnType<typeof createAdmissionRedis>;

  beforeAll(async () => {
    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);
  });

  beforeEach(async () => {
    await deleteConcurrencyKeys(redis);
  });

  afterAll(async () => {
    await closeAdmissionRedis(redis);
  });

  it('心跳续期让租约跨多个 TTL 存活；stop 之后的 TTL 内名额释放', async () => {
    const limiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 200, renewIntervalMs: 60 });
    const acquired = await limiter.acquire('conc-hb', 1);
    if (!acquired.allowed) throw new Error('acquire should be allowed');

    const stop = limiter.startHeartbeat('conc-hb', acquired.leaseId);
    // 600ms ≈ 3 个 TTL：没有续期的话租约早已过期清理；有心跳则名额始终被占用。
    await new Promise((resolve) => setTimeout(resolve, 600));
    await expect(limiter.acquire('conc-hb', 1)).resolves.toEqual({
      allowed: false,
      retryAfter: expect.any(Number),
    });

    stop();
    // 停止心跳后，最后一次续期写入的 TTL（200ms）到期，名额释放。
    await waitFor(async () => (await redis.hlen('seat:conc:conc-hb')) === 0, { timeoutMs: 3_000 });
    await expect(limiter.acquire('conc-hb', 1)).resolves.toEqual({ allowed: true, leaseId: expect.any(String) });
  });

  it('release 之后心跳不得复活租约（续期脚本原子校验 field 存在）；停止后新请求通过', async () => {
    const limiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 5_000, renewIntervalMs: 40 });
    const acquired = await limiter.acquire('conc-hb-race', 1);
    if (!acquired.allowed) throw new Error('acquire should be allowed');

    const stop = limiter.startHeartbeat('conc-hb-race', acquired.leaseId);
    await limiter.release('conc-hb-race', acquired.leaseId);
    // 至少跨一个续期周期：若续期脚本无条件 HSET，被释放的租约会被复活并再次占位。
    await new Promise((resolve) => setTimeout(resolve, 150));

    await expect(limiter.acquire('conc-hb-race', 1)).resolves.toEqual({
      allowed: true,
      leaseId: expect.any(String),
    });
    stop();
  });

  it('stop 可重复调用（幂等），不抛错', async () => {
    const limiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 5_000, renewIntervalMs: 40 });
    const acquired = await limiter.acquire('conc-hb-stop', 1);
    if (!acquired.allowed) throw new Error('acquire should be allowed');
    const stop = limiter.startHeartbeat('conc-hb-stop', acquired.leaseId);
    stop();
    expect(() => stop()).not.toThrow();
  });

  it('租约消失（续期返回 0）后心跳自行终止，不再继续发起续期', async () => {
    const renewedFields: string[] = [];
    const stubRedis = {
      async concurrencyAcquire(): Promise<[number, number]> {
        return [1, 0];
      },
      async concurrencyRenew(_key: string, field: string): Promise<number> {
        renewedFields.push(field);
        return 0; // 租约已不存在（已释放或已过期）。
      },
      async hdel(): Promise<number> {
        return 1;
      },
    } as unknown as Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'>;

    const limiter = new ConcurrencyLimiter({ redis: stubRedis, renewIntervalMs: 30 });
    const acquired = await limiter.acquire('stub-caller', 1);
    if (!acquired.allowed) throw new Error('acquire should be allowed');

    const stop = limiter.startHeartbeat('stub-caller', acquired.leaseId);
    // 第一个续期周期返回 0 后心跳应自停：等待 4 个周期，续期调用数不应继续增长。
    await new Promise((resolve) => setTimeout(resolve, 150));
    const callsAtSettled = renewedFields.length;
    expect(callsAtSettled).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(renewedFields.length).toBe(callsAtSettled);
    stop();
  });
});

describe('ConcurrencyLimiter 故障语义（design §6：超时 200ms、最多一次快速重试）', () => {
  /** 构造可计数的准入脚本桩：前 `failuresBeforeSuccess` 次调用抛错，之后返回允许。 */
  function createScriptStub(failuresBeforeSuccess: number): {
    redis: Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'>;
    calls: () => number;
    leaseIds: () => (string | number | undefined)[];
  } {
    let calls = 0;
    const seenLeaseIds: (string | number | undefined)[] = [];
    return {
      redis: {
        async concurrencyAcquire(_key: string, ...args: (string | number)[]): Promise<[number, number]> {
          seenLeaseIds.push(args[3]);
          calls += 1;
          if (calls <= failuresBeforeSuccess) throw new Error('redis script failed');
          return [1, 0];
        },
        async concurrencyRenew(): Promise<number> {
          return 1;
        },
        async hdel(): Promise<number> {
          return 1;
        },
      },
      calls: () => calls,
      leaseIds: () => seenLeaseIds,
    };
  }

  it('脚本单次失败：快速重试一次后成功（共两次，且两次复用同一 leaseId）', async () => {
    const stub = createScriptStub(1);
    const limiter = new ConcurrencyLimiter({ redis: stub.redis });
    const result = await limiter.acquire('stub-caller', 5);
    if (!result.allowed) throw new Error('expected allowed');
    expect(stub.calls()).toBe(2);
    // 两次尝试是同一次准入：复用同一 leaseId，重写同一 field，不重复占名额。
    expect(stub.leaseIds()[0]).toBe(stub.leaseIds()[1]);
    expect(result.leaseId).toBe(stub.leaseIds()[0]);
  });

  it('脚本持续失败：最多重试一次（共两次）后把错误向上抛', async () => {
    const stub = createScriptStub(Number.POSITIVE_INFINITY);
    const limiter = new ConcurrencyLimiter({ redis: stub.redis });
    await expect(limiter.acquire('stub-caller', 5)).rejects.toThrow('redis script failed');
    expect(stub.calls()).toBe(2);
  });

  it('真实 Redis 不可达：acquire 快速失败（fail closed，准入层据此转 503）', async () => {
    const deadRedis = createAdmissionRedis('redis://127.0.0.1:1/0');
    try {
      const limiter = new ConcurrencyLimiter({ redis: deadRedis });
      const started = performance.now();
      await expect(limiter.acquire('dead-caller', 5)).rejects.toThrow();
      // 命令级超时 200ms + 一次重试，远低于 5 秒。
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      await closeAdmissionRedis(deadRedis);
    }
  });

  it('存储不可达时 release 不向调用方抛错（响应生命周期钩子里的释放不能反向引爆请求）', async () => {
    const deadRedis = createAdmissionRedis('redis://127.0.0.1:1/0');
    try {
      const limiter = new ConcurrencyLimiter({ redis: deadRedis });
      // 漏释放的租约由 TTL（15 分钟）兜底回收；release 的失败只影响回收及时性。
      await expect(limiter.release('dead-caller', 'lease-1')).resolves.toBeUndefined();
    } finally {
      await closeAdmissionRedis(deadRedis);
    }
  });
});
