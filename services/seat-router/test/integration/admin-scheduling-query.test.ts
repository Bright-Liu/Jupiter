import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { type Client, type Pool } from 'pg';

import { buildIdentityStateKey } from '@jupiter/contracts';

import { buildApp } from '../../src/app.js';
import { registerSchedulingAdminRoutes } from '../../src/admin/scheduling-routes.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { SCHEDULING_KEY_PREFIX } from '../../src/scheduling/identity-state-store.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * 调度状态与事件查询 API 集成测试（tasks.md 4.2，Task 11）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）与
 * npm run typecheck。运行前置与其余集成测试一致：`docker compose up -d` 后以
 * DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 覆盖面（计划文档 Task 11 Step 1 逐条）：
 * - seed 三身份不同状态 → state 端点按 state（Redis 值）/channel（PG 值）过滤正确、
 *   total 为过滤后总数、响应 DTO 白名单闭合且无任何凭据列（credential_ref 也不在此视图）。
 * - 无 Redis 状态的身份 state=null，不匹配 state 过滤但不出现在无过滤结果之外被隐藏。
 * - last_error_class 取该身份最近一条 upstream/dispatch 类事件；最近一条是成功回合
 *   （无 errorClass）时为 null——成功清空展示。三身份分别钉死 quota_429 / server_5xx /
 *   null 三种取值。
 * - events 端点 identity_id/kind 过滤与分页（limit 生效、total 恒全量计数、offset 越界
 *   返回空页且 total 不缩水）；空态形状恰为 { events: [], total: 0 }。
 * - 派单理由数据面：dispatch_finished / dispatch_unavailable / sticky_rebind 三类 kind
 *   可经 events 端点查出，reason 列与 details 原样透出。
 * - ops token 可读两端点；缺凭证 401。
 * - 查询参数形状错误 400 invalid_scheduling_query（strict 未知参数、limit 越界、
 *   state 超出七态枚举）。
 */

const ADMIN_TOKEN = 'admin-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-test-token-0123456789abcdef';
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` };
const OPS_AUTH = { authorization: `Bearer ${OPS_TOKEN}` };

/** 三个身份：A/C 走 channel2，B 走 channel1；identity_id 字典序 = 期望返回页序。 */
const IDENTITY_A = 'qa-alpha-01';
const IDENTITY_B = 'qa-beta-02';
const IDENTITY_C = 'qa-gamma-03';

function createPayload(identityId: string, channel: 'channel1' | 'channel2') {
  return {
    identityId,
    channel,
    projectRef: 'sample-ge-project',
    credentialRef: `k8s:secret/jupiter/ge-credentials/${identityId}`,
    allowedModels: ['gemini-*'],
    maxConcurrency: 3,
  };
}

/**
 * 铺一组合成的 upstream/dispatch 类事件（形状照抄各生产方：dispatch_finished 的
 * outcome/errorClass、quota_exhausted 的 classification、dispatch_unavailable 与
 * sticky_rebind 的 reason 列），供 last_error_class 与 events 过滤断言。
 * 事件按 append 顺序单调递增 event_id，「最近一条」即列表靠后者。
 */
async function seedSchedulingEvents(events: SchedulingEventRepository): Promise<void> {
  await events.append({
    identityId: IDENTITY_A,
    kind: 'dispatch_finished',
    correlationId: 'corr-a-1',
    details: { outcome: 'completed', leaseId: 'lease-a-1' },
  });
  await events.append({
    identityId: IDENTITY_A,
    kind: 'quota_exhausted',
    correlationId: 'corr-a-2',
    beforeState: 'warm_idle',
    afterState: 'cooldown',
    details: { classification: 'quota_429', cooldownUntilIso: '2026-12-31T00:00:00.000Z' },
  });
  await events.append({
    identityId: IDENTITY_B,
    kind: 'dispatch_finished',
    correlationId: 'corr-b-1',
    details: { outcome: 'failed', leaseId: 'lease-b-1', errorClass: 'server_5xx', httpStatus: 503 },
  });
  await events.append({
    callerId: 'caller-sample',
    kind: 'dispatch_unavailable',
    reason: 'no_available_identity',
    correlationId: 'corr-u-1',
    details: { model: 'gemini-2.5-pro', stage: 'selection', retryAfterSeconds: 30, exclusions: [] },
  });
  await events.append({
    identityId: IDENTITY_B,
    callerId: 'caller-sample',
    kind: 'sticky_rebind',
    reason: 'identity_frozen',
    correlationId: 'corr-s-1',
    beforeState: IDENTITY_B,
    afterState: IDENTITY_A,
    details: { count: 1 },
  });
  await events.append({
    identityId: IDENTITY_C,
    kind: 'quota_exhausted',
    correlationId: 'corr-c-1',
    details: { classification: 'quota_429' },
  });
  await events.append({
    identityId: IDENTITY_C,
    kind: 'dispatch_finished',
    correlationId: 'corr-c-2',
    details: { outcome: 'completed', leaseId: 'lease-c-2' },
  });
}

describe('调度状态与事件查询 API', () => {
  let admin: Client;
  let pool: Pool;
  let redis: Redis;
  let storeRedis: Redis;
  let app: FastifyInstance;

  const injectJSON = async (
    method: 'GET' | 'POST' | 'PATCH',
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
    app = buildApp();
    registerSchedulingAdminRoutes(app, {
      adminTokens: [ADMIN_TOKEN],
      opsTokens: [OPS_TOKEN],
      pool,
      redis: storeRedis,
      trustedProxyCidrs: ['127.0.0.1/32'],
    });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateSchedulingTables(admin);
    await admin.query('TRUNCATE seat_control.admin_audit');
    // SCAN 删全部调度键，让用例之间从空键空间开始（与既有调度测试同法）。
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

  /** 建三个身份；patchFrozen=true 时把 B 冻结（Redis 态 frozen，pod=null）。 */
  async function seedThreeIdentities(patchFrozen = false): Promise<void> {
    expect((await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, createPayload(IDENTITY_A, 'channel2'))).statusCode).toBe(201);
    expect((await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, createPayload(IDENTITY_B, 'channel1'))).statusCode).toBe(201);
    expect((await injectJSON('POST', '/admin/v1/identities', ADMIN_AUTH, createPayload(IDENTITY_C, 'channel2'))).statusCode).toBe(201);
    if (patchFrozen) {
      const patched = await injectJSON('PATCH', `/admin/v1/identities/${IDENTITY_B}`, ADMIN_AUTH, { tosFrozen: true });
      expect(patched.statusCode).toBe(200);
    }
  }

  describe('认证与角色', () => {
    it('ops token 可读两端点；缺凭证与未知 token 401', async () => {
      await seedThreeIdentities();
      const state = await injectJSON('GET', '/admin/v1/scheduling/state', OPS_AUTH);
      expect(state.statusCode).toBe(200);
      expect(state.json().total).toBe(3);

      const events = await injectJSON('GET', '/admin/v1/scheduling/events', OPS_AUTH);
      expect(events.statusCode).toBe(200);
      expect(events.json().total).toBe(3); // 三条 create 落的 identity_updated

      for (const headers of [{}, { authorization: 'Bearer wrong-token' }]) {
        const denied = await injectJSON('GET', '/admin/v1/scheduling/state', headers);
        expect(denied.statusCode, JSON.stringify(headers)).toBe(401);
        expect(denied.json().error.code).toBe('admin_unauthorized');
      }
    });
  });

  describe('调度状态查询', () => {
    it('合并视图：无过滤返回全量登记，DTO 白名单闭合且无凭据列', async () => {
      await seedThreeIdentities();

      const response = await injectJSON('GET', '/admin/v1/scheduling/state', ADMIN_AUTH);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.total).toBe(3);
      expect(body.identities).toHaveLength(3);
      // 页序 = IdentityRepository.list 的 ORDER BY identity_id（确定性翻页）。
      expect(body.identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([
        IDENTITY_A,
        IDENTITY_B,
        IDENTITY_C,
      ]);

      const alpha = body.identities[0];
      expect(alpha).toMatchObject({
        identity_id: IDENTITY_A,
        channel: 'channel2',
        state: 'reserve',
        pod: null,
        inflight: 0,
        max_concurrency: 3,
        allowed_models: ['gemini-*'],
        cooldown_until: null,
        quota_exhausted: false,
        last_error_class: null,
      });
      // 白名单恰为计划文档钉死的十个字段；凭据引用列（credential_ref）不在此视图。
      expect(Object.keys(alpha).sort()).toEqual(
        [
          'identity_id',
          'channel',
          'state',
          'pod',
          'inflight',
          'max_concurrency',
          'allowed_models',
          'cooldown_until',
          'quota_exhausted',
          'last_error_class',
        ].sort()
      );
      expect(JSON.stringify(body)).not.toMatch(/credential|token|secret/i);
    });

    it('state 过滤用 Redis 值：无 Redis 状态的身份不匹配 state 过滤', async () => {
      await seedThreeIdentities(true);
      // 删掉 C 的 Redis 七态键：PG 登记仍在，运行态缺失（state=null）。
      await redis.del(SCHEDULING_KEY_PREFIX + buildIdentityStateKey(IDENTITY_C));

      const all = await injectJSON('GET', '/admin/v1/scheduling/state', ADMIN_AUTH);
      expect(all.json().total).toBe(3);
      const gamma = all.json().identities.find((row: { identity_id: string }) => row.identity_id === IDENTITY_C);
      expect(gamma).toMatchObject({ state: null, pod: null, inflight: 0 });

      const reserve = await injectJSON('GET', '/admin/v1/scheduling/state?state=reserve', ADMIN_AUTH);
      expect(reserve.json().total).toBe(1);
      expect(reserve.json().identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([IDENTITY_A]);

      const frozen = await injectJSON('GET', '/admin/v1/scheduling/state?state=frozen', ADMIN_AUTH);
      expect(frozen.json().total).toBe(1);
      expect(frozen.json().identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([IDENTITY_B]);
      expect(frozen.json().identities[0]).toMatchObject({ state: 'frozen', pod: null });

      // 合法枚举但无匹配：空页且 total=0。
      const busy = await injectJSON('GET', '/admin/v1/scheduling/state?state=busy', ADMIN_AUTH);
      expect(busy.json()).toEqual({ identities: [], total: 0 });
    });

    it('channel 与 identity_id 过滤用 PG 登记；组合过滤取交集', async () => {
      await seedThreeIdentities();

      const channel1 = await injectJSON('GET', '/admin/v1/scheduling/state?channel=channel1', ADMIN_AUTH);
      expect(channel1.json().total).toBe(1);
      expect(channel1.json().identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([IDENTITY_B]);

      const channel2 = await injectJSON('GET', '/admin/v1/scheduling/state?channel=channel2', ADMIN_AUTH);
      expect(channel2.json().total).toBe(2);
      expect(channel2.json().identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([
        IDENTITY_A,
        IDENTITY_C,
      ]);

      const byId = await injectJSON('GET', `/admin/v1/scheduling/state?identity_id=${IDENTITY_B}`, ADMIN_AUTH);
      expect(byId.json().total).toBe(1);
      expect(byId.json().identities[0].identity_id).toBe(IDENTITY_B);

      // 未知 channel 只是过滤不匹配（filter 语义），不是非法参数。
      const unknownChannel = await injectJSON('GET', '/admin/v1/scheduling/state?channel=channel9', ADMIN_AUTH);
      expect(unknownChannel.statusCode).toBe(200);
      expect(unknownChannel.json()).toEqual({ identities: [], total: 0 });

      // 组合：channel=channel2 & state=reserve → A 与 C。
      const combined = await injectJSON('GET', '/admin/v1/scheduling/state?channel=channel2&state=reserve', ADMIN_AUTH);
      expect(combined.json().total).toBe(2);
      expect(combined.json().identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([
        IDENTITY_A,
        IDENTITY_C,
      ]);
    });

    it('last_error_class 取最近一条 upstream/dispatch 类事件；成功回合清空展示', async () => {
      await seedThreeIdentities();
      await seedSchedulingEvents(new SchedulingEventRepository(pool));

      const response = await injectJSON('GET', '/admin/v1/scheduling/state', ADMIN_AUTH);
      expect(response.statusCode).toBe(200);
      const rows = new Map((response.json().identities as Array<{ identity_id: string; last_error_class: string | null }>).map(
        (row) => [row.identity_id, row.last_error_class]
      ));
      // A 最近一条是 quota_exhausted → 分类值 quota_429。
      expect(rows.get(IDENTITY_A)).toBe('quota_429');
      // B 最近一条是失败的 dispatch_finished → details.errorClass。
      expect(rows.get(IDENTITY_B)).toBe('server_5xx');
      // C 最近一条是成功的 dispatch_finished（无 errorClass）→ null，成功清空展示。
      expect(rows.get(IDENTITY_C)).toBeNull();
    });

    it('服务端分页：limit/offset 承担翻页，total 恒过滤后总数，越界空页不缩水', async () => {
      await seedThreeIdentities();

      const page1 = await injectJSON('GET', '/admin/v1/scheduling/state?limit=2', ADMIN_AUTH);
      expect(page1.json().total).toBe(3);
      expect(page1.json().identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([
        IDENTITY_A,
        IDENTITY_B,
      ]);

      const page2 = await injectJSON('GET', '/admin/v1/scheduling/state?limit=2&offset=2', ADMIN_AUTH);
      expect(page2.json().total).toBe(3);
      expect(page2.json().identities.map((row: { identity_id: string }) => row.identity_id)).toEqual([IDENTITY_C]);

      // offset 越过 total：空页，但 total 不缩水。
      const beyond = await injectJSON('GET', '/admin/v1/scheduling/state?offset=3', ADMIN_AUTH);
      expect(beyond.statusCode).toBe(200);
      expect(beyond.json()).toEqual({ identities: [], total: 3 });
    });

    it('查询参数形状错误 400 invalid_scheduling_query（含 state 超出七态枚举）', async () => {
      for (const query of [
        'limit=0',
        'limit=201',
        'limit=abc',
        'offset=-1',
        'unknown_param=1',
        'state=banana',
        'identity_id=',
      ]) {
        const response = await injectJSON('GET', `/admin/v1/scheduling/state?${query}`, ADMIN_AUTH);
        expect(response.statusCode, query).toBe(400);
        expect(response.json().error.code, query).toBe('invalid_scheduling_query');
      }

      const eventsBad = await injectJSON('GET', '/admin/v1/scheduling/events?limit=999', ADMIN_AUTH);
      expect(eventsBad.statusCode).toBe(400);
      expect(eventsBad.json().error.code).toBe('invalid_scheduling_query');
    });
  });

  describe('调度事件查询', () => {
    /** seedThreeIdentities 的 3 条 identity_updated + seedSchedulingEvents 的 7 条 = 10 条。 */
    const SEEDED_EVENT_TOTAL = 10;

    async function seedIdentitiesAndEvents(): Promise<void> {
      await seedThreeIdentities();
      await seedSchedulingEvents(new SchedulingEventRepository(pool));
    }

    it('identity_id/kind 精确过滤；三类派单 kind 可查且 reason 数据面在场', async () => {
      await seedIdentitiesAndEvents();

      const byIdentity = await injectJSON('GET', `/admin/v1/scheduling/events?identity_id=${IDENTITY_A}`, ADMIN_AUTH);
      expect(byIdentity.statusCode).toBe(200);
      expect(byIdentity.json().total).toBe(3); // identity_updated + dispatch_finished + quota_exhausted
      for (const event of byIdentity.json().events) {
        expect(event.identity_id).toBe(IDENTITY_A);
      }

      const combined = await injectJSON(
        'GET',
        `/admin/v1/scheduling/events?identity_id=${IDENTITY_A}&kind=quota_exhausted`,
        ADMIN_AUTH
      );
      expect(combined.json().total).toBe(1);
      expect(combined.json().events[0]).toMatchObject({
        identity_id: IDENTITY_A,
        kind: 'quota_exhausted',
        correlation_id: 'corr-a-2',
      });

      // dispatch_finished（含 details.reason 类数据面：outcome/errorClass 原样透出）。
      const finished = await injectJSON('GET', '/admin/v1/scheduling/events?kind=dispatch_finished', ADMIN_AUTH);
      expect(finished.json().total).toBe(3);
      const failedB = finished.json().events.find((event: { identity_id: string | null }) => event.identity_id === IDENTITY_B);
      expect(failedB.details).toMatchObject({ outcome: 'failed', errorClass: 'server_5xx', httpStatus: 503 });

      // dispatch_unavailable：reason 列 + details（坐席池子视图的派单理由数据面）。
      const unavailable = await injectJSON('GET', '/admin/v1/scheduling/events?kind=dispatch_unavailable', ADMIN_AUTH);
      expect(unavailable.json().total).toBe(1);
      expect(unavailable.json().events[0]).toMatchObject({
        identity_id: null,
        reason: 'no_available_identity',
        details: { stage: 'selection', retryAfterSeconds: 30 },
      });

      // sticky_rebind：reason 列记重绑定原因。
      const rebind = await injectJSON('GET', '/admin/v1/scheduling/events?kind=sticky_rebind', ADMIN_AUTH);
      expect(rebind.json().total).toBe(1);
      expect(rebind.json().events[0]).toMatchObject({
        identity_id: IDENTITY_B,
        reason: 'identity_frozen',
        before_state: IDENTITY_B,
        after_state: IDENTITY_A,
      });
    });

    it('事件 DTO 白名单闭合，页内按 event_id 升序', async () => {
      await seedIdentitiesAndEvents();

      const response = await injectJSON('GET', '/admin/v1/scheduling/events', ADMIN_AUTH);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.total).toBe(SEEDED_EVENT_TOTAL);
      expect(body.events).toHaveLength(SEEDED_EVENT_TOTAL);

      const ids = (body.events as Array<{ event_id: number }>).map((event) => event.event_id);
      expect([...ids].sort((a, b) => a - b)).toEqual(ids);

      for (const event of body.events) {
        expect(Object.keys(event).sort()).toEqual(
          [
            'event_id',
            'ts',
            'identity_id',
            'caller_id',
            'kind',
            'reason',
            'correlation_id',
            'actor',
            'source_ip',
            'before_state',
            'after_state',
            'details',
          ].sort()
        );
        expect(typeof event.ts).toBe('string');
      }
    });

    it('分页：limit 生效、total 恒全量计数，offset 越界空页不缩水', async () => {
      await seedIdentitiesAndEvents();

      const page1 = await injectJSON('GET', '/admin/v1/scheduling/events?limit=3', ADMIN_AUTH);
      expect(page1.json().total).toBe(SEEDED_EVENT_TOTAL);
      expect(page1.json().events).toHaveLength(3);

      const filteredPage = await injectJSON(
        'GET', '/admin/v1/scheduling/events?kind=dispatch_finished&limit=2', ADMIN_AUTH
      );
      expect(filteredPage.json().total).toBe(3);
      expect(filteredPage.json().events).toHaveLength(2);

      const filteredTail = await injectJSON(
        'GET', '/admin/v1/scheduling/events?kind=dispatch_finished&limit=2&offset=2', ADMIN_AUTH
      );
      expect(filteredTail.json().total).toBe(3);
      expect(filteredTail.json().events).toHaveLength(1);

      // offset 越过 total：恰为 console 空态契约形状，total 不缩水。
      const beyond = await injectJSON('GET', `/admin/v1/scheduling/events?offset=${SEEDED_EVENT_TOTAL}`, ADMIN_AUTH);
      expect(beyond.statusCode).toBe(200);
      expect(beyond.json()).toEqual({ events: [], total: SEEDED_EVENT_TOTAL });
    });

    it('空态形状：恰为 { events: [], total: 0 }', async () => {
      const emptyTable = await injectJSON('GET', '/admin/v1/scheduling/events', ADMIN_AUTH);
      expect(emptyTable.statusCode).toBe(200);
      expect(emptyTable.json()).toEqual({ events: [], total: 0 });

      await seedIdentitiesAndEvents();
      const noMatch = await injectJSON('GET', '/admin/v1/scheduling/events?identity_id=nobody-here', ADMIN_AUTH);
      expect(noMatch.json()).toEqual({ events: [], total: 0 });

      const unknownKind = await injectJSON('GET', '/admin/v1/scheduling/events?kind=nonexistent_kind', ADMIN_AUTH);
      expect(unknownKind.json()).toEqual({ events: [], total: 0 });
    });
  });
});
