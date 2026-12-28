import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { type Client, type Pool } from 'pg';

import { buildApp } from '../../src/app.js';
import { assertModelAllowed } from '../../src/admission/model-access.js';
import { closeAdmissionRedis, createAdmissionRedis, waitForAdmissionReady } from '../../src/admission/redis.js';
import { RpmLimiter } from '../../src/admission/rpm-limiter.js';
import { createCallerAuthHook } from '../../src/auth/caller-auth.js';
import { MODEL_CATALOG, registerModelsRoutes } from '../../src/routes/models.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import { CallerService } from '../../src/callers/service.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  createAdminClient,
  deleteRpmKeys,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateBusinessTables,
} from './support.js';

/** 断言抛出模型拒绝错误：AppError + code model_not_allowed + HTTP 403。 */
function expectModelRejected(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, 'expected model check to deny').toBeInstanceOf(Object);
  const error = caught as { code?: string; statusCode?: number; message?: string };
  expect(error.code).toBe('model_not_allowed');
  expect(error.statusCode).toBe(403);
}

describe('assertModelAllowed（纯逻辑契约）', () => {
  it('allows an exact model name match（spec：精确模型名）', () => {
    expect(() => assertModelAllowed('agy-gemini-4-carbon', ['agy-gemini-4-carbon'])).not.toThrow();
  });

  it('allows a model inside an authorized family prefix（spec：agy-gemini-* 场景）', () => {
    expect(() => assertModelAllowed('agy-gemini-4-carbon', ['agy-gemini-*'])).not.toThrow();
    expect(() => assertModelAllowed('agy-gemini-4-carbon-high', ['agy-gemini-*'])).not.toThrow();
  });

  it('rejects an unauthorized model with 403 model_not_allowed（spec：ge-assistant-* 场景）', () => {
    expectModelRejected(() => assertModelAllowed('agy-gemini-4-carbon', ['ge-assistant-*']));
  });

  it('rejects every model for an empty pattern list（空列表 = 全部拒绝，fail closed）', () => {
    expectModelRejected(() => assertModelAllowed('agy-gemini-4-carbon', []));
    expectModelRejected(() => assertModelAllowed('anything', []));
  });

  it('rejects every model when a bare * is present in the list（写入侧拒绝后的读侧兜底）', () => {
    expectModelRejected(() => assertModelAllowed('agy-gemini-4-carbon', ['*']));
    expectModelRejected(() => assertModelAllowed('any-model', ['agy-gemini-4-carbon', '*']));
  });

  it('rejects malformed model names instead of matching them', () => {
    expectModelRejected(() => assertModelAllowed('', ['agy-gemini-*']));
  });

  it('returns the matched authorization pattern（Task 8 评审 I1：指标 model 标签归一化的数据源）', () => {
    expect(assertModelAllowed('agy-gemini-4-carbon', ['agy-gemini-*'])).toBe('agy-gemini-*');
    expect(assertModelAllowed('gpt-4o', ['glm-5', 'gpt-4o'])).toBe('gpt-4o');
    expect(assertModelAllowed('foo-bar', ['exact-a', 'foo-*'])).toBe('foo-*');
  });
});

/** 断言 /v1/models 响应：OpenAI 兼容形状（data[].id）+ 兼容期保留的 models 数组。 */
function expectModelList(response: { statusCode: number; json: () => unknown }, models: string[]): void {
  expect(response.statusCode).toBe(200);
  const body = response.json() as {
    object: string;
    data: Array<{ id: string; object: string; created: number; owned_by: string }>;
    models: string[];
  };
  expect(body.object).toBe('list');
  expect(body.data.map((entry) => entry.id)).toEqual(models);
  for (const entry of body.data) {
    expect(entry.object).toBe('model');
    expect(entry.owned_by).toBe('jupiter');
    expect(Number.isInteger(entry.created)).toBe(true);
  }
  expect(body.models).toEqual(models);
}

describe('GET /v1/models（只返回本接入方被授权的模型）', () => {
  let admin: Client;
  let pool: Pool;
  let app: FastifyInstance;
  let service: CallerService;
  let redis: ReturnType<typeof createAdmissionRedis>;

  const CALLER_BASE = {
    displayName: 'New API 实例',
    owner: 'platform-team',
    rpmLimit: 600,
    maxConcurrency: 30,
    allowedCidrs: [] as string[],
  };

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    const callers = new CallerRepository(pool);
    const keys = new ApiKeyRepository(pool);
    service = new CallerService({ pool, callers, keys, audit: new AuditRepository(pool) });

    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);
    const rpmLimiter = new RpmLimiter({ redis });

    app = buildApp();
    registerModelsRoutes(app, { callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }), rpmLimiter });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    // RPM 计数在 Redis：PG 清表不会清窗口，限流用例需要空窗口起步。
    await deleteRpmKeys(redis);
  });

  afterAll(async () => {
    await app.close();
    await closeDb(pool);
    await admin.end();
    await closeAdmissionRedis(redis);
  });

  async function seedWithPatterns(
    callerId: string,
    modelPatterns: string[],
    overrides: { rpmLimit?: number } = {}
  ): Promise<string> {
    const caller = await service.createCaller(
      { actor: 'seed', actorRole: 'admin' },
      { ...CALLER_BASE, callerId, modelPatterns, ...overrides }
    );
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    return key.secret;
  }

  it('精确授权：只返回目录中被精确命中的模型', async () => {
    const secret = await seedWithPatterns('exact-caller', ['agy-gemini-4-carbon']);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    expectModelList(response, ['agy-gemini-4-carbon']);
  });

  it('模型族授权：返回目录中所有 agy-gemini- 前缀条目', async () => {
    const secret = await seedWithPatterns('family-caller', ['agy-gemini-*']);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    const expected = MODEL_CATALOG.filter((model) => model.startsWith('agy-gemini-'));
    expect(expected.length).toBeGreaterThan(0);
    expectModelList(response, expected);
  });

  it('空授权列表：models 为空（空列表全拒在列表接口的体现）', async () => {
    const secret = await seedWithPatterns('empty-caller', []);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    expectModelList(response, []);
  });

  it('未授权目录模型的接入方得到空列表，且响应不含其他接入方的授权信息', async () => {
    const secret = await seedWithPatterns('assistant-caller', ['ge-assistant-*']);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    expectModelList(response, []);
    expect(JSON.stringify(response.json())).not.toContain('exact-caller');
  });

  // GET /v1/models 不要求并发租约，但经过 RPM（design §4 第 6 步：对 /v1/* 模型 API 执行 RPM 限制）。
  // 计数走共享 Redis 滑动窗口（Task 6），同一个 caller 连续第二次请求被拒。
  it('GET /v1/models 受接入方 RPM 限制（共享 Redis 滑动窗口）', async () => {
    const secret = await seedWithPatterns('rpm-caller', ['agy-gemini-4-carbon'], { rpmLimit: 1 });
    const headers = { authorization: `Bearer ${secret}` };

    const first = await app.inject({ method: 'GET', url: '/v1/models', headers });
    expect(first.statusCode).toBe(200);
    expectModelList(first, ['agy-gemini-4-carbon']);

    const second = await app.inject({ method: 'GET', url: '/v1/models', headers });
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe('caller_rpm_limit_exceeded');
    const retryAfter = Number(second.headers['retry-after']);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
  });

  // 回归（评审 C1）：correlation.ts 接受调用方传入的合法 X-Request-Id。若把它当 ZSET member，
  // 同 ID 重放只更新自身 score，ZCARD 恒为 1，接入方可整窗绕过 429（评审席实证 limit=3 连发 5 个全放行）。
  // member 必须由服务端内部生成，永不依赖客户端输入。
  it('相同 X-Request-Id 重放不能绕过 RPM（member 由服务端内部生成）', async () => {
    const secret = await seedWithPatterns('rpm-replay', ['agy-gemini-4-carbon'], { rpmLimit: 3 });
    const headers = { authorization: `Bearer ${secret}`, 'x-request-id': 'replay-same-id-01' };

    const statuses: number[] = [];
    for (let index = 0; index < 5; index += 1) {
      const response = await app.inject({ method: 'GET', url: '/v1/models', headers });
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
  });
});
