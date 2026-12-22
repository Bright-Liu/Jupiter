import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Pool, type Client } from 'pg';

import { buildApp } from '../../src/app.js';
import { closeAdmissionRedis, createAdmissionRedis, waitForAdmissionReady } from '../../src/admission/redis.js';
import { RpmLimiter } from '../../src/admission/rpm-limiter.js';
import { createCallerAuthHook } from '../../src/auth/caller-auth.js';
import { registerModelsRoutes } from '../../src/routes/models.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import { CallerService } from '../../src/callers/service.js';
import { createApiKeyMaterial } from '../../src/callers/api-keys.js';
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

const ADMIN_TOKEN = 'admin-test-token-0123456789abcdef';

const CALLER_BASE = {
  callerId: 'new-api-1',
  displayName: 'New API 生产实例',
  owner: 'platform-team',
  rpmLimit: 600,
  maxConcurrency: 30,
  allowedCidrs: [] as string[],
  modelPatterns: ['agy-gemini-*'],
};

describe('caller APIKey 鉴权（preHandler 契约）', () => {
  let admin: Client;
  let pool: Pool;
  let app: FastifyInstance;
  let service: CallerService;
  let keys: ApiKeyRepository;
  let callers: CallerRepository;
  let callerAuth: ReturnType<typeof createCallerAuthHook>;
  let redis: ReturnType<typeof createAdmissionRedis>;

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    keys = new ApiKeyRepository(pool);
    callers = new CallerRepository(pool);
    const audit = new AuditRepository(pool);
    service = new CallerService({ pool, callers, keys, audit });

    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);

    app = buildApp();
    callerAuth = createCallerAuthHook({ keys, callers, trustedProxyCidrs: ['10.0.0.0/8'] });
    registerModelsRoutes(app, { callerAuth, rpmLimiter: new RpmLimiter({ redis }) });
    // 测试下游探针：与 /v1/models 挂同一个 preHandler，用于断言「拒绝时不调用下游 handler」
    // 以及成功路径写入 request.caller / request.apiKeyId / request.callerModelPatterns。
    app.get(
      '/v1/_authz-probe',
      { preHandler: callerAuth },
      async (request) => ({
        called: true,
        callerId: request.caller?.callerId ?? null,
        apiKeyId: request.apiKeyId ?? null,
        patterns: request.callerModelPatterns ?? null,
      })
    );
    await app.ready();
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    // 清空 RPM 窗口：成功路径会消耗限额，保证用例从确定状态起步。
    await deleteRpmKeys(redis);
  });

  afterAll(async () => {
    await app.close();
    await closeDb(pool);
    await admin.end();
    await closeAdmissionRedis(redis);
  });

  const injectProbe = (headers: Record<string, string> = {}, remoteAddress?: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/_authz-probe',
      headers,
      ...(remoteAddress !== undefined ? { remoteAddress } : {}),
    });

  const injectModels = (headers: Record<string, string> = {}, remoteAddress?: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/models',
      headers,
      ...(remoteAddress !== undefined ? { remoteAddress } : {}),
    });

  async function seedCallerAndKey(overrides: Record<string, unknown> = {}) {
    const caller = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, { ...CALLER_BASE, ...overrides });
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    return { caller, key };
  }

  describe('Step 1：鉴权拒绝路径（每种拒绝都不调用下游 handler）', () => {
    it('401 caller_api_key_required：缺失 Authorization 头', async () => {
      for (const headers of [{}, { authorization: '' }] as const) {
        const response = await injectProbe(headers);
        expect(response.statusCode, JSON.stringify(headers)).toBe(401);
        expect(response.json().error.code).toBe('caller_api_key_required');
        expect(response.json().called).toBeUndefined();
      }
    });

    it('401 caller_api_key_invalid：格式错误（非 Bearer、Bearer 空串、sk-seat 形态不符）', async () => {
      for (const header of ['Basic abc', 'Bearer', 'Bearer ', 'Bearer garbage', 'Bearer sk-seat-tooshort']) {
        const response = await injectProbe({ authorization: header });
        expect(response.statusCode, header).toBe(401);
        expect(response.json().error.code).toBe('caller_api_key_invalid');
        expect(response.json().called).toBeUndefined();
      }
    });

    it('401 caller_api_key_invalid：格式正确但数据库中不存在（未知 key）', async () => {
      const unknown = createApiKeyMaterial();
      const response = await injectProbe({ authorization: `Bearer ${unknown.secret}` });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('caller_api_key_invalid');
      expect(response.json().called).toBeUndefined();
    });

    it('401 caller_api_key_invalid：已吊销的 key（其他有效 key 不受影响）', async () => {
      const { key } = await seedCallerAndKey();
      await service.revokeKey({ actor: 'seed', actorRole: 'admin' }, 'new-api-1', key.keyId);

      const revoked = await injectProbe({ authorization: `Bearer ${key.secret}` });
      expect(revoked.statusCode).toBe(401);
      expect(revoked.json().error.code).toBe('caller_api_key_invalid');
      expect(revoked.json().called).toBeUndefined();

      // spec「吊销泄露的 key」：同一接入方新创建的 key 继续可用。
      const replacement = await service.createKey({ actor: 'seed', actorRole: 'admin' }, 'new-api-1');
      const ok = await injectProbe({ authorization: `Bearer ${replacement.secret}` });
      expect(ok.statusCode).toBe(200);
    });

    it('401 caller_api_key_invalid：已过期的 key（不进入模型授权与坐席调度）', async () => {
      const caller = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CALLER_BASE);
      // createKey 拒绝过去时间，过期路径用仓库直插（expiresAt 在过去）。
      const material = createApiKeyMaterial();
      await keys.create({
        callerId: caller.callerId,
        keyPrefix: material.prefix,
        keyHash: material.hash,
        expiresAt: new Date(Date.now() - 60_000),
      });

      const response = await injectProbe({ authorization: `Bearer ${material.secret}` });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('caller_api_key_invalid');
      expect(response.json().called).toBeUndefined();
    });

    it('401 消息不区分「key 不存在 / 哈希不匹配 / 吊销 / 过期」，且不回显提交内容（spec：防枚举）', async () => {
      const { key } = await seedCallerAndKey();
      // 哈希不匹配：同长度的错误随机段（key 仍处于 active 时呈现）。
      const wrongSecret = `${key.secret.slice(0, -1)}A`;
      const unknown = createApiKeyMaterial();

      const messages: string[] = [];
      // 未知 key（格式正确、库中无此哈希）。
      let response = await injectProbe({ authorization: `Bearer ${unknown.secret}` });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('caller_api_key_invalid');
      messages.push(response.json().error.message);

      // 哈希不匹配（active key 的错误副本）。
      response = await injectProbe({ authorization: `Bearer ${wrongSecret}` });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('caller_api_key_invalid');
      messages.push(response.json().error.message);

      // 吊销后呈现原 key。
      await service.revokeKey({ actor: 'seed', actorRole: 'admin' }, 'new-api-1', key.keyId);
      response = await injectProbe({ authorization: `Bearer ${key.secret}` });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('caller_api_key_invalid');
      messages.push(response.json().error.message);

      // 三种拒绝共用同一条稳定消息，且不包含任何提交内容片段。
      expect(new Set(messages).size).toBe(1);
      for (const fragment of [unknown.secret.slice(0, 16), key.secret.slice(0, 16)]) {
        expect(messages[0]).not.toContain(fragment);
      }
    });

    it('403 caller_disabled：停用接入方的有效 key', async () => {
      const { key } = await seedCallerAndKey();
      await service.updateCaller({ actor: 'seed', actorRole: 'admin' }, 'new-api-1', { status: 'disabled' });

      const response = await injectProbe({ authorization: `Bearer ${key.secret}` });
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('caller_disabled');
      expect(response.json().called).toBeUndefined();
    });
  });

  describe('Step 2：成功路径与请求上下文', () => {
    it('成功后下游 handler 可见 request.caller / request.apiKeyId / request.callerModelPatterns', async () => {
      const { caller, key } = await seedCallerAndKey({ modelPatterns: ['agy-gemini-*', 'o3'] });

      const response = await injectProbe({ authorization: `Bearer ${key.secret}` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        called: true,
        callerId: caller.callerId,
        apiKeyId: key.keyId,
        patterns: ['agy-gemini-*', 'o3'],
      });
    });

    it('成功请求把 last_used_at 置为新值；同一分钟内的后续请求不再次写入（Task 2 节流）', async () => {
      const { key } = await seedCallerAndKey();

      const first = await injectProbe({ authorization: `Bearer ${key.secret}` });
      expect(first.statusCode).toBe(200);
      const listed = await keys.listByCaller('new-api-1');
      const touched = listed.find((row) => row.keyId === key.keyId);
      expect(touched?.lastUsedAt).not.toBeNull();

      // 同一分钟内的第二次请求：节流窗口内不产生第二次写（lastUsedAt 值保持不变）。
      const second = await injectProbe({ authorization: `Bearer ${key.secret}` });
      expect(second.statusCode).toBe(200);
      const listedAgain = await keys.listByCaller('new-api-1');
      expect(listedAgain.find((row) => row.keyId === key.keyId)?.lastUsedAt?.getTime()).toBe(
        touched?.lastUsedAt?.getTime()
      );
    });
  });

  describe('Step 3（端到端）：来源 IP 白名单', () => {
    it('403 source_ip_not_allowed：来源不在白名单', async () => {
      const { key } = await seedCallerAndKey({ allowedCidrs: ['10.20.0.0/16'] });

      const response = await injectModels({ authorization: `Bearer ${key.secret}` }, '203.0.113.5');
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('source_ip_not_allowed');
    });

    it('200：来源属于白名单网段；可信代理场景按解析后的客户端地址判断', async () => {
      const { key } = await seedCallerAndKey({ allowedCidrs: ['203.0.113.0/24'] });

      // 直连来源 10.20.3.4 不在 203.0.113.0/24：拒绝。
      const direct = await injectModels({ authorization: `Bearer ${key.secret}` }, '10.20.3.4');
      expect(direct.statusCode).toBe(403);
      expect(direct.json().error.code).toBe('source_ip_not_allowed');

      // 对端 10.0.0.2 是可信代理，XFF 声明的客户端 203.0.113.7 命中白名单：放行。
      const proxied = await injectModels(
        { authorization: `Bearer ${key.secret}`, 'x-forwarded-for': '203.0.113.7' },
        '10.0.0.2'
      );
      expect(proxied.statusCode).toBe(200);
    });
  });

  describe('边界：管理凭证与接入方 key 互不通用', () => {
    it('401 caller_api_key_invalid：ADMIN_TOKEN 不能打开接入方路由（哈希查找天然不命中）', async () => {
      const response = await injectModels({ authorization: `Bearer ${ADMIN_TOKEN}` });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('caller_api_key_invalid');
    });
  });

  describe('准入基础设施故障（spec：PostgreSQL 不可用 fail closed）', () => {
    it('503 admission_store_unavailable：鉴权库不可达时拒绝并携带 Retry-After', async () => {
      // 绕过 createDb 的连通性验证，直接构造指向未监听端口的池。
      const deadPool = new Pool({
        connectionString: 'postgres://postgres:postgres@localhost:59999/seat_router',
      });
      const deadApp = buildApp();
      try {
        registerModelsRoutes(deadApp, {
          callerAuth: createCallerAuthHook({
            keys: new ApiKeyRepository(deadPool),
            callers: new CallerRepository(deadPool),
            trustedProxyCidrs: [],
          }),
          // 本用例在鉴权层已 503，不会触达 RPM；limit 依赖注入复用真实限制器。
          rpmLimiter: new RpmLimiter({ redis }),
        });
        await deadApp.ready();

        const material = createApiKeyMaterial();
        const response = await deadApp.inject({
          method: 'GET',
          url: '/v1/models',
          headers: { authorization: `Bearer ${material.secret}` },
        });
        expect(response.statusCode).toBe(503);
        expect(response.json().error.code).toBe('admission_store_unavailable');
        expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
      } finally {
        await deadApp.close();
        await deadPool.end();
      }
    });
  });
});
