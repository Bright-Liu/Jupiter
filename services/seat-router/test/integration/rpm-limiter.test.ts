import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { closeAdmissionRedis, createAdmissionRedis, waitForAdmissionReady } from '../../src/admission/redis.js';
import { createRpmGuardHook, RpmLimiter } from '../../src/admission/rpm-limiter.js';
import type { RpmConsumer } from '../../src/admission/rpm-limiter.js';
import { buildApp } from '../../src/app.js';
import type { CallerRecord } from '../../src/callers/caller-repository.js';
import { deleteRpmKeys, integrationRedisUrl } from './support.js';

/**
 * Redis 滑动窗口 RPM 集成测试（specs/caller-access「速率限制」与「准入基础设施故障」）。
 *
 * - Step 1：超限拒绝、窗口滑过恢复、跨实例（跨副本）共享、caller 间隔离与键约定。
 * - Step 2 契约：脚本失败快速重试一次、错误向上抛出、真实 Redis 不可达时快速失败。
 * - Step 3：准入钩子在存储故障时对请求返回 503 `admission_store_unavailable` + `Retry-After: 5`，
 *   不调用下游；同一进程恢复后继续处理，无需重启。
 */

/** 固定基准时间（毫秒），所有窗口推演基于它，避免依赖 Date.now 造成断言不稳定。 */
const T0 = 1_700_000_000_000;

describe('RpmLimiter.consume（真实 Redis 滑动窗口）', () => {
  let redis: ReturnType<typeof createAdmissionRedis>;
  let limiter: RpmLimiter;

  beforeAll(async () => {
    redis = createAdmissionRedis(integrationRedisUrl());
    // enableOfflineQueue=false：就绪前命令立即失败，先等待连接再进入用例。
    await waitForAdmissionReady(redis);
    limiter = new RpmLimiter({ redis });
  });

  beforeEach(async () => {
    await deleteRpmKeys(redis);
  });

  afterAll(async () => {
    await closeAdmissionRedis(redis);
  });

  it('limit=2：前两次 allowed，第三次 rejected 且 retryAfter>=1（spec：超过 RPM）', async () => {
    await expect(limiter.consume('rpm-basic', 2, T0)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume('rpm-basic', 2, T0 + 1)).resolves.toEqual({ allowed: true });

    const rejected = await limiter.consume('rpm-basic', 2, T0 + 2);
    expect(rejected).toEqual({ allowed: false, retryAfter: expect.any(Number) });
    if (rejected.allowed) throw new Error('expected rejection');
    expect(rejected.retryAfter).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(rejected.retryAfter)).toBe(true);
  });

  it('窗口滑过后恢复：60 秒前的成员被清理，同一 caller 再次 allowed', async () => {
    await expect(limiter.consume('rpm-slide', 1, T0)).resolves.toEqual({ allowed: true });
    // 窗口未滑过：即使过了 1 秒依然拒绝，且 Retry-After 指向最早成员释放时刻（秒级、不超过窗口）。
    const rejected = await limiter.consume('rpm-slide', 1, T0 + 1_000);
    expect(rejected).toEqual({ allowed: false, retryAfter: expect.any(Number) });
    if (rejected.allowed) throw new Error('expected rejection');
    expect(rejected.retryAfter).toBeGreaterThanOrEqual(1);
    expect(rejected.retryAfter).toBeLessThanOrEqual(60);

    await expect(limiter.consume('rpm-slide', 1, T0 + 60_001)).resolves.toEqual({ allowed: true });
  });

  it('两个独立 limiter 实例（独立连接）共享同一 Redis key（spec：计数跨副本共享）', async () => {
    const redisB = createAdmissionRedis(integrationRedisUrl());
    try {
      await waitForAdmissionReady(redisB);
      const limiterB = new RpmLimiter({ redis: redisB });

      await expect(limiter.consume('rpm-shared', 2, T0)).resolves.toEqual({ allowed: true });
      // 另一个实例（模拟另一个服务副本）消耗同一窗口内的第二个名额。
      await expect(limiterB.consume('rpm-shared', 2, T0 + 1)).resolves.toEqual({ allowed: true });
      // 任一实例都能看到共享计数已满。
      await expect(limiter.consume('rpm-shared', 2, T0 + 2)).resolves.toEqual({
        allowed: false,
        retryAfter: expect.any(Number),
      });
      await expect(limiterB.consume('rpm-shared', 2, T0 + 3)).resolves.toEqual({
        allowed: false,
        retryAfter: expect.any(Number),
      });
    } finally {
      await closeAdmissionRedis(redisB);
    }
  });

  it('不同 caller 的窗口互不影响', async () => {
    await expect(limiter.consume('rpm-x', 1, T0)).resolves.toEqual({ allowed: true });
    await expect(limiter.consume('rpm-x', 1, T0)).resolves.toEqual({
      allowed: false,
      retryAfter: expect.any(Number),
    });
    await expect(limiter.consume('rpm-y', 1, T0)).resolves.toEqual({ allowed: true });
  });

  it('键与成员约定：ZSET seat:rpm:{callerId}，score 为毫秒时间，member 服务端内部生成（接口契约）', async () => {
    await expect(limiter.consume('score-caller', 5, T0)).resolves.toEqual({ allowed: true });

    expect(await redis.zcard('seat:rpm:score-caller')).toBe(1);
    const entries = await redis.zrange('seat:rpm:score-caller', 0, -1, 'WITHSCORES');
    expect(entries).toHaveLength(2);
    expect(Number(entries[1])).toBe(T0);
    // member 是服务端生成的不可预测 UUID，与任何客户端可控输入（如 X-Request-Id）无关（评审 C1 回归）。
    expect(entries[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe('RpmLimiter 故障语义（brief Step 2：超时 200ms、最多一次快速重试、错误上抛）', () => {
  /**
   * 构造可计数的脚本桩：前 `failuresBeforeSuccess` 次调用抛错，之后返回允许。
   * 同时记录每次调用收到的 member（ARGV 第 4 个参数），用于断言 member 的服务端契约。
   */
  function createScriptStub(failuresBeforeSuccess: number): {
    redis: { rpmConsume: (key: string, ...args: (string | number)[]) => Promise<[number, number]> };
    calls: () => number;
    members: () => (string | number | undefined)[];
  } {
    let calls = 0;
    const seenMembers: (string | number | undefined)[] = [];
    return {
      redis: {
        async rpmConsume(key: string, ...args: (string | number)[]): Promise<[number, number]> {
          seenMembers.push(args[3]);
          calls += 1;
          if (calls <= failuresBeforeSuccess) throw new Error('redis script failed');
          return [1, 0];
        },
      },
      calls: () => calls,
      members: () => seenMembers,
    };
  }

  it('脚本单次失败：快速重试一次后成功（共调用两次，且两次复用同一 member）', async () => {
    const stub = createScriptStub(1);
    const limiter = new RpmLimiter({ redis: stub.redis as unknown as ReturnType<typeof createAdmissionRedis> });
    await expect(limiter.consume('stub-caller', 5)).resolves.toEqual({ allowed: true });
    expect(stub.calls()).toBe(2);
    // 幂等只靠单次 consume 内部复用 member：两次尝试是同一次消费，不重复占名额（评审 C1 契约）。
    expect(stub.members()[0]).toBe(stub.members()[1]);
    expect(stub.members()[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('脚本持续失败：最多重试一次（共两次）后把错误向上抛', async () => {
    const stub = createScriptStub(Number.POSITIVE_INFINITY);
    const limiter = new RpmLimiter({ redis: stub.redis as unknown as ReturnType<typeof createAdmissionRedis> });
    await expect(limiter.consume('stub-caller', 5)).rejects.toThrow('redis script failed');
    expect(stub.calls()).toBe(2);
  });

  it('脚本未失败：不发生重试（只调用一次）', async () => {
    const stub = createScriptStub(0);
    const limiter = new RpmLimiter({ redis: stub.redis as unknown as ReturnType<typeof createAdmissionRedis> });
    await expect(limiter.consume('stub-caller', 5)).resolves.toEqual({ allowed: true });
    expect(stub.calls()).toBe(1);
  });

  it('两次独立 consume 各自生成不同 member（计数身份不跨请求共享）', async () => {
    const stub = createScriptStub(0);
    const limiter = new RpmLimiter({ redis: stub.redis as unknown as ReturnType<typeof createAdmissionRedis> });
    await limiter.consume('stub-caller', 5);
    await limiter.consume('stub-caller', 5);
    expect(stub.calls()).toBe(2);
    expect(stub.members()[0]).not.toBe(stub.members()[1]);
  });

  it('真实 Redis 不可达：consume 快速失败（fail closed，准入层据此转 503）', async () => {
    const deadRedis = createAdmissionRedis('redis://127.0.0.1:1/0');
    try {
      const limiter = new RpmLimiter({ redis: deadRedis });
      const started = performance.now();
      await expect(limiter.consume('dead-caller', 5)).rejects.toThrow();
      // 不能挂起等待超时栈层层叠加：命令级超时 200ms + 一次重试，远低于 5 秒。
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      await closeAdmissionRedis(deadRedis);
    }
  });
});

describe('RPM 准入钩子（HTTP 层 fail closed，brief Step 3）', () => {
  /** 钩子测试的可控存储行为。 */
  type StubBehavior = { kind: 'throw' } | { kind: 'allow' } | { kind: 'reject'; retryAfter: number };

  let app: FastifyInstance;
  let behavior: { current: StubBehavior };
  let downstreamCalls: number;

  /** 构造完整 CallerRecord（钩子只消费 callerId 与 rpmLimit，其余字段按表结构补齐）。 */
  function makeCaller(overrides: Partial<CallerRecord> = {}): CallerRecord {
    const now = new Date('2026-01-01T00:00:00Z');
    return {
      callerId: 'hook-caller',
      displayName: 'RPM 钩子测试接入方',
      owner: 'platform-team',
      status: 'enabled',
      rpmLimit: 5,
      maxConcurrency: 3,
      allowedCidrs: [],
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  /** 代替 callerAuth 的桩：不查库，直接写入 caller 身份（真实鉴权链由 model-access.test.ts 覆盖）。 */
  async function stubCallerAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    request.caller = makeCaller();
  }

  beforeAll(async () => {
    behavior = { current: { kind: 'throw' } };
    downstreamCalls = 0;
    const stubConsumer: RpmConsumer = {
      async consume(): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
        switch (behavior.current.kind) {
          case 'allow':
            return { allowed: true };
          case 'reject':
            return { allowed: false, retryAfter: behavior.current.retryAfter };
          case 'throw':
            throw new Error('admission store is down');
        }
      },
    };

    app = buildApp();
    app.get(
      '/v1/rpm-probe',
      { preHandler: [stubCallerAuth, createRpmGuardHook({ consumer: stubConsumer })] },
      async () => {
        downstreamCalls += 1;
        return { ok: true };
      }
    );
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('存储抛错：503 admission_store_unavailable + Retry-After: 5，不调用下游', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/rpm-probe' });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('admission_store_unavailable');
    expect(response.headers['retry-after']).toBe('5');
    // 关联 ID 响应头照常存在（错误路径也不能丢）。
    expect(typeof response.headers['x-request-id']).toBe('string');
    expect(downstreamCalls).toBe(0);
  });

  it('同一进程恢复后继续处理请求（无需重启）', async () => {
    behavior.current = { kind: 'allow' };
    const response = await app.inject({ method: 'GET', url: '/v1/rpm-probe' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(downstreamCalls).toBe(1);
  });

  it('超限：429 caller_rpm_limit_exceeded，Retry-After 透传脚本给出的秒数', async () => {
    behavior.current = { kind: 'reject', retryAfter: 7 };
    const response = await app.inject({ method: 'GET', url: '/v1/rpm-probe' });
    expect(response.statusCode).toBe(429);
    expect(response.json().error.code).toBe('caller_rpm_limit_exceeded');
    expect(response.headers['retry-after']).toBe('7');
  });
});
