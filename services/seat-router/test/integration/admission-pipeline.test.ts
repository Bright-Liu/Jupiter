import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';

import { ConcurrencyLimiter } from '../../src/admission/concurrency-limiter.js';
import { attachLeaseReleaseHooks, createAdmissionHook } from '../../src/admission/pipeline.js';
import { RpmLimiter } from '../../src/admission/rpm-limiter.js';
import {
  closeAdmissionRedis,
  createAdmissionRedis,
  waitForAdmissionReady,
} from '../../src/admission/redis.js';
import type { CallerAuthHook } from '../../src/auth/caller-auth.js';
import { createCallerAuthHook } from '../../src/auth/caller-auth.js';
import { registerInferenceRoutes } from '../../src/app.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import { CallerService } from '../../src/callers/service.js';
import { buildApp } from '../../src/app.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { registerModelsRoutes } from '../../src/routes/models.js';
import {
  createAdminClient,
  deleteConcurrencyKeys,
  deleteRpmKeys,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateBusinessTables,
} from './support.js';

/**
 * 完整准入链集成测试（design.md §4 请求处理顺序、specs/caller-access、brief Task 7）。
 *
 * - Step 3：admissionHook 串联 caller auth（含来源 IP）→ model auth → RPM → concurrency，
 *   所有拒绝都发生在测试下游之前；顺序用「双重受限」请求的拒绝码判定。
 * - Step 4：三个推理路由通过准入后返回 501 `model_dispatch_not_implemented`，不伪造模型成功；
 *   501 响应仍释放并发租约。
 * - Step 1：正常结束、handler 抛错、客户端 abort 三种路径都释放租约（真实服务端 + 真实 abort）。
 * - Step 5：两个 Fastify 实例共享 PG/Redis 时 RPM、并发、吊销一致；PG/Redis 故障 fail closed
 *   返回 503，恢复后同一进程无需重启。
 */

const CALLER_BASE = {
  callerId: 'new-api-1',
  displayName: '准入链测试接入方',
  owner: 'platform-team',
  rpmLimit: 600,
  maxConcurrency: 30,
  allowedCidrs: [] as string[],
  modelPatterns: ['agy-gemini-*'],
};

const AUTHORIZED_MODEL = 'agy-gemini-4-carbon';

/** 等待条件成立（轮询），超时抛错。abort 触发的异步释放没有精确完成信号，用轮询断言。 */
async function waitFor(
  condition: () => Promise<boolean> | boolean,
  { timeoutMs = 2_000, stepMs = 20 }: { timeoutMs?: number; stepMs?: number } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

describe('完整准入链（真实 PG + Redis，Step 3 顺序 / Step 4 占位 handler）', () => {
  let admin: ReturnType<typeof createAdminClient> extends Promise<infer T> ? T : never;
  let pool: Pool;
  let service: CallerService;
  let redis: ReturnType<typeof createAdmissionRedis>;
  let app: FastifyInstance;

  /** 每个用例自播种 caller + key，返回可用的 Bearer 凭证。 */
  async function seedCallerAndKey(overrides: Record<string, unknown> = {}): Promise<string> {
    const caller = await service.createCaller(
      { actor: 'seed', actorRole: 'admin' },
      { ...CALLER_BASE, ...overrides }
    );
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    return key.secret;
  }

  const injectInference = (secret: string | null, model: string, remoteAddress?: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      ...(secret === null ? {} : { headers: { authorization: `Bearer ${secret}` } }),
      payload: { model, messages: [{ role: 'user', content: 'ping' }] },
      ...(remoteAddress !== undefined ? { remoteAddress } : {}),
    });

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    const keys = new ApiKeyRepository(pool);
    const callers = new CallerRepository(pool);
    service = new CallerService({ pool, callers, keys, audit: new AuditRepository(pool) });

    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);

    const concurrency = new ConcurrencyLimiter({ redis });
    app = buildApp();
    attachLeaseReleaseHooks(app, concurrency);
    registerModelsRoutes(app, {
      callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }),
      rpmLimiter: new RpmLimiter({ redis }),
    });
    const admission = createAdmissionHook({
      callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }),
      rpmLimiter: new RpmLimiter({ redis }),
      concurrency,
    });
    registerInferenceRoutes(app, { admission });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    await deleteRpmKeys(redis);
    await deleteConcurrencyKeys(redis);
  });

  afterAll(async () => {
    await app.close();
    await closeAdmissionRedis(redis);
    await closeDb(pool);
    await admin.end();
  });

  describe('Step 3：准入链顺序（所有拒绝都发生在测试下游之前）', () => {
    it('无凭证 → 401 caller_api_key_required，下游未执行', async () => {
      const response = await injectInference(null, AUTHORIZED_MODEL);
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('caller_api_key_required');
    });

    it('停用的接入方（有效 key）→ 403 caller_disabled，先于 RPM/并发', async () => {
      const secret = await seedCallerAndKey({ status: 'disabled' });
      const response = await injectInference(secret, AUTHORIZED_MODEL);
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('caller_disabled');
    });

    it('来源 IP 不在白名单 → 403 source_ip_not_allowed', async () => {
      const secret = await seedCallerAndKey({ allowedCidrs: ['10.99.0.0/16'] });
      const response = await injectInference(secret, AUTHORIZED_MODEL, '127.0.0.1');
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('source_ip_not_allowed');
    });

    it('未授权模型 → 403 model_not_allowed，且先于 RPM（RPM 已耗尽时仍返回模型授权错误）', async () => {
      const secret = await seedCallerAndKey({ rpmLimit: 1 });
      // 第一发：合法模型，消耗掉唯一一个 RPM 名额（501 占位）。
      const first = await injectInference(secret, AUTHORIZED_MODEL);
      expect(first.statusCode).toBe(501);
      // 第二发：未授权模型。若顺序是 RPM 在前，这里会是 429；spec 要求先做模型授权。
      const second = await injectInference(secret, 'forbidden-model');
      expect(second.statusCode).toBe(403);
      expect(second.json().error.code).toBe('model_not_allowed');
    });

    it('RPM 超限 → 429 caller_rpm_limit_exceeded + 秒级 Retry-After，先于并发检查', async () => {
      const secret = await seedCallerAndKey({ rpmLimit: 1 });
      const first = await injectInference(secret, AUTHORIZED_MODEL);
      expect(first.statusCode).toBe(501);

      const second = await injectInference(secret, AUTHORIZED_MODEL);
      expect(second.statusCode).toBe(429);
      expect(second.json().error.code).toBe('caller_rpm_limit_exceeded');
      expect(Number(second.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });

    it('RPM 先于并发：RPM 耗尽且并发已满时，第二个请求返回 RPM 错误码', async () => {
      const secret = await seedCallerAndKey({ rpmLimit: 1, maxConcurrency: 1 });
      // 直接向共享 Redis 写入一条未过期租约，把并发名额占满（服务端测试脚手架）。
      await redis.hset(`seat:conc:${CALLER_BASE.callerId}`, 'test-filler-lease', String(Date.now() + 60_000));

      // 第一发：通过 RPM（消耗唯一名额），被并发拒绝。
      const first = await injectInference(secret, AUTHORIZED_MODEL);
      expect(first.statusCode).toBe(429);
      expect(first.json().error.code).toBe('caller_concurrency_limit_exceeded');

      // 第二发：RPM 已耗尽。若并发在 RPM 之前，这里会继续返回并发错误码。
      const second = await injectInference(secret, AUTHORIZED_MODEL);
      expect(second.statusCode).toBe(429);
      expect(second.json().error.code).toBe('caller_rpm_limit_exceeded');
    });

    it('并发超限 → 429 caller_concurrency_limit_exceeded + Retry-After（spec「超过并发上限」）', async () => {
      const secret = await seedCallerAndKey({ maxConcurrency: 1 });
      await redis.hset(`seat:conc:${CALLER_BASE.callerId}`, 'test-filler-lease', String(Date.now() + 60_000));

      const response = await injectInference(secret, AUTHORIZED_MODEL);
      expect(response.statusCode).toBe(429);
      expect(response.json().error.code).toBe('caller_concurrency_limit_exceeded');
      expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    });

    it('拒绝响应都携带关联 ID 响应头（spec：拒绝请求也带关联 ID）', async () => {
      const response = await injectInference(null, AUTHORIZED_MODEL);
      expect(typeof response.headers['x-request-id']).toBe('string');
      expect(response.headers['x-oneapi-request-id']).toBe(response.headers['x-request-id']);
      expect(response.json().error.request_id).toBe(response.headers['x-request-id']);
    });
  });

  describe('Step 4：准入后的占位 handler（501，不伪造模型成功）', () => {
    it.each(['/v1/chat/completions', '/v1/responses', '/v1/messages'] as const)(
      'POST %s 通过准入后返回 501 model_dispatch_not_implemented',
      async (url) => {
        const secret = await seedCallerAndKey();
        const response = await app.inject({
          method: 'POST',
          url,
          headers: { authorization: `Bearer ${secret}` },
          payload: { model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] },
        });
        expect(response.statusCode).toBe(501);
        expect(response.json().error.code).toBe('model_dispatch_not_implemented');
        expect(response.json().error.type).toBe('service_error');
        expect(response.json()).not.toHaveProperty('choices');
        expect(response.json().error.request_id).toBe(response.headers['x-oneapi-request-id']);
      }
    );

    it('501 响应仍释放并发租约：maxConcurrency=1 时连续两个请求都到达 501', async () => {
      const secret = await seedCallerAndKey({ maxConcurrency: 1 });
      const first = await injectInference(secret, AUTHORIZED_MODEL);
      expect(first.statusCode).toBe(501);
      const second = await injectInference(secret, AUTHORIZED_MODEL);
      expect(second.statusCode).toBe(501);
    });

    it('请求体缺少模型名 → 403 model_not_allowed（fail closed，不进入 RPM/并发）', async () => {
      const secret = await seedCallerAndKey();
      const response = await app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${secret}` },
        payload: { messages: [{ role: 'user', content: 'ping' }] },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('model_not_allowed');
    });

    it('GET /v1/models 不占并发租约（design §4 第 5 步），行为不变', async () => {
      const secret = await seedCallerAndKey({ maxConcurrency: 1 });
      await redis.hset(`seat:conc:${CALLER_BASE.callerId}`, 'test-filler-lease', String(Date.now() + 60_000));
      const response = await app.inject({
        method: 'GET',
        url: '/v1/models',
        headers: { authorization: `Bearer ${secret}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ models: [AUTHORIZED_MODEL] });
    });
  });
});

describe('请求生命周期释放租约（Step 1：正常结束 / 抛错 / 客户端 abort，真实服务端）', () => {
  let admin: Awaited<ReturnType<typeof createAdminClient>>;
  let pool: Pool;
  let service: CallerService;
  let redis: ReturnType<typeof createAdmissionRedis>;
  let app: FastifyInstance;
  let baseUrl: string;
  let secret: string;
  const concurrencyKey = `seat:conc:${CALLER_BASE.callerId}`;

  /** 可控的「测试下游」：悬挂开关打开时进入后悬挂直到放行；关闭时立即返回（后续验证请求用）。 */
  function createHangingDownstream() {
    let waiting: (() => void) | null = null;
    let mode: 'ok' | 'throw' = 'ok';
    let hangEnabled = false;
    let entered = 0;
    return {
      handler: async (): Promise<unknown> => {
        entered += 1;
        if (hangEnabled) {
          await new Promise<void>((resolve) => {
            waiting = resolve;
          });
        }
        if (mode === 'throw') throw new Error('simulated downstream failure');
        return { ok: true };
      },
      release: (): void => {
        waiting?.();
        waiting = null;
      },
      setMode: (next: 'ok' | 'throw'): void => {
        mode = next;
      },
      setHang: (next: boolean): void => {
        hangEnabled = next;
      },
      enteredCount: (): number => entered,
      reset: (): void => {
        entered = 0;
      },
    };
  }

  let downstream: ReturnType<typeof createHangingDownstream>;

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    const keys = new ApiKeyRepository(pool);
    const callers = new CallerRepository(pool);
    service = new CallerService({ pool, callers, keys, audit: new AuditRepository(pool) });

    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);

    downstream = createHangingDownstream();
    const concurrency = new ConcurrencyLimiter({ redis });
    app = buildApp();
    attachLeaseReleaseHooks(app, concurrency);
    const admission = createAdmissionHook({
      callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }),
      rpmLimiter: new RpmLimiter({ redis }),
      concurrency,
    });
    // 测试下游：与推理路由同一准入链，handler 悬挂以观察租约占用。
    app.post('/v1/chat/completions', { preHandler: admission }, downstream.handler);
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    await deleteRpmKeys(redis);
    await deleteConcurrencyKeys(redis);
    downstream.reset();
    downstream.setMode('ok');
    downstream.setHang(false);
    const caller = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, {
      ...CALLER_BASE,
      maxConcurrency: 1,
    });
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    secret = key.secret;
  });

  // 放行任何悬挂中的 handler，避免上一用例的悬挂请求泄漏进下一用例。
  afterEach(() => {
    downstream.release();
    downstream.setHang(false);
  });

  afterAll(async () => {
    downstream.release();
    await app.close();
    await closeAdmissionRedis(redis);
    await closeDb(pool);
    await admin.end();
  });

  /** 发起进入悬挂下游的推理请求。 */
  function startHeldRequest(signal?: AbortSignal): Promise<Response> {
    return fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
      signal,
    });
  }

  const injectRequest = () =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] },
    });

  it('limit=1：第一个请求进入下游并悬挂，第二个请求 429；第一个正常结束后释放，新请求通过', async () => {
    downstream.setHang(true);
    const held = startHeldRequest();
    await waitFor(() => downstream.enteredCount() === 1);

    const rejected = await injectRequest();
    expect(rejected.statusCode).toBe(429);
    expect(rejected.json().error.code).toBe('caller_concurrency_limit_exceeded');
    expect(Number(rejected.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // 放行悬挂的 handler：正常响应结束路径（onResponse）必须释放租约。
    downstream.release();
    const response = await held;
    expect(response.status).toBe(200);

    await waitFor(async () => (await redis.hlen(concurrencyKey)) === 0);
    // 后续请求不再悬挂：验证释放后的名额确实可以被新请求使用。
    downstream.setHang(false);
    const followUp = await injectRequest();
    expect(followUp.statusCode).toBe(200);
    expect(followUp.json()).toEqual({ ok: true });
  }, 10_000);

  it('handler 抛错 → 500 响应且租约释放，新请求通过', async () => {
    downstream.setHang(true);
    const held = startHeldRequest();
    await waitFor(() => downstream.enteredCount() === 1);

    const rejected = await injectRequest();
    expect(rejected.statusCode).toBe(429);

    // 放行并让 handler 抛错：错误路径（onError + onResponse）必须释放租约。
    downstream.setMode('throw');
    downstream.release();
    const response = await held;
    expect(response.status).toBe(500);

    await waitFor(async () => (await redis.hlen(concurrencyKey)) === 0);
    downstream.setMode('ok');
    downstream.setHang(false);
    const followUp = await injectRequest();
    expect(followUp.statusCode).toBe(200);
  }, 10_000);

  it('客户端 abort → onRequestAbort 释放租约（aborted 场景真实测试），新请求通过', async () => {
    downstream.setHang(true);
    const controller = new AbortController();
    const held = startHeldRequest(controller.signal);
    await waitFor(() => downstream.enteredCount() === 1);
    const rejectedWhileHeld = await injectRequest();
    expect(rejectedWhileHeld.statusCode).toBe(429);

    controller.abort();
    await expect(held).rejects.toThrow();
    // abort 路径不经过 onResponse：租约必须由 onRequestAbort 钩子释放。
    await waitFor(async () => (await redis.hlen(concurrencyKey)) === 0);

    downstream.setHang(false);
    downstream.release();
    const followUp = await injectRequest();
    expect(followUp.statusCode).toBe(200);
  }, 10_000);
});

describe('多副本一致性与准入存储故障（Step 5）', () => {
  let admin: Awaited<ReturnType<typeof createAdminClient>>;
  let pool: Pool;
  let service: CallerService;
  let redisA: ReturnType<typeof createAdmissionRedis>;
  let redisB: ReturnType<typeof createAdmissionRedis>;
  let appA: FastifyInstance;
  let appB: FastifyInstance;
  let baseUrlA: string;
  let secret = '';
  const concurrencyKey = `seat:conc:${CALLER_BASE.callerId}`;

  let waiting: (() => void) | null = null;
  let entered = 0;
  // 悬挂开关：并发跨副本用例置 true 让 A 的请求悬挂占位；其余用例请求立即完成。
  let hangEnabled = false;

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    const keys = new ApiKeyRepository(pool);
    const callers = new CallerRepository(pool);
    service = new CallerService({ pool, callers, keys, audit: new AuditRepository(pool) });

    redisA = createAdmissionRedis(integrationRedisUrl());
    redisB = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redisA);
    await waitForAdmissionReady(redisB);

    const admissionFor = (redis: ReturnType<typeof createAdmissionRedis>) =>
      createAdmissionHook({
        callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }),
        rpmLimiter: new RpmLimiter({ redis }),
        concurrency: new ConcurrencyLimiter({ redis }),
      });
    const concurrencyA = new ConcurrencyLimiter({ redis: redisA });
    const concurrencyB = new ConcurrencyLimiter({ redis: redisB });

    // 副本 A：可悬挂下游，用于并发占用；副本 B：501 占位路由。
    appA = buildApp();
    attachLeaseReleaseHooks(appA, concurrencyA);
    appA.post('/v1/chat/completions', { preHandler: admissionFor(redisA) }, async () => {
      entered += 1;
      if (hangEnabled) {
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      }
      return { ok: true, replica: 'a' };
    });
    await appA.listen({ port: 0, host: '127.0.0.1' });
    baseUrlA = `http://127.0.0.1:${(appA.server.address() as AddressInfo).port}`;

    appB = buildApp();
    attachLeaseReleaseHooks(appB, concurrencyB);
    registerInferenceRoutes(appB, { admission: admissionFor(redisB) });
    await appB.ready();
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    await deleteRpmKeys(redisA);
    await deleteConcurrencyKeys(redisA);
    entered = 0;
    hangEnabled = false;
    const caller = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CALLER_BASE);
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    secret = key.secret;
  });

  afterEach(() => {
    // 放行任何悬挂中的 handler，避免上一用例的悬挂请求泄漏进下一用例。
    waiting?.();
    waiting = null;
    hangEnabled = false;
  });

  afterAll(async () => {
    waiting?.();
    await appA.close();
    await appB.close();
    await closeAdmissionRedis(redisA);
    await closeAdmissionRedis(redisB);
    await closeDb(pool);
    await admin.end();
  });

  const injectB = () =>
    appB.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] },
    });

  it('RPM 跨副本共享：A、B 交替消耗同一窗口，超限后两个副本都 429', async () => {
    await service.updateCaller({ actor: 'seed', actorRole: 'admin' }, CALLER_BASE.callerId, { rpmLimit: 2 });

    const first = await fetch(`${baseUrlA}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    });
    expect(first.status).toBe(200);
    expect(await injectB().then((r) => r.statusCode)).toBe(501);

    const thirdA = await fetch(`${baseUrlA}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    });
    expect(thirdA.status).toBe(429);
    const rejectedB = await injectB();
    expect(rejectedB.statusCode).toBe(429);
    expect(rejectedB.json().error.code).toBe('caller_rpm_limit_exceeded');
  }, 10_000);

  it('并发跨副本共享：A 的悬挂请求占位，B 看到 429；A 结束后 B 通过', async () => {
    await service.updateCaller({ actor: 'seed', actorRole: 'admin' }, CALLER_BASE.callerId, { maxConcurrency: 1 });
    hangEnabled = true;

    const held = fetch(`${baseUrlA}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    });
    await waitFor(() => entered === 1);

    const rejectedB = await injectB();
    expect(rejectedB.statusCode).toBe(429);
    expect(rejectedB.json().error.code).toBe('caller_concurrency_limit_exceeded');

    // 放行 A 的悬挂请求：A 正常结束释放租约（跨副本可见），随后 B 通过。
    waiting?.();
    waiting = null;
    expect((await held).status).toBe(200);

    await waitFor(async () => (await redisA.hlen(concurrencyKey)) === 0);
    expect((await injectB()).statusCode).toBe(501);
  }, 10_000);

  it('吊销跨副本立即生效：不依赖缓存，两个副本都 401', async () => {
    const keyRecord = await service.listKeys(CALLER_BASE.callerId);
    expect((await injectB()).statusCode).toBe(501);

    await service.revokeKey(
      { actor: 'seed', actorRole: 'admin' },
      CALLER_BASE.callerId,
      keyRecord[0]?.keyId ?? 'missing'
    );

    const a = await fetch(`${baseUrlA}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    });
    expect(a.status).toBe(401);
    expect((await injectB()).statusCode).toBe(401);
  });

  it('停用跨副本立即生效：两个副本都 403 caller_disabled', async () => {
    await service.updateCaller({ actor: 'seed', actorRole: 'admin' }, CALLER_BASE.callerId, { status: 'disabled' });

    const a = await fetch(`${baseUrlA}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    });
    expect(a.status).toBe(403);
    const b = await injectB();
    expect(b.statusCode).toBe(403);
    expect(b.json().error.code).toBe('caller_disabled');
  });
});

describe('准入存储故障 fail closed 与恢复（Step 5）', () => {
  let admin: Awaited<ReturnType<typeof createAdminClient>>;
  let pool: Pool;
  let service: CallerService;
  let redis: ReturnType<typeof createAdmissionRedis>;

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    const keys = new ApiKeyRepository(pool);
    const callers = new CallerRepository(pool);
    service = new CallerService({ pool, callers, keys, audit: new AuditRepository(pool) });
    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    await deleteRpmKeys(redis);
    await deleteConcurrencyKeys(redis);
  });

  afterAll(async () => {
    await closeAdmissionRedis(redis);
    await closeDb(pool);
    await admin.end();
  });

  async function seedKey(callerOverrides: Record<string, unknown> = {}): Promise<string> {
    const caller = await service.createCaller(
      { actor: 'seed', actorRole: 'admin' },
      { ...CALLER_BASE, ...callerOverrides }
    );
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    return key.secret;
  }

  const inferenceRequest = (app: FastifyInstance, secret: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${secret}` },
      payload: { model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] },
    });

  it('PG 查询失败（注入）→ 503 admission_store_unavailable + Retry-After: 5，不使用缓存绕过；恢复后无需重启', async () => {
    const secret = await seedKey();
    const outage = { failing: false };
    const realKeys = new ApiKeyRepository(pool);
    const realCallers = new CallerRepository(pool);
    const pgOutage = new Error('simulated pg outage');
    // 只代理鉴权链会触发的读方法；失败与恢复切换不重启进程、不重建应用。
    const flakyKeys = {
      findByHash: async (hash: string) => {
        if (outage.failing) throw pgOutage;
        return realKeys.findByHash(hash);
      },
      touchLastUsed: async (keyId: string, at: Date) => {
        if (outage.failing) throw pgOutage;
        return realKeys.touchLastUsed(keyId, at);
      },
    } as unknown as ApiKeyRepository;
    const flakyCallers = {
      findById: async (callerId: string) => {
        if (outage.failing) throw pgOutage;
        return realCallers.findById(callerId);
      },
      listModelPatterns: async (callerId: string) => {
        if (outage.failing) throw pgOutage;
        return realCallers.listModelPatterns(callerId);
      },
    } as unknown as CallerRepository;

    const concurrency = new ConcurrencyLimiter({ redis });
    const app = buildApp();
    attachLeaseReleaseHooks(app, concurrency);
    registerInferenceRoutes(app, {
      admission: createAdmissionHook({
        callerAuth: createCallerAuthHook({ keys: flakyKeys, callers: flakyCallers, trustedProxyCidrs: [] }),
        rpmLimiter: new RpmLimiter({ redis }),
        concurrency,
      }),
    });
    await app.ready();
    try {
      outage.failing = true;
      const failed = await inferenceRequest(app, secret);
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error.code).toBe('admission_store_unavailable');
      expect(failed.headers['retry-after']).toBe('5');

      // 恢复：同一应用、同一进程，不重启。
      outage.failing = false;
      const recovered = await inferenceRequest(app, secret);
      expect(recovered.statusCode).toBe(501);
      expect(recovered.json().error.code).toBe('model_dispatch_not_implemented');
    } finally {
      await app.close();
    }
  });

  it('PG 真实不可达 → 503 快速返回（fail closed，不降级放行）', async () => {
    const secret = await seedKey();
    const deadPool = new Pool({ connectionString: 'postgres://postgres:postgres@127.0.0.1:1/none' });
    const concurrency = new ConcurrencyLimiter({ redis });
    const app = buildApp();
    attachLeaseReleaseHooks(app, concurrency);
    registerInferenceRoutes(app, {
      admission: createAdmissionHook({
        callerAuth: createCallerAuthHook({
          keys: new ApiKeyRepository(deadPool),
          callers: new CallerRepository(deadPool),
          trustedProxyCidrs: [],
        }),
        rpmLimiter: new RpmLimiter({ redis }),
        concurrency,
      }),
    });
    await app.ready();
    try {
      const started = performance.now();
      const response = await inferenceRequest(app, secret);
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('admission_store_unavailable');
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      await app.close();
      await deadPool.end();
    }
  });

  it('Redis 断开 → 503；同一进程重连 → 恢复处理（真实断连路径，Task 6 评审 M2 交接项）', async () => {
    const secret = await seedKey();
    const reconnectRedis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(reconnectRedis);
    const concurrency = new ConcurrencyLimiter({ redis: reconnectRedis });
    const app = buildApp();
    attachLeaseReleaseHooks(app, concurrency);
    registerInferenceRoutes(app, {
      admission: createAdmissionHook({
        callerAuth: createCallerAuthHook({
          keys: new ApiKeyRepository(pool),
          callers: new CallerRepository(pool),
          trustedProxyCidrs: [],
        }),
        rpmLimiter: new RpmLimiter({ redis: reconnectRedis }),
        concurrency,
      }),
    });
    await app.ready();
    try {
      expect((await inferenceRequest(app, secret)).statusCode).toBe(501);

      // 模拟 Redis 断连：命令立即失败（enableOfflineQueue=false），准入 fail closed。
      reconnectRedis.disconnect();
      const failed = await inferenceRequest(app, secret);
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error.code).toBe('admission_store_unavailable');

      // 同一进程重连恢复，无需重启。
      await reconnectRedis.connect();
      await waitForAdmissionReady(reconnectRedis);
      const recovered = await inferenceRequest(app, secret);
      expect(recovered.statusCode).toBe(501);
    } finally {
      await app.close();
      await closeAdmissionRedis(reconnectRedis);
    }
  });
});
