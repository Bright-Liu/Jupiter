/**
 * DEFERRED 九江真机：本地不跑容器，九江设 DATABASE_URL/REDIS_URL 后随 test:integration 首跑。
 * 覆盖迁移 20261224000002（capacity_config / capacity_drains）与容量三仓库：
 * 表列集合封闭、config put→get 往返与 version 自增、空 patch 拒绝、
 * drain create→finish 幂等（第二次 finish 返回 null）、events listByKinds 过滤。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Pool } from 'pg';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { CapacityConfigRepository } from '../../src/capacity/capacity-config-repository.js';
import { CapacityDrainRepository } from '../../src/capacity/capacity-drain-repository.js';
import { CapacityEventRepository } from '../../src/capacity/capacity-event-repository.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import { createAdminClient, dropSeatControlSchema, integrationDatabaseUrl } from './support.js';

/**
 * 两张容量表的设计列集合（迁移 20261224000002）。
 * 测试断言库内列集合与它精确相等：未来多出一列即失败，
 * 与 scheduling 侧同口径——「容量配置/排空字段无敏感信息」红线的结构性防线。
 */
const CAPACITY_TABLE_COLUMNS: Record<string, readonly string[]> = {
  capacity_config: [
    'config_key',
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
  ],
  capacity_drains: [
    'drain_id',
    'scope',
    'target_id',
    'reason',
    'requested_by',
    'requested_at',
    'deadline_at',
    'finished_at',
    'status',
  ],
};

/**
 * 容量侧用例的清表：两张容量表 + 事件流（CapacityEventRepository 的读取对象）。
 * 本任务不得改动 support.ts，故清表语句就地放在本文件（口径与 truncateSchedulingTables 一致）。
 */
async function truncateCapacityTables(client: Client): Promise<void> {
  await client.query(
    'TRUNCATE seat_control.capacity_config, seat_control.capacity_drains, ' +
      'seat_control.scheduling_events RESTART IDENTITY CASCADE'
  );
}

describe('capacity-repositories (seat_control)', () => {
  let admin: Client;
  let pool: Pool;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
  });

  beforeEach(async () => {
    await truncateCapacityTables(admin);
  });

  afterAll(async () => {
    await closeDb(pool);
    await admin.end();
  });

  describe('迁移与约束', () => {
    it('creates the two capacity tables inside seat_control only', async () => {
      const seatTables = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'seat_control'`
      );
      const names = seatTables.rows.map((row) => row.table_name);
      expect(names).toContain('capacity_config');
      expect(names).toContain('capacity_drains');

      // schema 隔离：两张新表绝不落进 public（New API 所在 schema）。
      const publicTables = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      );
      for (const row of publicTables.rows) {
        for (const table of Object.keys(CAPACITY_TABLE_COLUMNS)) {
          expect(row.table_name).not.toBe(table);
        }
      }
    });

    it('keeps every capacity table column set closed with no credential plaintext columns', async () => {
      for (const [table, columns] of Object.entries(CAPACITY_TABLE_COLUMNS)) {
        const result = await admin.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = 'seat_control' AND table_name = $1`,
          [table]
        );
        const names = result.rows.map((row) => row.column_name).sort();
        expect(names, table).toEqual([...columns].sort());

        // 凭据红线：任何名字带 token/secret/password 的列都不允许出现。
        const plaintextLike = names.filter((name) => /token|secret|password/i.test(name));
        expect(plaintextLike, table).toEqual([]);
      }
    });

    it('applies the designed defaults on capacity_config and capacity_drains', async () => {
      const config = await admin.query<Record<string, unknown>>(
        `INSERT INTO seat_control.capacity_config (config_key, updated_by)
         VALUES ('global', 'probe') RETURNING *`
      );
      const configRow = config.rows[0];
      expect(configRow).toBeDefined();
      expect(configRow?.mode).toBe('off');
      expect(configRow?.active_target).toBe(0);
      expect(configRow?.max_total_slots).toBe(0);
      expect(configRow?.max_active_identities).toBe(0);
      expect(configRow?.max_new_logins_per_hour).toBe(0);
      expect(configRow?.max_identity_turnover_percent).toBe(0);
      expect(configRow?.scale_up_step_max).toBe(4);
      expect(configRow?.scale_down_step_max).toBe(2);
      expect(BigInt(configRow?.scale_up_cooldown_ms as string)).toBe(300000n);
      expect(BigInt(configRow?.scale_down_cooldown_ms as string)).toBe(1800000n);
      expect(BigInt(configRow?.evaluation_interval_ms as string)).toBe(60000n);
      // daily_pool 默认 'null'::jsonb，pg 解析回 JS null（「E8 校准前未设置」）。
      expect(configRow?.daily_pool).toBeNull();
      expect(configRow?.version).toBe(1);
      expect(configRow?.updated_at).toBeInstanceOf(Date);

      const drain = await admin.query<Record<string, unknown>>(
        `INSERT INTO seat_control.capacity_drains (scope, target_id, reason, requested_by)
         VALUES ('pod', 'pod-jupiter-7f9', 'probe', 'probe') RETURNING *`
      );
      const drainRow = drain.rows[0];
      expect(BigInt(drainRow?.drain_id as string) > 0n).toBe(true);
      expect(drainRow?.status).toBe('draining');
      expect(drainRow?.requested_at).toBeInstanceOf(Date);
      expect(drainRow?.deadline_at).toBeNull();
      expect(drainRow?.finished_at).toBeNull();
    });

    it('enforces the designed CHECK constraints on both tables', async () => {
      // capacity_config：config_key 只允许 'global'，mode 三值封闭，上限非负，换手率 0-100。
      await expect(
        admin.query(`INSERT INTO seat_control.capacity_config (config_key, updated_by) VALUES ('other', 'probe')`)
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        admin.query(`INSERT INTO seat_control.capacity_config (config_key, mode, updated_by) VALUES ('global', 'bogus', 'probe')`)
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        admin.query(`INSERT INTO seat_control.capacity_config (config_key, active_target, updated_by) VALUES ('global', -1, 'probe')`)
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        admin.query(
          `INSERT INTO seat_control.capacity_config (config_key, max_identity_turnover_percent, updated_by)
           VALUES ('global', 101, 'probe')`
        )
      ).rejects.toMatchObject({ code: '23514' });

      // capacity_drains：scope 与 status 各自封闭（status 四值，20261228000001 扩 cancelled）。
      await expect(
        admin.query(
          `INSERT INTO seat_control.capacity_drains (scope, target_id, reason, requested_by)
           VALUES ('pool', 'pod-x', 'probe', 'probe')`
        )
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        admin.query(
          `INSERT INTO seat_control.capacity_drains (scope, target_id, reason, requested_by, status)
           VALUES ('pod', 'pod-x', 'probe', 'probe', 'bogus')`
        )
      ).rejects.toMatchObject({ code: '23514' });
      // cancelled 是合法终态（迁移 20261228000001 扩值后可写入）。
      const cancelledInsert = await admin.query(
        `INSERT INTO seat_control.capacity_drains (scope, target_id, reason, requested_by, status)
         VALUES ('pod', 'pod-x', 'probe', 'probe', 'cancelled') RETURNING status`
      );
      expect(cancelledInsert.rows[0]?.status).toBe('cancelled');
    });

    // complete-capacity-runtime tasks 2.1：新迁移的结构核对（真机 \d 等价断言）。
    it('applies the 20261228000001 capacity_drain_cancel migration structure', async () => {
      // status CHECK 允许四值：draining/completed/timeout/cancelled（约束名按迁移固定名）。
      const check = await admin.query<{ conname: string; pg_get_constraintdef: string }>(
        `SELECT c.conname, pg_get_constraintdef(c.oid)
         FROM pg_constraint c
         WHERE c.conrelid = 'seat_control.capacity_drains'::regclass AND c.contype = 'c'
           AND pg_get_constraintdef(c.oid) LIKE '%status%'`
      );
      expect(check.rows).toHaveLength(1);
      expect(check.rows[0]?.conname).toBe('capacity_drains_status_check');
      expect(check.rows[0]?.pg_get_constraintdef).toContain('cancelled');

      // partial unique index：同 (scope, target_id) 至多一条 draining。
      const index = await admin.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
         WHERE schemaname = 'seat_control' AND indexname = 'capacity_drains_active_target_uidx'`
      );
      expect(index.rows).toHaveLength(1);
      expect(index.rows[0]?.indexdef).toContain('UNIQUE INDEX');
      expect(index.rows[0]?.indexdef).toContain('(scope, target_id)');
      expect(index.rows[0]?.indexdef).toContain("WHERE (status = 'draining'::text)");
    });
  });

  describe('CapacityConfigRepository', () => {
    let configs: CapacityConfigRepository;

    beforeAll(() => {
      configs = new CapacityConfigRepository(pool);
    });

    it('returns null before the first put', async () => {
      expect(await configs.get()).toBeNull();
    });

    it('put then get round-trips the patch with library defaults for unspecified columns', async () => {
      const put = await configs.put({ mode: 'manual', maxTotalSlots: 120 }, 'admin-1');
      expect(put.version).toBe(1);
      expect(put.mode).toBe('manual');
      expect(put.maxTotalSlots).toBe(120);
      // 未提供的列走库层默认。
      expect(put.activeTarget).toBe(0);
      expect(put.scaleUpStepMax).toBe(4);
      expect(put.scaleDownStepMax).toBe(2);
      expect(put.scaleUpCooldownMs).toBe(300000);
      expect(put.scaleDownCooldownMs).toBe(1800000);
      expect(put.evaluationIntervalMs).toBe(60000);
      expect(put.dailyPool).toBeNull();
      expect(put.updatedBy).toBe('admin-1');
      expect(put.updatedAt).toBeInstanceOf(Date);

      const fetched = await configs.get();
      expect(fetched).toEqual(put);
    });

    it('increments version on conflict and keeps unspecified columns unchanged', async () => {
      await configs.put({ mode: 'manual', maxTotalSlots: 120 }, 'admin-1');
      const second = await configs.put({ activeTarget: 30 }, 'admin-2');
      expect(second.version).toBe(2);
      expect(second.activeTarget).toBe(30);
      // 冲突分支未涉及的列保持原值。
      expect(second.mode).toBe('manual');
      expect(second.maxTotalSlots).toBe(120);
      expect(second.updatedBy).toBe('admin-2');

      const third = await configs.put({ maxNewLoginsPerHour: 50 }, 'admin-3');
      expect(third.version).toBe(3);
      expect(third.activeTarget).toBe(30);
      expect(third.updatedBy).toBe('admin-3');
    });

    it('round-trips dailyPool jsonb values including explicit null', async () => {
      const dailyPool = { demand: 500, dailyCap: 800, targetRatio: 0.6 };
      const withPool = await configs.put({ dailyPool }, 'admin-1');
      expect(withPool.dailyPool).toEqual(dailyPool);
      expect((await configs.get())?.dailyPool).toEqual(dailyPool);

      // 显式写回 null：回到「E8 校准前未设置」形态。
      // 本段守护「SQL NULL ≠ jsonb null」缺陷（fix round 1）：daily_pool 列 NOT NULL，
      // 若仓库层把 JS null 直接绑定参数，pg 发送 SQL NULL，这里的 put 会撞 23502
      // not-null violation；仓库层必须把 null 转成字符串 'null'（jsonb null 字面量）再绑定。
      const cleared = await configs.put({ dailyPool: null }, 'admin-1');
      expect(cleared.dailyPool).toBeNull();
      expect((await configs.get())?.dailyPool).toBeNull();

      // 落库形态精断言：daily_pool 持有 jsonb null 字面量而非 SQL NULL。
      // SQL NULL 会让 IS NOT NULL 为 false、与 'null'::jsonb 相等为 NULL；
      // 只有 jsonb null 字面量能让两个断言同时为 true（JS 层 toEqual(null) 区分不了两者）。
      const stored = await admin.query<{ v: boolean; isJsonNull: boolean }>(
        `SELECT daily_pool IS NOT NULL AS v, daily_pool = 'null'::jsonb AS "isJsonNull"
         FROM seat_control.capacity_config WHERE config_key = 'global'`
      );
      expect(stored.rows[0]?.v).toBe(true);
      expect(stored.rows[0]?.isJsonNull).toBe(true);
    });

    it('rejects an empty patch and non-whitelisted fields', async () => {
      await expect(configs.put({} as Record<string, never>, 'admin-1')).rejects.toThrow(/whitelisted/i);
      await expect(
        configs.put({ mode: 'manual', evilField: 1 } as unknown as Record<string, never>, 'admin-1')
      ).rejects.toThrow(/whitelisted/i);
      // JSON.parse 产出的对象把 '__proto__' 落成自有属性：靠 Object.hasOwn 判自有键才能拦下，
      // 普通索引访问会命中 Object.prototype 的访问器而漏判。
      const protoPatch = JSON.parse('{"__proto__": {"mode": "auto"}}') as Record<string, never>;
      await expect(configs.put(protoPatch, 'admin-1')).rejects.toThrow(/whitelisted/i);
      // 三次拒绝之后配置行仍未落库。
      expect(await configs.get()).toBeNull();
    });
  });

  describe('CapacityDrainRepository', () => {
    let drains: CapacityDrainRepository;

    beforeAll(() => {
      drains = new CapacityDrainRepository(pool);
    });

    it('creates a draining task and reads it back via findById and list', async () => {
      const deadline = new Date('2026-12-24T12:00:00.000Z');
      const created = await drains.create({
        scope: 'pod',
        targetId: 'pod-jupiter-7f9',
        reason: 'version_upgrade',
        requestedBy: 'admin-1',
        deadlineAt: deadline,
      });
      expect(created.drainId).toBeGreaterThan(0);
      expect(created.scope).toBe('pod');
      expect(created.targetId).toBe('pod-jupiter-7f9');
      expect(created.reason).toBe('version_upgrade');
      expect(created.requestedBy).toBe('admin-1');
      expect(created.status).toBe('draining');
      expect(created.requestedAt).toBeInstanceOf(Date);
      expect(created.finishedAt).toBeNull();
      expect(created.deadlineAt?.getTime()).toBe(deadline.getTime());

      expect(await drains.findById(created.drainId)).toEqual(created);

      const identityDrain = await drains.create({
        scope: 'identity',
        targetId: 'agy-001',
        reason: 'tos_reject',
        requestedBy: 'admin-2',
        deadlineAt: null,
      });
      expect(identityDrain.scope).toBe('identity');
      expect(identityDrain.deadlineAt).toBeNull();

      const list = await drains.list();
      expect(list.map((drain) => drain.drainId)).toEqual([created.drainId, identityDrain.drainId]);
    });

    it('finishes a draining task once and returns null on the second finish', async () => {
      const created = await drains.create({
        scope: 'identity',
        targetId: 'agy-001',
        reason: 'manual_drain',
        requestedBy: 'admin-1',
        deadlineAt: null,
      });
      const finishedAt = new Date('2026-12-24T13:00:00.000Z');
      const finished = await drains.finish(created.drainId, 'completed', finishedAt);
      expect(finished?.status).toBe('completed');
      expect(finished?.finishedAt?.getTime()).toBe(finishedAt.getTime());
      expect(finished?.requestedAt).toEqual(created.requestedAt);

      // 幂等：同一任务第二次 finish 匹配不到 draining 行，返回 null。
      expect(await drains.finish(created.drainId, 'timeout', new Date())).toBeNull();
      expect(await drains.finish(created.drainId, 'completed', new Date())).toBeNull();

      const fetched = await drains.findById(created.drainId);
      expect(fetched?.status).toBe('completed');
      expect(fetched?.finishedAt?.getTime()).toBe(finishedAt.getTime());
    });

    it('supports the timeout terminal status and leaves other tasks untouched', async () => {
      const first = await drains.create({
        scope: 'pod',
        targetId: 'pod-jupiter-7f9',
        reason: 'deadline_pass',
        requestedBy: 'admin-1',
        deadlineAt: new Date('2026-12-24T12:00:00.000Z'),
      });
      const second = await drains.create({
        scope: 'pod',
        targetId: 'pod-jupiter-aa0',
        reason: 'deadline_pass',
        requestedBy: 'admin-1',
        deadlineAt: new Date('2026-12-24T12:00:00.000Z'),
      });

      const timedOut = await drains.finish(first.drainId, 'timeout', new Date('2026-12-24T12:05:00.000Z'));
      expect(timedOut?.status).toBe('timeout');

      // 另一任务不受影响，仍是 draining 且可独立终结。
      expect((await drains.findById(second.drainId))?.status).toBe('draining');
      const completed = await drains.finish(second.drainId, 'completed', new Date());
      expect(completed?.status).toBe('completed');

      expect((await drains.list()).map((drain) => drain.status)).toEqual(['timeout', 'completed']);
    });

    // complete-capacity-runtime tasks 2.2：findActiveByTarget 预检与 cancel 条件更新（真 PG）。
    it('findActiveByTarget returns only the active draining row per (scope, target_id)', async () => {
      const identity = await drains.create({
        scope: 'identity',
        targetId: 'agy-active',
        reason: 'manual_drain',
        requestedBy: 'admin-1',
        deadlineAt: null,
      });
      const pod = await drains.create({
        scope: 'pod',
        targetId: 'pod-jupiter-7f9',
        reason: 'version_upgrade',
        requestedBy: 'admin-1',
        deadlineAt: null,
      });

      const activeIdentity = await drains.findActiveByTarget('identity', 'agy-active');
      expect(activeIdentity?.drainId).toBe(identity.drainId);
      expect(activeIdentity?.status).toBe('draining');

      // scope 不混：identity 的查询查不到 pod 行，反之亦然。
      expect(await drains.findActiveByTarget('pod', 'agy-active')).toBeNull();
      expect(await drains.findActiveByTarget('identity', 'pod-jupiter-7f9')).toBeNull();
      expect((await drains.findActiveByTarget('pod', 'pod-jupiter-7f9'))?.drainId).toBe(pod.drainId);
      expect(await drains.findActiveByTarget('identity', 'never-created')).toBeNull();

      // 终态行不算活跃：cancel 后 findActiveByTarget 返回 null。
      await drains.cancel(identity.drainId, new Date());
      expect(await drains.findActiveByTarget('identity', 'agy-active')).toBeNull();
    });

    it('cancel transitions draining to cancelled once and leaves terminal rows untouched', async () => {
      const target = await drains.create({
        scope: 'identity',
        targetId: 'agy-cancel',
        reason: 'manual_drain',
        requestedBy: 'admin-1',
        deadlineAt: null,
      });
      const terminal = await drains.create({
        scope: 'identity',
        targetId: 'agy-terminal',
        reason: 'manual_drain',
        requestedBy: 'admin-1',
        deadlineAt: null,
      });
      const finishedAt = new Date('2026-12-28T10:00:00.000Z');
      await drains.finish(terminal.drainId, 'completed', finishedAt);

      const cancelledAt = new Date('2026-12-28T11:00:00.000Z');
      const cancelled = await drains.cancel(target.drainId, cancelledAt);
      expect(cancelled?.status).toBe('cancelled');
      // 行映射：cancelled 行的 finishedAt 是 Date（task 2.2）。
      expect(cancelled?.finishedAt).toBeInstanceOf(Date);
      expect(cancelled?.finishedAt?.getTime()).toBe(cancelledAt.getTime());

      // 幂等守卫：已 cancelled 的行再次 cancel 匹配 0 行。
      expect(await drains.cancel(target.drainId, new Date())).toBeNull();
      // 终态行不可取消：completed/timeout 匹配 0 行（task 2.2 预期）。
      expect(await drains.cancel(terminal.drainId, new Date())).toBeNull();
      expect((await drains.findById(terminal.drainId))?.status).toBe('completed');

      // cancelled 不被 finish 误终结（旧代码回退安全性，design 迁移计划）。
      expect(await drains.finish(target.drainId, 'completed', new Date())).toBeNull();
      expect((await drains.findById(target.drainId))?.status).toBe('cancelled');
    });

    it('partial unique index blocks a second draining row for the same (scope, target_id)', async () => {
      await drains.create({
        scope: 'identity',
        targetId: 'agy-uidx',
        reason: 'first',
        requestedBy: 'admin-1',
        deadlineAt: null,
      });
      // 第二条 draining 行撞 partial unique index capacity_drains_active_target_uidx。
      await expect(
        drains.create({
          scope: 'identity',
          targetId: 'agy-uidx',
          reason: 'second',
          requestedBy: 'admin-2',
          deadlineAt: null,
        })
      ).rejects.toMatchObject({ code: '23505', constraint: 'capacity_drains_active_target_uidx' });

      // cancelled 不占索引：取消后可再建 draining 行。
      const first = await drains.findActiveByTarget('identity', 'agy-uidx');
      expect(first).not.toBeNull();
      await drains.cancel(first!.drainId, new Date());
      const recreated = await drains.create({
        scope: 'identity',
        targetId: 'agy-uidx',
        reason: 'after cancel',
        requestedBy: 'admin-1',
        deadlineAt: null,
      });
      expect(recreated.status).toBe('draining');
    });
  });

  describe('CapacityEventRepository', () => {
    let events: CapacityEventRepository;
    let scheduling: SchedulingEventRepository;

    beforeAll(() => {
      events = new CapacityEventRepository(pool);
      scheduling = new SchedulingEventRepository(pool);
    });

    it('returns an empty page and zero total when nothing matches', async () => {
      expect(await events.listByKinds(['drain_requested'], { limit: 10, offset: 0 })).toEqual({
        events: [],
        total: 0,
      });
      expect(await events.listByKinds([], { limit: 10, offset: 0 })).toEqual({ events: [], total: 0 });
    });

    it('lists only the requested kinds with newest first and full filtered total', async () => {
      // 布景：容量 kind 4 条 + 非容量 kind 1 条；correlation 标记插入顺序。
      for (const kind of ['drain_requested', 'drain_finished', 'drain_requested', 'dispatch.completed']) {
        await scheduling.append({ kind });
      }
      await scheduling.append({ kind: 'drain_finished', correlationId: 'newest' });

      const listed = await events.listByKinds(['drain_requested', 'drain_finished'], {
        limit: 10,
        offset: 0,
      });
      expect(listed.total).toBe(4);
      expect(listed.events.every((event) => event.kind !== 'dispatch.completed')).toBe(true);
      // 新事件在前（event_id 倒序），最后追加的 drain_finished 排第一。
      expect(listed.events[0]?.correlationId).toBe('newest');

      // 分页：limit=2 时取最新两条，total 仍是过滤全集。
      const page1 = await events.listByKinds(['drain_requested', 'drain_finished'], {
        limit: 2,
        offset: 0,
      });
      expect(page1.total).toBe(4);
      expect(page1.events).toHaveLength(2);

      const offsetPage = await events.listByKinds(['drain_requested', 'drain_finished'], {
        limit: 2,
        offset: 3,
      });
      expect(offsetPage.total).toBe(4);
      expect(offsetPage.events).toHaveLength(1);
    });

    it('counts only the requested kinds since the given instant', async () => {
      const past = new Date(Date.now() - 60_000);
      const future = new Date(Date.now() + 60_000);
      await scheduling.append({ kind: 'drain_requested' });
      await scheduling.append({ kind: 'drain_requested' });
      await scheduling.append({ kind: 'drain_finished' });
      await scheduling.append({ kind: 'drain_timeout' });
      await scheduling.append({ kind: 'dispatch.completed' });

      expect(await events.countByKindsSince(['drain_requested', 'drain_finished', 'drain_timeout'], past)).toBe(4);
      expect(await events.countByKindsSince(['drain_requested'], past)).toBe(2);
      // 非容量 kind 不计入；未来时刻之后无事件。
      expect(await events.countByKindsSince(['dispatch.completed'], past)).toBe(1);
      expect(await events.countByKindsSince(['drain_requested', 'drain_finished'], future)).toBe(0);
    });
  });
});
