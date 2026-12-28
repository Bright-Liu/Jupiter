import { describe, expect, it } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  AppError,
  attachLeaseReleaseHooks,
  createAdmissionHook,
  type CallerAuthHook,
  type CallerRecord,
  type ConcurrencyLimiterLike,
  type RpmConsumer,
} from '@jupiter/admission';

import { buildApp, registerInferenceRoutes } from '../../../src/app.js';
import { createAnthropicMessagesHandler } from '../../../src/routes/anthropic-messages.js';
import type { DispatchRoundRequest } from '../../../src/scheduling/dispatch-service.js';
import { injectMessages } from './helpers.js';

/**
 * 准入链不绕过与租约释放（add-anthropic-messages-api tasks.md 4.2，spec「准入链不绕过」）：
 * `/v1/messages` 挂真实 createAdmissionHook（caller auth → model auth → RPM → 并发租约）
 * 与 attachLeaseReleaseHooks 释放链，依赖为共享包桩。断言 401/403/429 与 chat 同口径、
 * 超限与拒绝对 DispatchService 零调用、回合终态后租约释放且无第二套实现。
 */

const CALLER: CallerRecord = {
  callerId: 'caller-a',
  displayName: '接入方 A',
  owner: 'team-a',
  status: 'enabled',
  rpmLimit: 100,
  maxConcurrency: 2,
  allowedCidrs: ['0.0.0.0/0'],
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

/** 计数并发桩：release 调用次数即租约释放次数。 */
function countingConcurrency(): ConcurrencyLimiterLike & { releaseCount: () => number; acquireCount: () => number } {
  let acquireCount = 0;
  let releaseCount = 0;
  return {
    async acquire(callerId, _limit) {
      acquireCount += 1;
      void callerId;
      return { allowed: true, leaseId: 'lease-1' };
    },
    async release() {
      releaseCount += 1;
    },
    startHeartbeat() {
      return () => undefined;
    },
    acquireCount: () => acquireCount,
    releaseCount: () => releaseCount,
  };
}

interface HarnessOptions {
  callerAuth?: CallerAuthHook;
  rpm?: RpmConsumer['consume'];
  concurrency?: ConcurrencyLimiterLike;
}

/** 构建真实准入装配的 /v1/messages 应用（不含 chat 处理器：与本 change 无关）。 */
function buildAdmissionApp(options: HarnessOptions = {}): {
  app: FastifyInstance;
  dispatchCalls: DispatchRoundRequest[];
  concurrency: ReturnType<typeof countingConcurrency>;
} {
  const app = buildApp();
  const dispatchCalls: DispatchRoundRequest[] = [];
  const concurrency = options.concurrency ?? countingConcurrency();
  const callerAuth: CallerAuthHook =
    options.callerAuth ??
    (async (request) => {
      (request as unknown as { caller?: unknown }).caller = CALLER;
      // 默认放行默认请求体模型（裸 * 不匹配任何模型，见 model-match 语义）；403 用例显式给窄 pattern。
      (request as unknown as { callerModelPatterns?: unknown }).callerModelPatterns = ['claude-*'];
    });
  const rpmLimiter: RpmConsumer = {
    consume:
      options.rpm ??
      (async () => {
        return { allowed: true };
      }),
  };
  attachLeaseReleaseHooks(app, concurrency);
  registerInferenceRoutes(app, {
    admission: createAdmissionHook({ callerAuth, rpmLimiter, concurrency }),
    anthropicDispatch: createAnthropicMessagesHandler({
      dispatch: {
        async dispatchRound(req) {
          dispatchCalls.push(req);
          req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
          req.sink?.write(
            new TextEncoder().encode(
              JSON.stringify({
                id: 'c',
                choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              }),
            ),
          );
          req.sink?.end();
          return { status: 'completed', identityId: 'agy-aaa' };
        },
      },
      roundTimeoutMs: 5_000,
    }),
  });
  return { app, dispatchCalls, concurrency };
}

function modelAuthOnly(callerAuth: CallerAuthHook): HarnessOptions {
  return { callerAuth };
}

describe('准入链不绕过（tasks 4.2）', () => {
  it('rejects an invalid key with 401 authentication_error and zero dispatch calls', async () => {
    const callerAuth: CallerAuthHook = async () => {
      throw new AppError('invalid caller API key', { code: 'caller_api_key_invalid' });
    };
    const { app, dispatchCalls } = buildAdmissionApp(modelAuthOnly(callerAuth));
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(401);
    expect(result.json()).toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: 'invalid caller API key' },
    });
    expect(dispatchCalls).toHaveLength(0);
  });

  it('rejects an unauthorized model with 403 permission_error and zero dispatch calls', async () => {
    const callerAuth: CallerAuthHook = async (request: FastifyRequest) => {
      (request as unknown as { caller?: unknown }).caller = CALLER;
      (request as unknown as { callerModelPatterns?: unknown }).callerModelPatterns = ['agy-*'];
    };
    const { app, dispatchCalls } = buildAdmissionApp(modelAuthOnly(callerAuth));
    // claude-* 不在 agy-* pattern 内：modelAuthGuard 403 fail closed。
    const result = await injectMessages(app, {
      model: 'claude-sonnet-x',
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: 16,
    });
    expect(result.statusCode).toBe(403);
    expect(result.json().error.type).toBe('permission_error');
    expect(dispatchCalls).toHaveLength(0);
  });

  it('rejects an RPM-overlimit request with 429 rate_limit_error, Retry-After and zero dispatch calls', async () => {
    const { app, dispatchCalls } = buildAdmissionApp({
      rpm: async () => ({ allowed: false, retryAfter: 9 }),
    });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(429);
    expect(result.json().error.type).toBe('rate_limit_error');
    expect(result.headers['retry-after']).toBe('9');
    expect(dispatchCalls).toHaveLength(0);
  });

  it('rejects a concurrency-overlimit request with 429 rate_limit_error and zero dispatch calls', async () => {
    const concurrency = countingConcurrency();
    const limited: ConcurrencyLimiterLike = {
      async acquire() {
        return { allowed: false, retryAfter: 11 };
      },
      release: concurrency.release,
      startHeartbeat: concurrency.startHeartbeat,
    };
    const { app, dispatchCalls } = buildAdmissionApp({ concurrency: limited });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(429);
    expect(result.json().error.type).toBe('rate_limit_error');
    expect(result.headers['retry-after']).toBe('11');
    expect(dispatchCalls).toHaveLength(0);
  });

  it('releases the concurrency lease once at the terminal state of a successful round', async () => {
    const concurrency = countingConcurrency();
    const { app, dispatchCalls } = buildAdmissionApp({ concurrency });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(200);
    expect(dispatchCalls).toHaveLength(1);
    // 租约建立恰一次、终态后释放恰一次（attachLeaseReleaseHooks 的 onResponse 路径）。
    expect(concurrency.acquireCount()).toBe(1);
    expect(concurrency.releaseCount()).toBe(1);
  });

  it('uses the same RPM limiter instance for /v1/messages as wired into admission (no second limiter)', async () => {
    let consumeCalls = 0;
    const { app, dispatchCalls } = buildAdmissionApp({
      rpm: async () => {
        consumeCalls += 1;
        return { allowed: true };
      },
    });
    await injectMessages(app);
    await injectMessages(app);
    // 两次请求恰两次 consume：准入链是唯一限流入口，没有旁路实现。
    expect(consumeCalls).toBe(2);
    expect(dispatchCalls).toHaveLength(2);
  });
});
