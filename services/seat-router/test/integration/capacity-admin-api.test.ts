import { buildIdentityStateKey } from '@jupiter/contracts';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import type { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { registerCapacityAdminRoutes } from '../../src/capacity/capacity-routes.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { IdentityRepository } from '../../src/scheduling/identity-repository.js';
import { IdentityStateStore, SCHEDULING_KEY_PREFIX } from '../../src/scheduling/identity-state-store.js';
import { createAdminClient, dropSeatControlSchema, integrationDatabaseUrl, integrationRedisUrl } from './support.js';

/**
 * 容量管理 API 集成测试（add-capacity-control tasks.md 2.1 / 3.1，Task 6）。
 *
 * 执行状态 DEFERRED（2026-12-24 本地资源裁定）：本文件需要真实 PostgreSQL + Redis，
 * 本地容器验证移至真机环境统一执行，本地权威验证只有 npm test（unit）与
 * npm run typecheck。运行前置与其余集成测试一致：`docker compose up -d` 后以
 * DATABASE_URL / REDIS_URL 提供连接串。
 *
 * 覆盖面（brief Step 1 逐条）：
 * - admin PATCH config 成功往返（version 自增、GET 回读）+ 审计行（capacity.config_update，
 *   before/after 白名单快照）+ 事件行（capacity_config_updated）。
 * - ops 写全部 403 admin_forbidden 且零副作用（配置 version 不变、无审计行、无事件行、
 *   无排空行）（Review Focus #1）。
 * - mode='auto' 400 invalid_capacity_params（reason 含 E4/E7）。
 * - activeTarget 越硬上限 400（reason 含 max_active_identities）；限值收紧到当前目标
 *   之下同样被拒。
 * - reason 缺失 422 invalid_request_body（config/drain/pod-scale 三写面）。
 * - drain identity 404（身份不存在）/ 202（受理，busy+租约+粘滞 → 保持 draining）。
 * - pod-scale-events 回执（pod_scale_requested 事件行 + 审计行，不执行扩容）。
 * - 硬上限执行点（complete-capacity-runtime #34）：PATCH maxTotalSlots 收紧守卫、
 *   pod-scale slots 投影校验、GET /capacity 的 turnover 评估块、排空 202 的
 *   limit_warnings 非阻断警告。
 * - 排空全流程（tasks.md 3.2）：建身份+粘滞绑定+并发租约 → 请求排空保持 draining →
 *   释放租约与绑定后 GET 惰性求值 → completed 且 enabled=false、Redis frozen；
 *   pod 排空超时路径 → timeout + 未完成清单（不强杀：身份 enabled 与 Redis 状态不动）。
 */

const ADMIN_TOKEN = 'admin-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-test-token-0123456789abcdef';
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` };
const OPS_AUTH = { authorization: `Bearer ${OPS_TOKEN}` };

/** 管理端 PATCH 配置的审计必填 reason（1..512）。 */
const REASON = 'capacity-control integration test';

/** 创建身份的最小载荷（与 admin-scheduling-api.test.ts 同风格）。 */
const IDENTITY_BASE = {
  identityId: 'ge-cap-01',
  channel: 'channel2' as const,
  projectRef: 'sample-ge-project',
  credentialRef: 'k8s:secret/jupiter/ge-credentials/ge-cap-01',
  allowedModels: ['gemini-*'],
  maxConcurrency: 3,
};

/** config DTO 的封闭键集合（snake_case 白名单，与 capacityConfigDto 一致）。 */
const CONFIG_DTO_KEYS = [
  'mode',
  'active_target',
  'max_total_slots',
  'max_active_identities',
  'max_new_logins_per_hour',
  'max_identity_turnover_percent',
  'scale_up_step_max',
  'scale_down_step_max',
  'scale_up_cooldown_ms',
  'scale_down_cooldown_ms',
  'evaluation_interval_ms',
  'daily_pool',
  'version',
  'updated_by',
  'updated_at',
];

/** 读取身份的 Redis 七态条目（原始键直读，不经过 store 实例）。 */
async function readStateEntry(
  redis: Redis,
  identityId: string
): Promise<{ state: string; pod: string | null; generation: number } | null> {
  const raw = await redis.get(SCHEDULING_KEY_PREFIX + buildIdentityStateKey(identityId));
  return raw === null ? null : (JSON.parse(raw) as { state: string; pod: string | null; generation: number });
}

/**
 * 容量侧用例的清表：两张容量表 + 身份表（排空全流程要建身份）+ 事件流。
 * 本任务不得改动 support.ts，清表语句就地放在本文件（口径与 task-1 的
 * capacity-repositories.test.ts 一致）；admin_audit 用 TRUNCATE（行触发器拦 DELETE）。
 */
async function truncateCapacityTables(client: Client): Promise<void> {
  await client.query(
    'TRUNCATE seat_control.capacity_config, seat_control.capacity_drains, ' +
      'seat_control.pool_identities, seat_control.scheduling_events RESTART IDENTITY CASCADE'
  );
  await client.query('TRUNCATE seat_control.admin_audit');
}

describe('容量管理 API', () => {
  let admin: Client;
  let pool: Pool;
  let redis: Redis;
  let storeRedis: Redis;
  let app: FastifyInstance;
  let identities: IdentityRepository;
  let seedStore: IdentityStateStore;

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
    // 断言/清理/播种用另一条连接（redis）上的独立 store 实例，绝不共享连接。
    storeRedis = new Redis(integrationRedisUrl());
    identities = new IdentityRepository(pool);
    seedStore = new IdentityStateStore({ redis });
    app = buildApp();
    registerCapacityAdminRoutes(app, {
      adminTokens: [ADMIN_TOKEN],
      opsTokens: [OPS_TOKEN],
      pool,
      redis: storeRedis,
      // 本地 inject 的对端地址是 127.0.0.1，列为可信代理以驱动审计来源 IP 解析。
      trustedProxyCidrs: ['127.0.0.1/32'],
      slotCapacityPods: { 'pod-a': 4 },
    });
    await app.ready();
  });

  beforeEach(async () => {
    await truncateCapacityTables(admin);
    // SCAN 删全部调度键，让用例之间从空键空间开始（与 scheduling 集成测试同法）。
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${SCHEDULING_KEY_PREFIX}*`, 'COUNT', 100);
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

  describe('读：快照与建议', () => {
    it('GET /capacity：静态槽位 pod-a:4、桩源 queue/login 占位读数、config 未初始化为 null、dataQuality 注记在场', async () => {
      const response = await injectJSON('GET', '/admin/v1/capacity', ADMIN_AUTH);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.config).toBeNull();
      expect(body.snapshot.slot_capacity).toEqual({ total: 4, per_pod: { 'pod-a': 4 } });
      expect(body.snapshot.active_target).toBeNull();
      expect(body.snapshot.queue_depth).toBe(0);
      expect(body.snapshot.dispatch_wait_p95_ms).toBeNull();
      expect(body.snapshot.logins_last_hour).toBe(0);
      expect(body.snapshot.login_failure_rate).toBeNull();
      expect(body.snapshot.data_quality).toEqual({
        queue: 'dispatch_rejects_no_queue_subsystem',
        logins: 'login_pipeline_not_wired_stub',
        cache: 'baseline_not_established_e7_pending',
      });
      expect(body.data_quality).toEqual(body.snapshot.data_quality);
    });

    it('GET /capacity/recommendations：配置未初始化按 off 展示，items=[]', async () => {
      const response = await injectJSON('GET', '/admin/v1/capacity/recommendations', ADMIN_AUTH);
      expect(response.statusCode).toBe(200);
      expect(response.json().mode).toBe('off');
      expect(response.json().items).toEqual([]);
    });
  });

  describe('写：容量配置 PATCH', () => {
    it('admin PATCH 往返：version 自增、GET 回读、审计行与事件行双落（before/after 白名单快照）', async () => {
      const first = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: 'launch limits for ge pool',
        maxActiveIdentities: 10,
        maxTotalSlots: 8,
        maxNewLoginsPerHour: 20,
        maxIdentityTurnoverPercent: 10,
      });
      expect(first.statusCode).toBe(200);
      const firstConfig = first.json().config;
      expect(Object.keys(firstConfig).sort()).toEqual(CONFIG_DTO_KEYS.sort());
      expect(firstConfig.version).toBe(1);
      expect(firstConfig.mode).toBe('off');
      expect(firstConfig.max_active_identities).toBe(10);
      expect(firstConfig.daily_pool).toBeNull();

      const second = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: 'activate manual mode and target',
        mode: 'manual',
        activeTarget: 4,
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().config.version).toBe(2);
      expect(second.json().config.active_target).toBe(4);
      expect(second.json().config.mode).toBe('manual');

      const read = await injectJSON('GET', '/admin/v1/capacity', ADMIN_AUTH);
      expect(read.json().config.active_target).toBe(4);
      expect(read.json().config.version).toBe(2);

      // 审计行：capacity.config_update，首行 before=null，次行 before ≠ after。
      const auditRows = await pool.query(
        `SELECT actor, actor_role, action, before_data, after_data FROM seat_control.admin_audit
         WHERE action = 'capacity.config_update' ORDER BY audit_id`
      );
      expect(auditRows.rows).toHaveLength(2);
      expect(auditRows.rows[0].actor_role).toBe('admin');
      expect(auditRows.rows[0].before_data).toBeNull();
      expect(auditRows.rows[0].after_data.maxActiveIdentities).toBe(10);
      expect(auditRows.rows[1].before_data.activeTarget).toBe(0);
      expect(auditRows.rows[1].after_data.activeTarget).toBe(4);
      expect(auditRows.rows[1].before_data).not.toEqual(auditRows.rows[1].after_data);

      // 事件行：capacity_config_updated，reason 原样、details.before/after 携带白名单快照。
      const eventRows = await pool.query(
        `SELECT identity_id, kind, reason, before_state, after_state, details
         FROM seat_control.scheduling_events WHERE kind = 'capacity_config_updated' ORDER BY event_id`
      );
      expect(eventRows.rows).toHaveLength(2);
      expect(eventRows.rows[0].reason).toBe('launch limits for ge pool');
      expect(eventRows.rows[0].details.before).toBeNull();
      expect(eventRows.rows[0].details.after.version).toBe(1);
      expect(eventRows.rows[1].details.after.version).toBe(2);
      expect(eventRows.rows[1].after_state).toBe('manual');
    });

    it('403：ops 写全部拒绝且零副作用（config/drain/pod-scale-events）', async () => {
      // 先由 admin 建一版配置作为「零副作用」的对照基线。
      const seed = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        maxActiveIdentities: 5,
      });
      expect(seed.statusCode).toBe(200);

      for (const [method, url, payload] of [
        ['PATCH', '/admin/v1/capacity/config', { reason: REASON, activeTarget: 3 }],
        ['POST', '/admin/v1/capacity/drain', { scope: 'identity', identityId: 'ge-cap-01', reason: REASON }],
        ['POST', '/admin/v1/capacity/pod-scale-events', { reason: REASON }],
      ] as const) {
        const response = await injectJSON(method, url, OPS_AUTH, payload);
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.json().error.code, `${method} ${url}`).toBe('admin_forbidden');
      }

      // 零副作用：配置 version 不变、审计无容量行、事件无容量行、排空表为空。
      const read = await injectJSON('GET', '/admin/v1/capacity', OPS_AUTH);
      expect(read.statusCode).toBe(200);
      expect(read.json().config.version).toBe(1);
      expect(read.json().config.active_target).toBe(0);
      const auditRows = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.admin_audit
         WHERE action LIKE 'capacity.%'`
      );
      expect(auditRows.rows[0].n).toBe(1); // 只有 admin 的 seed 写入。
      const eventRows = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind LIKE 'capacity_%' OR kind LIKE 'drain_%'`
      );
      expect(eventRows.rows[0].n).toBe(1);
      const drainRows = await pool.query('SELECT count(*)::int AS n FROM seat_control.capacity_drains');
      expect(drainRows.rows[0].n).toBe(0);
    });

    it('400：mode=auto 被拒（reason 含 E4/E7），未产生新版本', async () => {
      const response = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        mode: 'auto',
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_capacity_params');
      expect(response.json().error.message).toContain('E4');
      expect(response.json().error.message).toContain('E7');

      const read = await injectJSON('GET', '/admin/v1/capacity', ADMIN_AUTH);
      expect(read.json().config).toBeNull();
    });

    it('400：activeTarget 越硬上限（reason 含 max_active_identities）；限值收紧到当前目标之下同样被拒', async () => {
      const limits = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        maxActiveIdentities: 10,
      });
      expect(limits.statusCode).toBe(200);

      const overLimit = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        activeTarget: 999,
      });
      expect(overLimit.statusCode).toBe(400);
      expect(overLimit.json().error.code).toBe('invalid_capacity_params');
      expect(overLimit.json().error.message).toContain('max_active_identities');

      const atTarget = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        activeTarget: 4,
      });
      expect(atTarget.statusCode).toBe(200);

      const tightenBelow = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        maxActiveIdentities: 2,
      });
      expect(tightenBelow.statusCode).toBe(400);
      expect(tightenBelow.json().error.message).toContain('max_active_identities');

      // 下调 active_target 恒放行（Task 3 边界语义）。
      const scaleDown = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        activeTarget: 2,
      });
      expect(scaleDown.statusCode).toBe(200);
      expect(scaleDown.json().config.active_target).toBe(2);
    });

    it('422：三个写面的 reason 缺失与未知字段（形状归路由层）', async () => {
      const configMissing = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        maxActiveIdentities: 5,
      });
      expect(configMissing.statusCode).toBe(422);
      expect(configMissing.json().error.code).toBe('invalid_request_body');

      const emptyReason = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: '',
        maxActiveIdentities: 5,
      });
      expect(emptyReason.statusCode).toBe(422);

      const unknownField = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        credentialValue: 'should-never-be-accepted',
      });
      expect(unknownField.statusCode).toBe(422);

      const drainMissing = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId: 'ge-cap-01',
      });
      expect(drainMissing.statusCode).toBe(422);

      const podScaleMissing = await injectJSON('POST', '/admin/v1/capacity/pod-scale-events', ADMIN_AUTH, {});
      expect(podScaleMissing.statusCode).toBe(422);
    });
  });

  describe('写：排空与 Pod 扩容事件', () => {
    it('drain identity：身份不存在 404；busy+租约+粘滞的身份受理 202 并保持 draining', async () => {
      const missing = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId: 'nobody',
        reason: REASON,
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe('identity_not_found');

      await identities.create(IDENTITY_BASE);
      await seedStore.setState('ge-cap-01', { state: 'busy', pod: 'pod-a', generation: 1, updatedAtMs: Date.now() });
      const leaseId = await seedStore.acquireInflightLease('ge-cap-01', 60_000);
      await seedStore.setStickyBinding('caller-1', 'b'.repeat(32), {
        identityId: 'ge-cap-01',
        upstreamSessionId: null,
        generation: 1,
        boundAtMs: Date.now(),
      });

      const accepted = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId: 'ge-cap-01',
        reason: REASON,
      });
      expect(accepted.statusCode).toBe(202);
      const drain = accepted.json().drain;
      expect(drain.scope).toBe('identity');
      expect(drain.target_id).toBe('ge-cap-01');
      expect(drain.status).toBe('draining');
      expect(drain.finished_at).toBeNull();

      // 任务行 + 审计行 + drain_requested 事件行在场；身份与 Redis 状态未被改动。
      const drainRows = await pool.query(
        'SELECT scope, target_id, status FROM seat_control.capacity_drains WHERE drain_id = $1',
        [drain.drain_id]
      );
      expect(drainRows.rows).toHaveLength(1);
      const auditRows = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.admin_audit WHERE action = 'capacity.drain'`
      );
      expect(auditRows.rows[0].n).toBe(1);
      const eventRows = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'drain_requested'`
      );
      expect(eventRows.rows[0].n).toBe(1);
      expect((await readStateEntry(redis, 'ge-cap-01'))?.state).toBe('busy');

      // 释放租约，draining 状态保持（粘滞绑定仍在，不满足退出条件）。
      await seedStore.releaseInflightLease('ge-cap-01', leaseId);
      const listed = await injectJSON('GET', '/admin/v1/capacity/drain', ADMIN_AUTH);
      expect(listed.json().drains).toHaveLength(1);
      expect(listed.json().drains[0].status).toBe('draining');
    });

    it('pod-scale-events：201 回执（pod_scale_requested 事件行 + 审计行），GET /capacity/events 可按 kind 过滤', async () => {
      const response = await injectJSON('POST', '/admin/v1/capacity/pod-scale-events', ADMIN_AUTH, {
        reason: 'queue pressure keeps exceeding slot capacity',
      });
      expect(response.statusCode).toBe(201);
      const receipt = response.json().event;
      expect(receipt.kind).toBe('pod_scale_requested');
      expect(receipt.reason).toBe('queue pressure keeps exceeding slot capacity');
      expect(receipt.correlation_id).toBe(response.headers['x-request-id']);
      expect(Number.isInteger(receipt.event_id)).toBe(true);

      const auditRows = await pool.query(
        `SELECT after_data FROM seat_control.admin_audit WHERE action = 'capacity.pod_scale_request'`
      );
      expect(auditRows.rows).toHaveLength(1);
      expect(auditRows.rows[0].after_data.eventId).toBe(receipt.event_id);

      const filtered = await injectJSON('GET', '/admin/v1/capacity/events?kind=pod_scale_requested', ADMIN_AUTH);
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json().total).toBe(1);
      expect(filtered.json().events[0].kind).toBe('pod_scale_requested');

      // 不执行任何扩容：本服务只留痕，slot_capacity 仍来自静态配置。
      const snapshot = await injectJSON('GET', '/admin/v1/capacity', ADMIN_AUTH);
      expect(snapshot.json().snapshot.slot_capacity.per_pod).toEqual({ 'pod-a': 4 });
    });
  });

  describe('排空全流程（tasks.md 3.2）', () => {
    it('身份排空：租约+粘滞释放后 GET 惰性求值收尾 → completed 且 enabled=false、Redis frozen', async () => {
      await identities.create(IDENTITY_BASE);
      await seedStore.setState('ge-cap-01', { state: 'busy', pod: 'pod-a', generation: 1, updatedAtMs: Date.now() });
      const leaseId = await seedStore.acquireInflightLease('ge-cap-01', 60_000);
      await seedStore.setStickyBinding('caller-1', 'a'.repeat(32), {
        identityId: 'ge-cap-01',
        upstreamSessionId: null,
        generation: 1,
        boundAtMs: Date.now(),
      });

      const requested = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId: 'ge-cap-01',
        reason: REASON,
      });
      expect(requested.statusCode).toBe(202);
      const drainId = requested.json().drain.drain_id;

      // 在途租约 + 未过期粘滞：保持 draining，身份仍 enabled。
      let listed = await injectJSON('GET', '/admin/v1/capacity/drain', ADMIN_AUTH);
      expect(listed.json().drains[0].status).toBe('draining');
      let identityRow = await pool.query('SELECT enabled FROM seat_control.pool_identities WHERE identity_id = $1', [
        'ge-cap-01',
      ]);
      expect(identityRow.rows[0].enabled).toBe(true);

      // 释放租约与绑定后，GET 惰性求值收尾：completed、enabled=false、Redis frozen（pod 清空）。
      await seedStore.releaseInflightLease('ge-cap-01', leaseId);
      await seedStore.clearStickyBinding('caller-1', 'a'.repeat(32));

      listed = await injectJSON('GET', '/admin/v1/capacity/drain', ADMIN_AUTH);
      expect(listed.json().drains[0].status).toBe('completed');
      expect(listed.json().drains[0].finished_at).not.toBeNull();

      identityRow = await pool.query('SELECT enabled FROM seat_control.pool_identities WHERE identity_id = $1', [
        'ge-cap-01',
      ]);
      expect(identityRow.rows[0].enabled).toBe(false);
      expect(await readStateEntry(redis, 'ge-cap-01')).toMatchObject({ state: 'frozen', pod: null, generation: 2 });

      // 收尾留痕：drain_finished 事件行 + system 角色审计行（惰性求值无 HTTP 操作者）。
      const events = await pool.query(
        `SELECT kind FROM seat_control.scheduling_events WHERE kind = 'drain_finished'`
      );
      expect(events.rows).toHaveLength(1);
      const audits = await pool.query(
        `SELECT actor, actor_role FROM seat_control.admin_audit WHERE action = 'capacity.drain' ORDER BY audit_id`
      );
      expect(audits.rows).toHaveLength(2);
      expect(audits.rows[1].actor_role).toBe('system');
      expect(audits.rows[1].actor).toBe(requested.json().drain.requested_by);

      // 终态不再二次求值：重复 GET 幂等返回 completed。
      const again = await injectJSON('GET', '/admin/v1/capacity/drain', ADMIN_AUTH);
      expect(again.json().drains[0].status).toBe('completed');
      expect(again.json().drains[0].drain_id).toBe(drainId);
    });

    it('pod 排空超时：deadline 之后仍有 pending → timeout + 未完成清单，不写身份与 Redis', async () => {
      await identities.create({ ...IDENTITY_BASE, identityId: 'ge-cap-02' });
      await seedStore.setState('ge-cap-02', { state: 'busy', pod: 'pod-b', generation: 1, updatedAtMs: Date.now() });
      await seedStore.acquireInflightLease('ge-cap-02', 60_000);

      const requested = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'pod',
        podId: 'pod-b',
        reason: REASON,
        timeoutMs: 60,
      });
      expect(requested.statusCode).toBe(202);
      expect(requested.json().drain.status).toBe('draining');
      expect(requested.json().drain.deadline_at).not.toBeNull();

      // deadline 内：保持 draining 原样返回（等待在途回合）。
      const waiting = await injectJSON('GET', '/admin/v1/capacity/drain', ADMIN_AUTH);
      expect(waiting.json().drains[0].status).toBe('draining');
      expect(waiting.json().drains[0].pending).toEqual([{ identity_id: 'ge-cap-02', inflight: 1, sticky_count: 0 }]);

      // 超过 deadline：timeout + 未完成清单；绝不强杀——身份 enabled 与 Redis busy 原样。
      await new Promise((resolve) => setTimeout(resolve, 150));
      const timedOut = await injectJSON('GET', '/admin/v1/capacity/drain', ADMIN_AUTH);
      expect(timedOut.json().drains[0].status).toBe('timeout');
      expect(timedOut.json().drains[0].pending).toEqual([
        { identity_id: 'ge-cap-02', inflight: 1, sticky_count: 0 },
      ]);

      const identityRow = await pool.query('SELECT enabled FROM seat_control.pool_identities WHERE identity_id = $1', [
        'ge-cap-02',
      ]);
      expect(identityRow.rows[0].enabled).toBe(true);
      expect((await readStateEntry(redis, 'ge-cap-02'))?.state).toBe('busy');

      const events = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'drain_timeout'`
      );
      expect(events.rows[0].n).toBe(1);
    });
  });

  // complete-capacity-runtime tasks 1.4（design D2）：行锁并发 PATCH 的真 PG 用例。
  // 本文件整体 DEFERRED 九江真机执行，本组用例随宿主文件统一运行。
  describe('并发 PATCH 行锁（complete-capacity-runtime #30）', () => {
    it('两个并行 PATCH：后到者按先提交者现状重新校验，越 merged 上限者 400，version 不丢失更新', async () => {
      // 播种现状：active_target=0、max_active_identities=5。
      const seed = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: REASON,
        maxActiveIdentities: 5,
      });
      expect(seed.statusCode).toBe(200);

      // A：{ maxActiveIdentities: 2, activeTarget: 2 } —— 对现状合法；提交后现状变为 (2,2)。
      // B：{ activeTarget: 3 } —— 对旧现状合法（3 ≤ 5），对 A 提交后的现状越限（3 > 2）。
      const [resA, resB] = await Promise.all([
        injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
          reason: 'tighten limit first',
          maxActiveIdentities: 2,
          activeTarget: 2,
        }),
        injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
          reason: 'raise target concurrently',
          activeTarget: 3,
        }),
      ]);

      // 行锁串行化的顺序无关结论：B（上调者）不可能在 A 之后提交——A 提交后 B 必然
      // 越新现状被拒；B 先提交时 A 以「下调放行」覆盖。因此 B 要么被拒、要么先于 A。
      const successes = [resA, resB].filter((response) => response.statusCode === 200);
      const rejections = [resA, resB].filter((response) => response.statusCode === 400);
      expect(successes.length).toBeGreaterThanOrEqual(1);
      expect(rejections.length).toBeLessThanOrEqual(1);
      for (const rejected of rejections) {
        expect(rejected.json().error.code).toBe('invalid_capacity_params');
        expect(rejected.json().error.message).toContain('max_active_identities');
      }

      // 终态：收紧后的 (active_target=2, max_active_identities=2) 恒成立——上调者不可能
      // 成为最后写入者，丢失更新不发生。
      const row = await pool.query(
        'SELECT active_target, max_active_identities, version FROM seat_control.capacity_config WHERE config_key = $1',
        ['global']
      );
      expect(row.rows[0].active_target).toBe(2);
      expect(row.rows[0].max_active_identities).toBe(2);
      expect(Number(row.rows[0].version)).toBe(1 + successes.length);

      // 审计与事件只记录成功提交（播种 1 行 + 每个成功 PATCH 各 1 行）。
      const audits = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.admin_audit WHERE action = 'capacity.config_update'`
      );
      expect(audits.rows[0].n).toBe(1 + successes.length);
      const events = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'capacity_config_updated'`
      );
      expect(events.rows[0].n).toBe(1 + successes.length);
    });

    it('空表首次并发 PATCH：ON CONFLICT 串行无丢失更新；如遇误拒窗口重试即成功', async () => {
      // beforeEach 已清表：capacity_config 无行，FOR UPDATE 锁不到行，并发首写由
      // put 的 ON CONFLICT 唯一冲突串行（design D2 接受的误拒窗口在此覆盖）。
      const payloads = { reason: 'first write race', activeTarget: 2 };
      const [resA, resB] = await Promise.all([
        injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, payloads),
        injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, payloads),
      ]);

      // 两者都成功（串行 upsert）或其一撞上误拒窗口；终态必须是且仅是目标值。
      expect([200, 400]).toContain(resA.statusCode);
      expect([200, 400]).toContain(resB.statusCode);
      if (resA.statusCode === 400 || resB.statusCode === 400) {
        const failed = resA.statusCode === 400 ? resA : resB;
        expect(failed.json().error.code).toBe('invalid_capacity_params');
        // 重试即成功：误拒窗口的裁定出路。
        const retry = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, payloads);
        expect(retry.statusCode).toBe(200);
      }

      const row = await pool.query(
        'SELECT active_target, version FROM seat_control.capacity_config WHERE config_key = $1',
        ['global']
      );
      expect(row.rows).toHaveLength(1);
      expect(row.rows[0].active_target).toBe(2);
      expect(Number(row.rows[0].version)).toBeGreaterThanOrEqual(1);
    });
  });

  // complete-capacity-runtime 组2：排空活跃去重与取消（tasks 2.3-2.5 的真 PG 用例，
  // 随宿主文件 DEFERRED 九江真机执行）。
  describe('排空去重与取消（complete-capacity-runtime #31）', () => {
    /** 播种一个带未过期粘滞绑定的身份并提交排空，得到一个保持 draining 的任务。 */
    async function seedDrainingIdentityDrain(identityId: string): Promise<number> {
      await identities.create({ ...IDENTITY_BASE, identityId });
      await seedStore.setState(identityId, { state: 'warm_idle', pod: 'pod-a', generation: 1, updatedAtMs: Date.now() });
      await seedStore.setStickyBinding('caller-1', 'c'.repeat(32), {
        identityId,
        upstreamSessionId: null,
        generation: 1,
        boundAtMs: Date.now(),
      });
      const requested = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId,
        reason: 'shrink for cancel test',
      });
      expect(requested.statusCode).toBe(202);
      expect(requested.json().drain.status).toBe('draining');
      return requested.json().drain.drain_id as number;
    }

    it('重复提交同一身份排空 → 409 drain_conflict 且错误体带 active_drain_id，无第二任务行', async () => {
      const drainId = await seedDrainingIdentityDrain('ge-cap-dup');

      const duplicate = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId: 'ge-cap-dup',
        reason: 'duplicate submission',
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe('drain_conflict');
      expect(duplicate.json().error.active_drain_id).toBe(drainId);

      const rows = await pool.query('SELECT count(*)::int AS n FROM seat_control.capacity_drains');
      expect(rows.rows[0].n).toBe(1);
      const events = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'drain_requested'`
      );
      expect(events.rows[0].n).toBe(1);
    });

    it('取消 draining 任务：200 cancelled + finished_at + 审计 + drain_cancelled 事件；ops 403；重复取消幂等', async () => {
      const drainId = await seedDrainingIdentityDrain('ge-cap-cancel');

      // ops 无写权限。
      const forbidden = await injectJSON('POST', `/admin/v1/capacity/drain/${drainId}/cancel`, OPS_AUTH);
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json().error.code).toBe('admin_forbidden');

      // admin 取消：200 + cancelled；身份 enabled 与 Redis 状态不动。
      const cancelled = await injectJSON('POST', `/admin/v1/capacity/drain/${drainId}/cancel`, ADMIN_AUTH, {
        reason: 'ops changed mind',
      });
      expect(cancelled.statusCode).toBe(200);
      expect(cancelled.json().drain.status).toBe('cancelled');
      expect(cancelled.json().drain.finished_at).not.toBeNull();

      const identityRow = await pool.query('SELECT enabled FROM seat_control.pool_identities WHERE identity_id = $1', [
        'ge-cap-cancel',
      ]);
      expect(identityRow.rows[0].enabled).toBe(true);

      const events = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'drain_cancelled'`
      );
      expect(events.rows[0].n).toBe(1);

      // kind 过滤可见（GET events?kind=drain_cancelled）。
      const filtered = await injectJSON('GET', '/admin/v1/capacity/events?kind=drain_cancelled', ADMIN_AUTH);
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json().events).toHaveLength(1);
      expect(filtered.json().events[0].after_state).toBe('cancelled');

      // 重复取消幂等：200 同一条记录、零重复审计/事件。
      const again = await injectJSON('POST', `/admin/v1/capacity/drain/${drainId}/cancel`, ADMIN_AUTH);
      expect(again.statusCode).toBe(200);
      expect(again.json().drain.status).toBe('cancelled');
      const audits = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.admin_audit WHERE action = 'capacity.drain'`
      );
      expect(audits.rows[0].n).toBe(2); // request + 首次 cancel。
      const eventsAfter = await pool.query(
        `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'drain_cancelled'`
      );
      expect(eventsAfter.rows[0].n).toBe(1);
    });

    it('取消参数与状态错误：非正整数 400 / 未知 id 404 / body 形状错 422 / completed 409', async () => {
      const badParam = await injectJSON('POST', '/admin/v1/capacity/drain/0/cancel', ADMIN_AUTH);
      expect(badParam.statusCode).toBe(400);
      expect(badParam.json().error.code).toBe('invalid_capacity_params');

      const notFound = await injectJSON('POST', '/admin/v1/capacity/drain/99999/cancel', ADMIN_AUTH);
      expect(notFound.statusCode).toBe(404);
      expect(notFound.json().error.code).toBe('drain_not_found');

      const badBody = await injectJSON('POST', '/admin/v1/capacity/drain/1/cancel', ADMIN_AUTH, {
        reason: '',
      });
      expect(badBody.statusCode).toBe(422);
      expect(badBody.json().error.code).toBe('invalid_request_body');

      // completed 的身份排空（无粘滞无在途，提交即完成）不可取消。
      await identities.create({ ...IDENTITY_BASE, identityId: 'ge-cap-done' });
      const requested = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId: 'ge-cap-done',
        reason: 'instant completion',
      });
      expect(requested.statusCode).toBe(202);
      const doneId = requested.json().drain.drain_id as number;

      const conflict = await injectJSON('POST', `/admin/v1/capacity/drain/${doneId}/cancel`, ADMIN_AUTH);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe('drain_conflict');
      expect(conflict.json().error.message).toContain('completed');
    });
  });

  describe('硬上限执行点（complete-capacity-runtime #34，design D6）', () => {
    it('GET /capacity 追加 turnover 块：config 未初始化时 active_target/threshold 为 null，计数真实且 enforced=false', async () => {
      const response = await injectJSON('GET', '/admin/v1/capacity', ADMIN_AUTH);
      expect(response.statusCode).toBe(200);
      expect(response.json().turnover).toEqual({
        turns_last_hour: 0,
        active_target: null,
        threshold: null,
        exceeded: false,
        enforced: false,
        basis: 'completed_identity_drains_1h',
      });
    });

    it('PATCH maxTotalSlots 收紧到已声明槽位（pod-a:4）之下 400；等号放行', async () => {
      const rejected = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: 'tighten below declared slots',
        maxTotalSlots: 3,
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error.code).toBe('invalid_capacity_params');
      expect(rejected.json().error.message).toContain('max_total_slots');

      const accepted = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: 'equal to declared slots',
        maxTotalSlots: 4,
      });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json().config.max_total_slots).toBe(4);
    });

    it('pod-scale-events slots 投影：无 config 行 advisory 放行；超投影上限 400 零事件；投影内 201 且 slots 落 details/审计', async () => {
      // 无 config 行：提供 slots 也 advisory 放行（跳过强制，默认 0 配置既有行为）。
      const advisory = await injectJSON('POST', '/admin/v1/capacity/pod-scale-events', ADMIN_AUTH, {
        reason: 'scale out pod-b',
        slots: 4,
      });
      expect(advisory.statusCode).toBe(201);

      // config 行存在（上限 6 < 已声明 4 + slots 4 = 8）：400 且零事件写入。
      const patch = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: 'set slot limit',
        maxTotalSlots: 6,
      });
      expect(patch.statusCode).toBe(200);
      const countEvents = async (): Promise<number> => {
        const rows = await pool.query(
          `SELECT count(*)::int AS n FROM seat_control.scheduling_events WHERE kind = 'pod_scale_requested'`
        );
        return rows.rows[0].n as number;
      };
      const before = await countEvents();
      const rejected = await injectJSON('POST', '/admin/v1/capacity/pod-scale-events', ADMIN_AUTH, {
        reason: 'over projection limit',
        slots: 4,
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error.code).toBe('invalid_capacity_params');
      expect(rejected.json().error.message).toContain('max_total_slots');
      expect(await countEvents()).toBe(before);

      // 投影内（4+1=5 ≤ 6）：201，事件 details.slots 与审计 afterData.slots 在场。
      const within = await injectJSON('POST', '/admin/v1/capacity/pod-scale-events', ADMIN_AUTH, {
        reason: 'scale out pod-c',
        slots: 1,
      });
      expect(within.statusCode).toBe(201);
      expect(within.json().event.details.slots).toBe(1);
      const auditRows = await pool.query(
        `SELECT after_data FROM seat_control.admin_audit WHERE action = 'capacity.pod_scale_request' ORDER BY audit_id`
      );
      expect((auditRows.rows.at(-1) as { after_data: { slots?: number } }).after_data.slots).toBe(1);
    });

    it('排空 202 响应带 limit_warnings：identity 投影越阈值给一条非阻断警告，pod 恒空数组', async () => {
      // 初始化 config：active_target=5（须同时给 max_active_identities 否则收紧被拒），
      // max_identity_turnover_percent 保持库层默认 0 = 阈值 0，任何完成计数都越阈值。
      const patch = await injectJSON('PATCH', '/admin/v1/capacity/config', ADMIN_AUTH, {
        reason: 'init turnover config',
        activeTarget: 5,
        maxActiveIdentities: 5,
      });
      expect(patch.statusCode).toBe(200);

      // 播一行窗口内 completed 身份排空（turnover 真实数据源）。
      await pool.query(
        `INSERT INTO seat_control.capacity_drains (scope, target_id, reason, requested_by, finished_at, status)
         VALUES ('identity', 'ge-cap-seed', 'seed completed drain', 'seed', now(), 'completed')`
      );

      // 身份排空：无在途无粘滞 → 提交即完成；警告按完成后的计数 + 1 投影给出。
      await identities.create({ ...IDENTITY_BASE, identityId: 'ge-cap-warn' });
      const identityDrain = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'identity',
        identityId: 'ge-cap-warn',
        reason: 'warning projection',
      });
      expect(identityDrain.statusCode).toBe(202);
      expect(identityDrain.json().drain.status).toBe('completed');
      expect(identityDrain.json().limit_warnings).toHaveLength(1);
      expect(identityDrain.json().limit_warnings[0].code).toBe('max_identity_turnover');

      // pod 排空不参与身份周转口径：limit_warnings 恒空数组。
      const podDrain = await injectJSON('POST', '/admin/v1/capacity/drain', ADMIN_AUTH, {
        scope: 'pod',
        podId: 'pod-a',
        reason: 'pod drain no warnings',
        timeoutMs: 60_000,
      });
      expect(podDrain.statusCode).toBe(202);
      expect(podDrain.json().limit_warnings).toEqual([]);
    });

    it('turnover 计数以真 PG 行为源：completed 身份排空计入 GET /capacity 的 turns_last_hour', async () => {
      await pool.query(
        `INSERT INTO seat_control.capacity_drains (scope, target_id, reason, requested_by, finished_at, status)
         VALUES ('identity', 'ge-cap-counted', 'counted drain', 'seed', now(), 'completed')`
      );
      // 窗口外的旧行不计入（finished_at 两小时前）。
      await pool.query(
        `INSERT INTO seat_control.capacity_drains (scope, target_id, reason, requested_by, finished_at, status)
         VALUES ('identity', 'ge-cap-stale', 'stale drain', 'seed', now() - interval '2 hours', 'completed')`
      );

      const response = await injectJSON('GET', '/admin/v1/capacity', ADMIN_AUTH);
      expect(response.statusCode).toBe(200);
      expect(response.json().turnover.turns_last_hour).toBe(1);
      // config 未初始化：阈值 0，计数 > 0 即 exceeded=true；enforced 仍 false。
      expect(response.json().turnover.exceeded).toBe(true);
      expect(response.json().turnover.enforced).toBe(false);
    });
  });
});
