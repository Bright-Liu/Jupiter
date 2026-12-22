import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { type Client, type Pool } from 'pg';

import { buildApp } from '../../src/app.js';
import { assertModelAllowed } from '../../src/admission/model-access.js';
import { createCallerAuthHook } from '../../src/auth/caller-auth.js';
import { MODEL_CATALOG, registerModelsRoutes } from '../../src/routes/models.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import { CallerService } from '../../src/callers/service.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createAdminClient, dropSeatControlSchema, integrationDatabaseUrl, truncateBusinessTables } from './support.js';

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
});

describe('GET /v1/models（只返回本接入方被授权的模型）', () => {
  let admin: Client;
  let pool: Pool;
  let app: FastifyInstance;
  let service: CallerService;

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

    app = buildApp();
    registerModelsRoutes(app, { callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }) });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
  });

  afterAll(async () => {
    await app.close();
    await closeDb(pool);
    await admin.end();
  });

  async function seedWithPatterns(callerId: string, modelPatterns: string[]): Promise<string> {
    const caller = await service.createCaller(
      { actor: 'seed', actorRole: 'admin' },
      { ...CALLER_BASE, callerId, modelPatterns }
    );
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    return key.secret;
  }

  it('精确授权：只返回目录中被精确命中的模型', async () => {
    const secret = await seedWithPatterns('exact-caller', ['agy-gemini-4-carbon']);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ models: ['agy-gemini-4-carbon'] });
  });

  it('模型族授权：返回目录中所有 agy-gemini- 前缀条目', async () => {
    const secret = await seedWithPatterns('family-caller', ['agy-gemini-*']);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    expect(response.statusCode).toBe(200);
    const expected = MODEL_CATALOG.filter((model) => model.startsWith('agy-gemini-'));
    expect(expected.length).toBeGreaterThan(0);
    expect(response.json()).toEqual({ models: expected });
  });

  it('空授权列表：models 为空（空列表全拒在列表接口的体现）', async () => {
    const secret = await seedWithPatterns('empty-caller', []);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ models: [] });
  });

  it('未授权目录模型的接入方得到空列表，且响应不含其他接入方的授权信息', async () => {
    const secret = await seedWithPatterns('assistant-caller', ['ge-assistant-*']);
    const response = await app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${secret}` } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ models: [] });
    expect(Object.keys(response.json())).toEqual(['models']);
    expect(JSON.stringify(response.json())).not.toContain('exact-caller');
  });

  // TODO(Task 6)：RPM 限制接入后取消本 skip —— GET /v1/models 不要求并发租约，但仍经过 RPM
  // （brief Step 4 / design §4 第 6 步：对 /v1/* 模型 API 执行 RPM 限制）。
  // 挂载点：registerModelsRoutes 的 preHandler 链中 callerAuth 之后追加 rpmLimiter 钩子；
  // Task 7 的模型转发管线复用同一钩子顺序。
  it.skip('GET /v1/models 受接入方 RPM 限制（Task 6 接入共享限流后启用）', async () => {
    // Task 6 提供跨副本共享的 Redis 滑动窗口后：把 caller 的 rpm_limit 压到 1，
    // 连续两次请求断言第二次 429 caller_rpm_limit_exceeded 且携带秒级 Retry-After。
  });
});
