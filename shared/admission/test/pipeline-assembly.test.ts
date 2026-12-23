import { describe, expect, it } from 'vitest';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  AppError,
  attachLeaseReleaseHooks,
  createAdmissionHook,
  type CallerAuthHook,
  type CallerRecord,
  type ConcurrencyLimiterLike,
  type PipelineMetrics,
  type RpmConsumer,
} from '@jupiter/admission';

/**
 * 准入管线装配的轻量行为测试（假桩注入，不打真实 Redis/PG）。
 *
 * 共享包只验证纯逻辑：钩子装配顺序（caller auth → model auth → RPM → concurrency）、
 * 租约生命周期幂等释放与仪表加减；完整鉴权与存储语义的行为测试留在 seat-router
 * 集成套（admission-pipeline.test.ts 等，约定同 Task 3）。
 */

/** 与 seat-router 集成测试同形的 caller 记录夹具。 */
const caller: CallerRecord = {
  callerId: 'caller-a',
  displayName: 'Caller A',
  owner: 'team-a',
  status: 'enabled',
  rpmLimit: 100,
  maxConcurrency: 2,
  allowedCidrs: ['0.0.0.0/0'],
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

type Calls = string[];

/** 各依赖桩：只登记调用顺序，全部放行。 */
function stubDeps(calls: Calls, overrides: { rpm?: RpmConsumer['consume'] } = {}) {
  const callerAuth: CallerAuthHook = async () => {
    calls.push('callerAuth');
  };
  const rpmLimiter: RpmConsumer = {
    consume: overrides.rpm ?? (async () => {
      calls.push('rpm.consume');
      return { allowed: true };
    }),
  };
  const concurrency: ConcurrencyLimiterLike = {
    acquire: async () => {
      calls.push('concurrency.acquire');
      return { allowed: true, leaseId: 'lease-1' };
    },
    release: async () => {
      calls.push('concurrency.release');
    },
    startHeartbeat: () => {
      calls.push('heartbeat.start');
      return () => {
        calls.push('heartbeat.stop');
      };
    },
  };
  return { callerAuth, rpmLimiter, concurrency };
}

function metricsStub(calls: Calls): PipelineMetrics {
  return {
    concurrencyUp: () => calls.push('metrics.up'),
    concurrencyDown: () => calls.push('metrics.down'),
  };
}

/** 最小请求桩：cast 绕开 FastifyRequest 的全量字段（真实形态由集成套覆盖）。 */
function stubRequest(overrides: Partial<Record<string, unknown>> = {}): FastifyRequest {
  return {
    caller,
    callerModelPatterns: ['gpt-*'],
    body: { model: 'gpt-x' },
    ...overrides,
  } as unknown as FastifyRequest;
}

function stubReply(): { reply: FastifyReply; closeListeners: (() => void)[] } {
  const closeListeners: (() => void)[] = [];
  const reply = {
    raw: {
      on: (_event: string, listener: () => void) => {
        closeListeners.push(listener);
      },
      writableEnded: false,
    },
  } as unknown as FastifyReply;
  return { reply, closeListeners };
}

describe('createAdmissionHook 装配顺序', () => {
  it('按 callerAuth → model auth → RPM → concurrency → 心跳 的顺序执行并建立租约', async () => {
    const calls: Calls = [];
    const deps = stubDeps(calls);
    const hook = createAdmissionHook(deps);
    const { reply } = stubReply();
    const request = stubRequest();

    await hook(request, reply);

    expect(calls).toEqual(['callerAuth', 'rpm.consume', 'concurrency.acquire', 'heartbeat.start']);
    expect(request.concurrencyLease).toEqual({ callerId: 'caller-a', leaseId: 'lease-1' });
    // 模型授权通过后记录命中的授权 pattern（非客户端原始模型串）。
    expect(request.admittedModel).toBe('gpt-*');
  });

  it('callerAuth 未写入身份时按 500 internal_error fail closed（model auth 之前拒绝）', async () => {
    const calls: Calls = [];
    const deps = stubDeps(calls);
    const hook = createAdmissionHook(deps);
    const { reply } = stubReply();
    const request = stubRequest({ caller: undefined });

    const error = await hook(request, reply).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('internal_error');
    // RPM 与并发都不应执行。
    expect(calls).toEqual(['callerAuth']);
  });

  it('RPM 超限抛 429 caller_rpm_limit_exceeded 并携带 Retry-After（并发不被触达）', async () => {
    const calls: Calls = [];
    const deps = stubDeps(calls, {
      rpm: async () => {
        calls.push('rpm.consume');
        return { allowed: false, retryAfter: 7 };
      },
    });
    const hook = createAdmissionHook(deps);
    const { reply } = stubReply();

    const error = await hook(stubRequest(), reply).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.statusCode).toBe(429);
    expect(appError.code).toBe('caller_rpm_limit_exceeded');
    expect(appError.retryAfter).toBe(7);
    expect(calls).toEqual(['callerAuth', 'rpm.consume']);
  });
});

describe('attachLeaseReleaseHooks 租约生命周期', () => {
  function captureHooks(): { app: FastifyInstance; hooks: Record<string, (request: FastifyRequest) => Promise<void>> } {
    const hooks: Record<string, (request: FastifyRequest) => Promise<void>> = {};
    const app = {
      addHook: (name: string, fn: (request: FastifyRequest) => Promise<void>) => {
        hooks[name] = fn;
      },
    } as unknown as FastifyInstance;
    return { app, hooks };
  }

  it('onResponse 与 onError 都触发时只释放一次（幂等），仪表只减一', async () => {
    const calls: Calls = [];
    const deps = stubDeps(calls);
    const metrics = metricsStub(calls);
    const hook = createAdmissionHook({ ...deps, metrics });
    const { app, hooks } = captureHooks();
    attachLeaseReleaseHooks(app, deps.concurrency, metrics);

    const { reply } = stubReply();
    const request = stubRequest();
    await hook(request, reply);
    expect(calls).toContain('metrics.up');

    const onError = hooks.onError;
    const onResponse = hooks.onResponse;
    if (!onError || !onResponse) throw new Error('lifecycle hooks not registered');
    await onError(request);
    await onResponse(request);

    expect(calls.filter((c) => c === 'concurrency.release')).toHaveLength(1);
    expect(calls.filter((c) => c === 'metrics.down')).toHaveLength(1);
    expect(calls.filter((c) => c === 'heartbeat.stop')).toHaveLength(1);
    expect(request.concurrencyLease).toBeUndefined();
  });

  it('无租约的请求走生命周期钩子是 O(1) 空检查：不释放、不扣仪表、不碰存储', async () => {
    const calls: Calls = [];
    const deps = stubDeps(calls);
    const metrics = metricsStub(calls);
    const { app, hooks } = captureHooks();
    attachLeaseReleaseHooks(app, deps.concurrency, metrics);

    const request = stubRequest({ concurrencyLease: undefined });
    const onResponse = hooks.onResponse;
    if (!onResponse) throw new Error('lifecycle hooks not registered');
    await onResponse(request);

    expect(calls).toEqual([]);
  });

  it('admissionHook 在 reply.raw 挂 close 监听：未写完即断开时触发释放', async () => {
    const calls: Calls = [];
    const deps = stubDeps(calls);
    const hook = createAdmissionHook(deps);
    const { reply, closeListeners } = stubReply();
    const request = stubRequest();

    await hook(request, reply);
    expect(closeListeners).toHaveLength(1);

    closeListeners[0]?.();
    await Promise.resolve();
    expect(calls).toContain('concurrency.release');
    expect(request.concurrencyLease).toBeUndefined();
  });
});
