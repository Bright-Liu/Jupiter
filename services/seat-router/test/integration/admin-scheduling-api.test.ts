import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { type Client, type Pool } from 'pg';

import { buildIdentityStateKey } from '@jupiter/contracts';

import { buildApp } from '../../src/app.js';
import { registerSchedulingAdminRoutes } from '../../src/admin/scheduling-routes.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { SchedulingBreakerStore } from '../../src/scheduling/breaker-store.js';
import { SCHEDULING_KEY_PREFIX } from '../../src/scheduling/identity-state-store.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * 身份管理 API 与策略 API 集成测试（tasks.md 4.1，Task 10）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）与
 * npm run typecheck。运行前置与其余集成测试一致：`docker compose up -d` 后以
 * DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 覆盖面（brief Step 1 逐条）：
 * - admin token 写全通（POST identities / PATCH identities / PATCH policy / POST breakers restore）。
 * - ops token 写全部 403 admin_forbidden，读（GET identities / policy）200。
 * - 创建→查询往返：credential_ref 返回的是引用串本身，响应无 credential_value/token 类字段。
 * - 重复创建 409 identity_conflict；负并发/空模型数组/未知 channel/非法 identity_id
 *   （含分隔符、大写、过短、下划线开头）/超长 credentialRef 400 invalid_identity_params；
 *   请求体形状错误 422 invalid_request_body（分层：形状 422 路由层，
 *   语义 400 服务层，与既有 admin/routes.ts 一致）。
 * - PATCH 冻结后 Redis state=frozen（pod=null）且 identity_updated 事件在场；解冻回 reserve。
 * - policy PATCH 后 GET 返回新值，审计 before ≠ after（白名单键 classification）。
 * - breakers restore 后 isActive=false（事件 channel_restored 由 SchedulingBreakerStore 落），
 *   重复恢复 restored=false 幂等，未知 scope 400 invalid_breaker_scope。
 * - 写操作审计双落：admin_audit（caller_id/key_id 为空）+ scheduling_events 同行在场。
 */

const ADMIN_TOKEN = 'admin-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-test-token-0123456789abcdef';
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` };
const OPS_AUTH = { authorization: `Bearer ${OPS_TOKEN}` };

/** 最小合法 create 载荷（camelCase 请求体，与既有 admin API 约定一致）。 */
const CREATE_BASE = {
  identityId: 'ge-prod-01',
  channel: 'channel2',
  projectRef: 'sample-ge-project',
  credentialRef: 'k8s:secret/jupiter/ge-credentials/ge-prod-01',
  allowedModels: ['gemini-*'],
  maxConcurrency: 3,
};

/** 读取身份的 Redis 七态条目（原始键直读，不经过 store 实例）。 */
async function readStateEntry(
  redis: Redis,
  identityId: string
): Promise<{ state: string; pod: string | null; generation: number } | null> {
  const raw = await redis.get(SCHEDULING_KEY_PREFIX + buildIdentityStateKey(identityId));
  return raw === null ? null : (JSON.parse(raw) as { state: string; pod: string | null; generation: number });
}

describe('身份与调度策略管理 API', () => {
  let admin: Client;
  let pool: Pool;
  let redis: Redis;
  let storeRedis: Redis;
  let app: FastifyInstance;
  let breakers: SchedulingBreakerStore;

  const injectJSON = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown
  ) => app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    redis = new Redis(integrationRedisUrl());
    // 装配约定：路由工厂在注入连接上建 IdentityStateStore（一实例一连接）；
    // 断言与清理用另一条连接（redis），绝不让两个 store 共享连接。
    storeRedis = new Redis(integrationRedisUrl());
    breakers = new SchedulingBreakerStore(pool);
    app = buildApp();
    registerSchedulingAdminRoutes(app, {
      adminTokens: [ADMIN_TOKEN],
      opsTokens: [OPS_TOKEN],
      pool,
      redis: storeRedis,
      // 本地 inject 的对端地址是 127.0.0.1，列为可信代理以驱动审计来源 IP 解析。
      trustedProxyCidrs: ['127.0.0.1/32'],
    });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateSchedulingTables(admin);
    await admin.query('TRUNCATE seat_control.admin_audit');
    // SCAN 删全部调度键，让用例之间从空键空间开始（与 reconciler 测试同法）。
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'seat:sched:*', 'COUNT', 100);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  });

  afterAll(async () => {
    await app.close();
    await closeDb(pool);
    await redis.quit();
    await storeRedis.quit();
    await admin.end();
  });

  describe('认证与角色', () => {
    it('401：缺失凭证与未知 token', async () => {
      for (const headers of [{}, { authorization: `Bearer wrong-token` }]) {
        const response = await injectJSON('GET', '/admin/v1/identities', headers);
        expect(response.statusCode, JSON.stringify(headers)).toBe(401);
        expect(response.json().error.code).toBe('admin_unauthorized');
      }
    });

    it('ops 可读（identities/policy），写操作全部 403 admin_forbidden', async () => {
      const readIdentities = await injectJSON('GET', '/admin/v1/identities', OPS_AUTH);
      expect(readIdentities.statusCode).toBe(200);
      expect(readIdentities.json().identities).toEqual([]);

      const readPolicy = await injectJSON('GET', '/admin/v1/scheduling/policy', OPS_AUTH);
      expect(readPolicy.statusCode).toBe(200);
      expect(readPolicy.json().policy).toBeNull();

      for (const [method, url, payload] of [
        ['POST', '/admin/v1/identities', CREATE_BASE],
        ['PATCH', '/admin/v1/identities/ge-prod-01', { maxConcurrency: 5 }],
        ['PATCH', '/admin/v1/scheduling/policy', { policyData: { classification: {} } }],
        ['POST', '/admin/v1/scheduling/breakers/channel:channel2/restore', {}],
      ] as const) {
        const response = await injectJSON(method, url, OPS_AUTH, payload);
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.json().error.code).toBe('admin_forbidden');
      }
      // 拒绝未产生任何状态变化：身份表仍为空、审计无行。
      const after = await injectJSON('GET', '/admin/v1/identities', OPS_AUTH);
      expect(after.json().identities).toEqual([]);
      const auditRows = await admin.query('SELECT count(*)::int AS n FROM seat_control.admin_audit');
      expect(auditRows.rows[0].n).toBe(0);
    });
  });

  describe('身份管理', () => {
    it('POST 创建 201：snake_case DTO 含运行时合并字段，审计与调度事件双落', async () => {
      const response = await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);
      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.identity_id).toBe('ge-prod-01');
      expect(body.channel).toBe('channel2');
      expect(body.max_concurrency).toBe(3);
      expect(body.enabled).toBe(true);
      expect(body.tos_frozen).toBe(false);
      // 新建正常身份播种 reserve（与 reconciler 播种规则一致），无占用。
      expect(body.state).toBe('reserve');
      expect(body.pod).toBeNull();
      expect(body.inflight).toBe(0);

      // 审计行：actor/来源 IP/关联 ID 齐全，caller_id/key_id 置空（调度身份不属接入方）。
      const correlationId = response.headers['x-request-id'];
      const auditResponse = await injectJSON('GET', '/admin/v1/audit?action=identity.create', ADMIN_AUTH);
      expect(auditResponse.statusCode).toBe(200);
      const auditEvent = auditResponse.json().events[0];
      expect(auditEvent.actor_role).toBe('admin');
      expect(auditEvent.source_ip).toBe('127.0.0.1');
      expect(auditEvent.correlation_id).toBe(correlationId);
      expect(auditEvent.caller_id).toBeNull();
      expect(auditEvent.key_id).toBeNull();
      expect(auditEvent.after.identityId).toBe('ge-prod-01');

      // 调度事件：identity_updated 在场，afterState=reserve，details.after 携带白名单快照。
      const events = await admin.query(
        `SELECT identity_id, kind, actor, after_state, details
         FROM seat_control.scheduling_events WHERE kind = 'identity_updated'`
      );
      expect(events.rows).toHaveLength(1);
      expect(events.rows[0].identity_id).toBe('ge-prod-01');
      expect(events.rows[0].actor).toBe(auditEvent.actor);
      expect(events.rows[0].after_state).toBe('reserve');
      expect(events.rows[0].details.after.identityId).toBe('ge-prod-01');
    });

    it('创建→查询往返：credential_ref 是引用串本身，响应无凭据正文类字段', async () => {
      await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);

      const list = await injectJSON('GET', '/admin/v1/identities', ADMIN_AUTH);
      expect(list.statusCode).toBe(200);
      const identity = list.json().identities[0];
      expect(identity.credential_ref).toBe('k8s:secret/jupiter/ge-credentials/ge-prod-01');
      // 白名单逐字段挑选：响应键集合封闭，凭据正文类字段（credential_value/token/secret）不存在。
      expect(Object.keys(identity).sort()).toEqual(
        [
          'identity_id',
          'channel',
          'project_ref',
          'credential_ref',
          'allowed_models',
          'max_concurrency',
          'enabled',
          'tos_frozen',
          'cooldown_until',
          'quota_exhausted',
          'notes',
          'created_at',
          'updated_at',
          'state',
          'pod',
          'inflight',
        ].sort()
      );
      expect(JSON.stringify(list.json())).not.toMatch(/credential_value|token|secret/i);
    });

    it('409：重复 identity_id 创建', async () => {
      await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);
      const duplicate = await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe('identity_conflict');
    });

    it('400：负并发、零并发、空模型数组、未知 channel、非法 identity_id、超长 credentialRef（服务层校验对齐库层 CHECK）', async () => {
      for (const [label, payload] of [
        ['负并发', { ...CREATE_BASE, maxConcurrency: -1 }],
        ['零并发', { ...CREATE_BASE, maxConcurrency: 0 }],
        ['空模型数组', { ...CREATE_BASE, allowedModels: [] }],
        ['未知 channel', { ...CREATE_BASE, channel: 'channel9' }],
        ['identity_id 含分隔符', { ...CREATE_BASE, identityId: 'bad:id' }],
        ['identity_id 大写', { ...CREATE_BASE, identityId: 'Abc-01' }],
        ['identity_id 两位', { ...CREATE_BASE, identityId: 'ab' }],
        ['identity_id 下划线开头', { ...CREATE_BASE, identityId: '_abc' }],
        ['credentialRef 超 256 字符', { ...CREATE_BASE, credentialRef: `k8s:secret/${'a'.repeat(256)}` }],
        ['空 projectRef', { ...CREATE_BASE, projectRef: '' }],
      ] as const) {
        const response = await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, payload);
        expect(response.statusCode, label).toBe(400);
        expect(response.json().error.code, label).toBe('invalid_identity_params');
      }
    });

    it('422：请求体形状错误（非对象、JSON 类型不对、未知字段）', async () => {
      const notObject = await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, [1, 2, 3]);
      expect(notObject.statusCode).toBe(422);
      expect(notObject.json().error.code).toBe('invalid_request_body');

      const wrongType = await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, {
        ...CREATE_BASE,
        maxConcurrency: '3',
      });
      expect(wrongType.statusCode).toBe(422);
      expect(wrongType.json().error.code).toBe('invalid_request_body');

      const unknownField = await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, {
        ...CREATE_BASE,
        credentialValue: 'should-never-be-accepted',
      });
      expect(unknownField.statusCode).toBe(422);
      expect(unknownField.json().error.code).toBe('invalid_request_body');
    });

    it('PATCH 冻结：Redis state=frozen（pod=null，代次+1）且 identity_updated 事件在场；解冻回 reserve', async () => {
      await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);
      // create 播种 reserve（generation=1）。
      expect(await readStateEntry(redis, 'ge-prod-01')).toMatchObject({ state: 'reserve', generation: 1 });

      const frozen = await injectJSON('PATCH', '/admin/v1/identities/ge-prod-01', ADMIN_AUTH, {
        tosFrozen: true,
      });
      expect(frozen.statusCode).toBe(200);
      expect(frozen.json().tos_frozen).toBe(true);
      expect(frozen.json().state).toBe('frozen');
      expect(frozen.json().pod).toBeNull();
      expect(await readStateEntry(redis, 'ge-prod-01')).toMatchObject({ state: 'frozen', pod: null, generation: 2 });

      const events = await admin.query(
        `SELECT before_state, after_state, details FROM seat_control.scheduling_events
         WHERE kind = 'identity_updated' ORDER BY event_id`
      );
      expect(events.rows).toHaveLength(2);
      expect(events.rows[1].before_state).toBe('reserve');
      expect(events.rows[1].after_state).toBe('frozen');
      expect(events.rows[1].details.before.tosFrozen).toBe(false);
      expect(events.rows[1].details.after.tosFrozen).toBe(true);

      const unfrozen = await injectJSON('PATCH', '/admin/v1/identities/ge-prod-01', ADMIN_AUTH, {
        tosFrozen: false,
      });
      expect(unfrozen.statusCode).toBe(200);
      expect(unfrozen.json().state).toBe('reserve');
      expect(await readStateEntry(redis, 'ge-prod-01')).toMatchObject({ state: 'reserve', pod: null, generation: 3 });
    });

    it('PATCH 启停：enabled=false → frozen，重新启用 → reserve', async () => {
      await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);

      const disabled = await injectJSON('PATCH', '/admin/v1/identities/ge-prod-01', ADMIN_AUTH, {
        enabled: false,
      });
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json().enabled).toBe(false);
      expect(disabled.json().state).toBe('frozen');
      expect(await readStateEntry(redis, 'ge-prod-01')).toMatchObject({ state: 'frozen', pod: null });

      const enabled = await injectJSON('PATCH', '/admin/v1/identities/ge-prod-01', ADMIN_AUTH, { enabled: true });
      expect(enabled.statusCode).toBe(200);
      expect(enabled.json().enabled).toBe(true);
      expect(enabled.json().state).toBe('reserve');
      expect(await readStateEntry(redis, 'ge-prod-01')).toMatchObject({ state: 'reserve', pod: null });
    });

    it('PATCH 不触启停字段时不改写 Redis 运行态（busy 等状态不被重置）', async () => {
      await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);

      const patched = await injectJSON('PATCH', '/admin/v1/identities/ge-prod-01', ADMIN_AUTH, {
        maxConcurrency: 10,
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().max_concurrency).toBe(10);
      expect(patched.json().state).toBe('reserve');
      // 运行态未被动过：仍是 create 播种的 generation=1 条目。
      expect(await readStateEntry(redis, 'ge-prod-01')).toMatchObject({ state: 'reserve', generation: 1 });
    });

    it('PATCH 404 与空 patch 400', async () => {
      const missing = await injectJSON('PATCH', '/admin/v1/identities/nobody', ADMIN_AUTH, { enabled: false });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe('identity_not_found');

      await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, CREATE_BASE);
      const empty = await injectJSON('PATCH', '/admin/v1/identities/ge-prod-01', ADMIN_AUTH, {});
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error.code).toBe('invalid_identity_params');
    });
  });

  describe('调度策略 API', () => {
    it('PATCH 后 GET 返回新值；审计 before ≠ after（白名单键 classification）', async () => {
      const first = await injectJSON('PATCH', '/admin/v1/scheduling/policy', ADMIN_AUTH, {
        policyData: { classification: { quota429Patterns: ['RESOURCE_EXHAUSTED'] } },
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().policy.version).toBe(1);

      const second = await injectJSON('PATCH', '/admin/v1/scheduling/policy', ADMIN_AUTH, {
        policyData: { classification: { quota429Patterns: ['QuotaFailure'] } },
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().policy.version).toBe(2);

      const read = await injectJSON('GET', '/admin/v1/scheduling/policy', ADMIN_AUTH);
      expect(read.statusCode).toBe(200);
      expect(read.json().policy.policy_data.classification).toEqual({ quota429Patterns: ['QuotaFailure'] });
      expect(read.json().policy.version).toBe(2);

      const auditResponse = await injectJSON('GET', '/admin/v1/audit?action=policy.update', ADMIN_AUTH);
      const events = auditResponse.json().events;
      expect(events).toHaveLength(2);
      // audit 列表 audit_id 倒序：events[0] 是第二次修改。
      expect(events[0].before.classification).toEqual({ quota429Patterns: ['RESOURCE_EXHAUSTED'] });
      expect(events[0].after.classification).toEqual({ quota429Patterns: ['QuotaFailure'] });
      expect(events[0].before).not.toEqual(events[0].after);

      // 调度事件 policy_updated 与审计双落：details.before/after 携带白名单快照。
      const policyEvents = await admin.query(
        `SELECT details FROM seat_control.scheduling_events WHERE kind = 'policy_updated' ORDER BY event_id`
      );
      expect(policyEvents.rows).toHaveLength(2);
      expect(policyEvents.rows[1].details.before).toEqual(events[0].before);
      expect(policyEvents.rows[1].details.after).toEqual(events[0].after);
      expect(policyEvents.rows[1].details.afterVersion).toBe(2);
    });

    it('策略形状错误 422、空 policyData 400 invalid_policy_params', async () => {
      const missing = await injectJSON('PATCH', '/admin/v1/scheduling/policy', ADMIN_AUTH, {});
      expect(missing.statusCode).toBe(422);
      expect(missing.json().error.code).toBe('invalid_request_body');

      const notObject = await injectJSON('PATCH', '/admin/v1/scheduling/policy', ADMIN_AUTH, {
        policyData: 'classification-rules',
      });
      expect(notObject.statusCode).toBe(422);
      expect(notObject.json().error.code).toBe('invalid_request_body');

      const empty = await injectJSON('PATCH', '/admin/v1/scheduling/policy', ADMIN_AUTH, { policyData: {} });
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error.code).toBe('invalid_policy_params');
    });
  });

  describe('熔断人工恢复', () => {
    it('restore 后 isActive=false；重复恢复 restored=false；审计与事件在场', async () => {
      await breakers.freeze('channel:channel2', { reasonClass: 'tos_403', actor: 'fault-handler-seed' });
      expect(await breakers.isActive('channel:channel2')).toBe(true);

      const restore = await injectJSON('POST', '/admin/v1/scheduling/breakers/channel:channel2/restore', ADMIN_AUTH, {});
      expect(restore.statusCode).toBe(200);
      expect(restore.json()).toEqual({ scope: 'channel:channel2', restored: true });
      expect(await breakers.isActive('channel:channel2')).toBe(false);

      const again = await injectJSON('POST', '/admin/v1/scheduling/breakers/channel:channel2/restore', ADMIN_AUTH, {});
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual({ scope: 'channel:channel2', restored: false });

      // 有效恢复才入管理审计（与 caller 服务「审计记生效变更」同口径）；事件由 breaker store 落。
      const auditResponse = await injectJSON('GET', '/admin/v1/audit?action=breaker.restore', ADMIN_AUTH);
      expect(auditResponse.json().events).toHaveLength(1);
      expect(auditResponse.json().events[0].after.scope).toBe('channel:channel2');
      const restoredEvents = await admin.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'channel_restored'`
      );
      expect(restoredEvents.rows[0].n).toBe(1);
    });

    it('400：未知 scope（恢复面只有 pool 与 channel:channel2）', async () => {
      const response = await injectJSON('POST', '/admin/v1/scheduling/breakers/channel:channel1/restore', ADMIN_AUTH, {});
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_breaker_scope');
    });
  });
});
