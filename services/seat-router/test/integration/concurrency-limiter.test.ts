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

  it('心跳续期让租约跨多个 TTL 存活；stop 之后的 TTL 内名额释放（余量 5 倍，Task 7 评审 M5）', async () => {
    // TTL 500ms / 间隔 100ms：事件循环停顿 500ms 内不误报（评审 M5：原 200/60 余量 3.3 倍偏薄）。
    const limiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 500, renewIntervalMs: 100 });
    const acquired = await limiter.acquire('conc-hb', 1);
    if (!acquired.allowed) throw new Error('acquire should be allowed');

    const stop = limiter.startHeartbeat('conc-hb', acquired.leaseId);
    // 1500ms ≈ 3 个 TTL：没有续期的话租约早已过期清理；有心跳则名额始终被占用。
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await expect(limiter.acquire('conc-hb', 1)).resolves.toEqual({
      allowed: false,
      retryAfter: expect.any(Number),
    });

    stop();
    // 停止心跳后，最后一次续期写入的 TTL（500ms）到期，名额释放。
    await waitFor(async () => (await redis.hlen('seat:conc:conc-hb')) === 0, { timeoutMs: 3_000 });
    await expect(limiter.acquire('conc-hb', 1)).resolves.toEqual({ allowed: true, leaseId: expect.any(String) });
  });

  it('混合场景：崩溃租约与存活租约同键共存，字段级过期清理回收崩溃名额（Task 7 评审 M2）', async () => {
    // limiter A：短 TTL 且无心跳（模拟持有租约的进程崩溃，键级 TTL 不会到期，因为 limiter B
    // 的心跳持续刷新整个键的 TTL）；limiter B：正常心跳。验收的是 concurrency.lua 的
    // 字段级过期清理分支：崩溃租约的 field 被下一次准入脚本 HDEL，名额被回收。
    const crashed = new ConcurrencyLimiter({ redis, leaseTtlMs: 300, renewIntervalMs: 60_000 });
    const alive = new ConcurrencyLimiter({ redis, leaseTtlMs: 5_000, renewIntervalMs: 100 });

    const crashedLease = await crashed.acquire('conc-mixed', 2);
    if (!crashedLease.allowed) throw new Error('crashed lease should be allowed');
    const aliveLease = await alive.acquire('conc-mixed', 2);
    if (!aliveLease.allowed) throw new Error('alive lease should be allowed');
    const aliveStop = alive.startHeartbeat('conc-mixed', aliveLease.leaseId);

    // 跨过崩溃租约的 TTL（键因心跳续期而存活，字段级清理必须接手）。
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect(crashed.acquire('conc-mixed', 2)).resolves.toEqual({
      allowed: true,
      leaseId: expect.any(String),
    });
    aliveStop();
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

describe('ConcurrencyLimiter 与 Redis 连接的结构化事件日志（Task 7 评审 M3 + Task 6 交接项）', () => {
  /** 捕获桩 logger：记录全部 warn 调用供断言。 */
  function createStubLogger(): {
    warn(obj: object, msg: string): void;
    calls: () => { obj: Record<string, unknown>; msg: string }[];
  } {
    const calls: { obj: Record<string, unknown>; msg: string }[] = [];
    return {
      warn(obj: object, msg: string): void {
        calls.push({ obj: obj as Record<string, unknown>, msg });
      },
      calls: () => calls,
    };
  }

  it('release 重试后仍失败：warn 一条，含 caller_id 与 lease_id，不含密钥', async () => {
    const failingRedis: Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'> = {
      async concurrencyAcquire(): Promise<[number, number]> {
        return [1, 0];
      },
      async concurrencyRenew(): Promise<number> {
        return 1;
      },
      async hdel(): Promise<number> {
        throw new Error('hdel failed');
      },
    };
    const logger = createStubLogger();
    const limiter = new ConcurrencyLimiter({ redis: failingRedis, logger });
    await expect(limiter.release('new-api-1', 'lease-abc')).resolves.toBeUndefined();
    expect(logger.calls()).toHaveLength(1);
    const { obj, msg } = logger.calls()[0]!;
    expect(obj.caller_id).toBe('new-api-1');
    expect(obj.lease_id).toBe('lease-abc');
    expect(msg).toContain('release');
    expect(JSON.stringify(logger.calls())).not.toContain('sk-seat-');
  });

  it('release 首次失败但重试成功：不产生 warn（只有最终失败才登记）', async () => {
    let hdelCalls = 0;
    const flakyRedis: Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'> = {
      async concurrencyAcquire(): Promise<[number, number]> {
        return [1, 0];
      },
      async concurrencyRenew(): Promise<number> {
        return 1;
      },
      async hdel(): Promise<number> {
        hdelCalls += 1;
        if (hdelCalls === 1) throw new Error('transient hdel failure');
        return 1;
      },
    };
    const logger = createStubLogger();
    const limiter = new ConcurrencyLimiter({ redis: flakyRedis, logger });
    await expect(limiter.release('new-api-1', 'lease-abc')).resolves.toBeUndefined();
    expect(logger.calls()).toHaveLength(0);
  });

  it('续期命令失败：warn 一条并停心跳（不再发出后续续期，租约由 TTL 兜底）', async () => {
    const failingRenewRedis: Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'> = {
      async concurrencyAcquire(): Promise<[number, number]> {
        return [1, 0];
      },
      async concurrencyRenew(): Promise<number> {
        throw new Error('renew failed');
      },
      async hdel(): Promise<number> {
        return 1;
      },
    };
    const logger = createStubLogger();
    const limiter = new ConcurrencyLimiter({
      redis: failingRenewRedis,
      logger,
      renewIntervalMs: 30,
      leaseTtlMs: 60_000,
    });
    const stop = limiter.startHeartbeat('new-api-1', 'lease-abc');
    // 等首个续期周期触发失败。
    await new Promise((resolve) => setTimeout(resolve, 120));
    stop();
    expect(logger.calls()).toHaveLength(1);
    const { obj, msg } = logger.calls()[0]!;
    expect(obj.caller_id).toBe('new-api-1');
    expect(obj.lease_id).toBe('lease-abc');
    expect(msg).toContain('renew');
    // 心跳已停：再等两个周期，不会出现第二条 warn（design §6：续期失败让请求尽快终止）。
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(logger.calls()).toHaveLength(1);
  });

  it('Redis 连接 error 事件经 logger 结构化登记（Task 6 no-op 吞错监听的替换验证）', async () => {
    const logger = createStubLogger();
    const deadRedis = createAdmissionRedis('redis://127.0.0.1:1/0', logger);
    try {
      // 连接不可达：ioredis 会在退避重连中反复发出 error 事件。
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(logger.calls().length).toBeGreaterThanOrEqual(1);
      const { obj, msg } = logger.calls()[0]!;
      expect(msg).toContain('redis connection error');
      const err = obj.err as { message?: string };
      expect(err.message).toContain('ECONNREFUSED');
    } finally {
      await closeAdmissionRedis(deadRedis);
    }
  });
});
