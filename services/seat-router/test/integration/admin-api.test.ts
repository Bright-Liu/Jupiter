import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { type Client, type Pool } from 'pg';
import { buildApp } from '../../src/app.js';
import { registerAdminRoutes } from '../../src/admin/routes.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import { CallerService } from '../../src/callers/service.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  truncateBusinessTables,
} from './support.js';

const ADMIN_TOKEN = 'admin-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-test-token-0123456789abcdef';
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` };
const OPS_AUTH = { authorization: `Bearer ${OPS_TOKEN}` };

const CREATE_BASE = {
  callerId: 'new-api-1',
  displayName: 'New API 生产实例',
  owner: 'platform-team',
  rpmLimit: 600,
  maxConcurrency: 30,
  modelPatterns: ['gpt-*', 'o3'],
};

describe('admin API', () => {
  let admin: Client;
  let pool: Pool;
  let app: FastifyInstance;
  let service: CallerService;

  const injectJSON = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown
  ) => app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    const callers = new CallerRepository(pool);
    const keys = new ApiKeyRepository(pool);
    const audit = new AuditRepository(pool);
    service = new CallerService({ pool, callers, keys, audit });
    app = buildApp();
    registerAdminRoutes(app, {
      adminTokens: [ADMIN_TOKEN],
      opsTokens: [OPS_TOKEN],
      callerService: service,
      audit,
      // 本地 inject 的对端地址是 127.0.0.1，把它列为可信代理以驱动 XFF 解析分支；
      // 10.0.0.0/8 供多级代理链用例使用。
      trustedProxyCidrs: ['127.0.0.1/32', '10.0.0.0/8'],
    });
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

  describe('认证与角色', () => {
    it('401：缺失凭证、非 Bearer 凭证与未知 token', async () => {
      for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: `Bearer wrong-token` }]) {
        const response = await injectJSON('GET', '/admin/v1/callers', headers);
        expect(response.statusCode, JSON.stringify(headers)).toBe(401);
        expect(response.json().error.code).toBe('admin_unauthorized');
        // 401 消息绝不回显提交的 token。
        expect(response.json().error.message).not.toContain('wrong-token');
      }
    });

    it('401：接入方 APIKey 不是管理员凭证（spec：使用接入方 key 访问管理 API）', async () => {
      const created = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);
      const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, created.callerId);

      for (const url of ['/admin/v1/callers', '/admin/v1/audit']) {
        const response = await injectJSON('GET', url, { authorization: `Bearer ${key.secret}` });
        expect(response.statusCode, url).toBe(401);
        expect(response.json().error.code).toBe('admin_unauthorized');
      }
    });

    it('ops 可读接入方，但写操作 403 且不产生任何配置变更（spec：运维只读）', async () => {
      await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);

      const read = await injectJSON('GET', '/admin/v1/callers', OPS_AUTH);
      expect(read.statusCode).toBe(200);
      expect(read.json().callers).toHaveLength(1);

      const before = (await injectJSON('GET', '/admin/v1/callers', OPS_AUTH)).json().callers.length;
      for (const [method, url, payload] of [
        ['POST', '/admin/v1/callers', CREATE_BASE],
        ['PATCH', '/admin/v1/callers/new-api-1', { rpmLimit: 1 }],
        ['DELETE', '/admin/v1/callers/new-api-1'],
        ['POST', '/admin/v1/callers/new-api-1/keys', {}],
        ['POST', '/admin/v1/callers/new-api-1/keys/00000000-0000-4000-8000-000000000000/revoke'],
      ] as const) {
        const response = await injectJSON(method, url, OPS_AUTH, payload);
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.json().error.code).toBe('admin_forbidden');
      }
      const after = (await injectJSON('GET', '/admin/v1/callers', OPS_AUTH)).json().callers.length;
      expect(after).toBe(before);
    });

    it('403：审计查询仅 admin 可用（design §8）', async () => {
      const response = await injectJSON('GET', '/admin/v1/audit', OPS_AUTH);
      expect(response.statusCode).toBe(403);
      expect(response.json().error.code).toBe('admin_forbidden');
    });
  });

  describe('接入方管理', () => {
    it('POST /callers 创建并写入含来源 IP 与关联 ID 的审计行（Task 3 交接的审计 MUST 验收点）', async () => {
      const response = await injectJSON('POST', '/admin/v1/callers', ADMIN_AUTH, CREATE_BASE);
      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.caller_id).toBe('new-api-1');
      expect(body.model_patterns).toEqual(['gpt-*', 'o3']);

      const correlationId = response.headers['x-request-id'];
      const auditResponse = await injectJSON(
        'GET',
        `/admin/v1/audit?action=caller.create&caller_id=new-api-1`,
        ADMIN_AUTH
      );
      expect(auditResponse.statusCode).toBe(200);
      const event = auditResponse.json().events[0];
      expect(event.actor_role).toBe('admin');
      expect(event.source_ip).toBe('127.0.0.1');
      expect(event.correlation_id).toBe(correlationId);
    });

    it('审计 source_ip 采信可信代理转发的 XFF 客户端地址（Task 5 可信代理解析交接项）', async () => {
      const response = await injectJSON(
        'POST',
        '/admin/v1/callers',
        { ...ADMIN_AUTH, 'x-forwarded-for': '203.0.113.9, 10.0.0.2' },
        CREATE_BASE
      );
      expect(response.statusCode).toBe(201);

      const auditResponse = await injectJSON('GET', '/admin/v1/audit?action=caller.create', ADMIN_AUTH);
      expect(auditResponse.json().events[0].source_ip).toBe('203.0.113.9');
    });

    it('审计 source_ip 忽略非可信对端的伪造 XFF，按真实对端地址记录', async () => {
      // inject 的对端地址覆盖为 203.0.113.5（不在可信网段）：XFF 声明的 10.9.9.9 必须被忽略。
      const response = await app.inject({
        method: 'POST',
        url: '/admin/v1/callers',
        headers: { ...ADMIN_AUTH, 'x-forwarded-for': '10.9.9.9' },
        remoteAddress: '203.0.113.5',
        payload: CREATE_BASE,
      });
      expect(response.statusCode).toBe(201);

      const auditResponse = await injectJSON('GET', '/admin/v1/audit?action=caller.create', ADMIN_AUTH);
      expect(auditResponse.json().events[0].source_ip).toBe('203.0.113.5');
    });

    it('GET /callers 列表与 GET /callers/:id 详情（详情含模型授权）', async () => {
      await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);

      const list = await injectJSON('GET', '/admin/v1/callers', ADMIN_AUTH);
      expect(list.statusCode).toBe(200);
      expect(list.json().callers[0].rpm_limit).toBe(600);

      const detail = await injectJSON('GET', '/admin/v1/callers/new-api-1', OPS_AUTH);
      expect(detail.statusCode).toBe(200);
      expect(detail.json().model_patterns).toEqual(['gpt-*', 'o3']);

      const unknown = await injectJSON('GET', '/admin/v1/callers/nobody', ADMIN_AUTH);
      expect(unknown.statusCode).toBe(404);
      expect(unknown.json().error.code).toBe('caller_not_found');
    });

    it('PATCH 修改限额且审计含修改前后值（spec：修改限额场景）', async () => {
      await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);

      const patched = await injectJSON(
        'PATCH',
        '/admin/v1/callers/new-api-1',
        ADMIN_AUTH,
        { rpmLimit: 300, maxConcurrency: 50 }
      );
      expect(patched.statusCode).toBe(200);
      expect(patched.json().rpm_limit).toBe(300);

      const auditResponse = await injectJSON(
        'GET',
        '/admin/v1/audit?action=caller.update&caller_id=new-api-1',
        ADMIN_AUTH
      );
      const event = auditResponse.json().events[0];
      // before/after 是领域记录快照，键名保持 camelCase；列级字段（actor_role 等）才是 snake_case。
      expect(event.before.rpmLimit).toBe(600);
      expect(event.after.rpmLimit).toBe(300);
      expect(event.after.maxConcurrency).toBe(50);
    });

    it('409：重复 caller_id 与物理删除被拒绝（提示停用）', async () => {
      await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);

      const duplicate = await injectJSON('POST', '/admin/v1/callers', ADMIN_AUTH, CREATE_BASE);
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe('caller_conflict');

      const del = await injectJSON('DELETE', '/admin/v1/callers/new-api-1', ADMIN_AUTH);
      expect(del.statusCode).toBe(409);
      expect(del.json().error.code).toBe('caller_delete_not_allowed');
      expect(del.json().error.message).toContain('停用');

      const still = await injectJSON('GET', '/admin/v1/callers/new-api-1', ADMIN_AUTH);
      expect(still.statusCode).toBe(200);
    });

    it('400/422：语义校验归服务层 400，请求体结构错误 422', async () => {
      const badPattern = await injectJSON('POST', '/admin/v1/callers', ADMIN_AUTH, {
        ...CREATE_BASE,
        callerId: 'AB',
      });
      expect(badPattern.statusCode).toBe(400);
      expect(badPattern.json().error.code).toBe('invalid_caller_input');

      const notObject = await injectJSON('POST', '/admin/v1/callers', ADMIN_AUTH, [1, 2, 3]);
      expect(notObject.statusCode).toBe(422);
      expect(notObject.json().error.code).toBe('invalid_request_body');
    });
  });

  describe('APIKey 管理', () => {
    it('POST keys 返回一次性明文且响应不含哈希；GET keys 只含元数据字段', async () => {
      const created = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);
      await service.createKey({ actor: 'seed', actorRole: 'admin' }, created.callerId);

      const made = await injectJSON('POST', '/admin/v1/callers/new-api-1/keys', ADMIN_AUTH, {
        expiresAt: '2027-01-15T00:00:00.000Z',
      });
      expect(made.statusCode).toBe(201);
      const madeBody = made.json();
      // Task 3 的密钥格式：sk-seat- + keyId 去连字符 + '.' + 43 位 base64url。
      expect(madeBody.secret).toMatch(/^sk-seat-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
      expect(madeBody.expires_at).toBe('2027-01-15T00:00:00.000Z');
      expect(JSON.stringify(madeBody)).not.toMatch(/hash/i);

      const list = await injectJSON('GET', '/admin/v1/callers/new-api-1/keys', OPS_AUTH);
      expect(list.statusCode).toBe(200);
      const keys = list.json().keys;
      expect(keys).toHaveLength(2);
      for (const key of keys) {
        expect(Object.keys(key).sort()).toEqual(
          ['caller_id', 'created_at', 'expires_at', 'key_id', 'key_prefix', 'last_used_at', 'revoked_at', 'status'].sort()
        );
      }
      expect(JSON.stringify(keys)).not.toContain(madeBody.secret);

      const malformed = await injectJSON('POST', '/admin/v1/callers/new-api-1/keys', ADMIN_AUTH, {
        expiresAt: 'not-a-date',
      });
      expect(malformed.statusCode).toBe(422);
      expect(malformed.json().error.code).toBe('invalid_request_body');
    });

    it('revoke：吊销成功、重复吊销与跨接入方统一 404', async () => {
      const created = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);
      const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, created.callerId);
      const other = await service.createCaller(
        { actor: 'seed', actorRole: 'admin' },
        { ...CREATE_BASE, callerId: 'new-api-2' }
      );
      const otherKey = await service.createKey({ actor: 'seed', actorRole: 'admin' }, other.callerId);

      const revoked = await injectJSON(
        'POST',
        `/admin/v1/callers/new-api-1/keys/${key.keyId}/revoke`,
        ADMIN_AUTH
      );
      expect(revoked.statusCode).toBe(200);
      expect(revoked.json().status).toBe('revoked');
      expect(revoked.json().revoked_at).not.toBeNull();

      const again = await injectJSON(
        'POST',
        `/admin/v1/callers/new-api-1/keys/${key.keyId}/revoke`,
        ADMIN_AUTH
      );
      expect(again.statusCode).toBe(404);
      expect(again.json().error.code).toBe('key_not_found');

      const cross = await injectJSON(
        'POST',
        `/admin/v1/callers/new-api-1/keys/${otherKey.keyId}/revoke`,
        ADMIN_AUTH
      );
      expect(cross.statusCode).toBe(404);
      expect(cross.json().error.code).toBe('key_not_found');
    });
  });

  describe('审计查询', () => {
    it('caller_id/action 过滤、from/to 时间窗、limit 封顶', async () => {
      const created = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);
      await service.updateCaller(
        { actor: 'seed', actorRole: 'admin' },
        created.callerId,
        { rpmLimit: 300 }
      );
      const other = await service.createCaller(
        { actor: 'seed', actorRole: 'admin' },
        { ...CREATE_BASE, callerId: 'new-api-2' }
      );

      const byCaller = await injectJSON(
        'GET',
        '/admin/v1/audit?caller_id=new-api-1',
        ADMIN_AUTH
      );
      expect(byCaller.json().events.map((e: { action: string }) => e.action).sort()).toEqual([
        'caller.create',
        'caller.update',
      ]);

      const byAction = await injectJSON('GET', '/admin/v1/audit?action=caller.create', ADMIN_AUTH);
      expect(byAction.json().events).toHaveLength(2);

      const from = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const withWindow = await injectJSON('GET', `/admin/v1/audit?from=${encodeURIComponent(from)}`, ADMIN_AUTH);
      expect(withWindow.json().events).toHaveLength(3);

      const to = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const excluded = await injectJSON('GET', `/admin/v1/audit?to=${encodeURIComponent(to)}`, ADMIN_AUTH);
      expect(excluded.json().events).toHaveLength(0);

      const limited = await injectJSON('GET', '/admin/v1/audit?limit=1', ADMIN_AUTH);
      expect(limited.json().events).toHaveLength(1);

      const overCap = await injectJSON('GET', '/admin/v1/audit?limit=201', ADMIN_AUTH);
      expect(overCap.statusCode).toBe(400);
      expect(overCap.json().error.code).toBe('invalid_audit_query');

      const unknownParam = await injectJSON('GET', '/admin/v1/audit?foo=1', ADMIN_AUTH);
      expect(unknownParam.statusCode).toBe(400);

      // 其他接入方的 key 操作审计不存在：new-api-2 尚无 key 事件
      const otherEvents = await injectJSON('GET', '/admin/v1/audit?caller_id=new-api-2', ADMIN_AUTH);
      expect(otherEvents.json().events[0].caller_id).toBe('new-api-2');
    });

    it('审计响应不包含任何密钥明文或哈希字段（spec：审计 MUST NOT 记录凭证）', async () => {
      const created = await service.createCaller({ actor: 'seed', actorRole: 'admin' }, CREATE_BASE);
      const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, created.callerId);

      const response = await injectJSON('GET', '/admin/v1/audit', ADMIN_AUTH);
      const serialized = JSON.stringify(response.json());
      expect(serialized).not.toContain(key.secret);
      expect(serialized).not.toMatch(/key_hash/i);
      for (const event of response.json().events) {
        expect(Object.keys(event).sort()).toEqual(
          [
            'action',
            'actor',
            'actor_role',
            'after',
            'audit_id',
            'before',
            'caller_id',
            'correlation_id',
            'created_at',
            'key_id',
            'source_ip',
          ].sort()
        );
      }
    });
  });
});
