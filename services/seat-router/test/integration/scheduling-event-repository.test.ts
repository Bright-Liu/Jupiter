import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Pool } from 'pg';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  SchedulingEventRepository,
  type SchedulingEventInput,
} from '../../src/scheduling/scheduling-event-repository.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  truncateSchedulingTables,
} from './support.js';

/**
 * 四张调度运行时表的设计列集合（迁移 20261224000001）。
 * 测试断言库内列集合与它精确相等：未来多出一列（例如 credential_secret）即失败，
 * 与 pool_identities 同一口径——「事件/熔断字段无敏感信息」红线的结构性防线。
 */
const SCHEDULING_TABLE_COLUMNS: Record<string, readonly string[]> = {
  scheduling_events: [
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
  ],
  scheduling_breakers: ['scope', 'active', 'reason_class', 'frozen_at', 'restored_at', 'restored_by'],
  scheduling_identity_faults: ['identity_id', 'fault_class', 'first_at', 'confirm_count', 'last_at', 'until'],
  scheduling_model_blocks: ['identity_id', 'model', 'until'],
};

describe('scheduling-event-repository (seat_control)', () => {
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
    await truncateSchedulingTables(admin);
  });

  afterAll(async () => {
    await closeDb(pool);
    await admin.end();
  });

  describe('迁移与约束', () => {
    it('creates the four scheduling runtime tables inside seat_control only', async () => {
      const seatTables = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'seat_control'`
      );
      const names = seatTables.rows.map((row) => row.table_name);
      expect(names).toContain('scheduling_events');
      expect(names).toContain('scheduling_breakers');
      expect(names).toContain('scheduling_identity_faults');
      expect(names).toContain('scheduling_model_blocks');

      // schema 隔离：四张新表绝不落进 public（New API 所在 schema）。
      const publicTables = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      );
      for (const row of publicTables.rows) {
        for (const table of Object.keys(SCHEDULING_TABLE_COLUMNS)) {
          expect(row.table_name).not.toBe(table);
        }
      }
    });

    it('keeps every scheduling table column set closed with no credential plaintext columns', async () => {
      for (const [table, columns] of Object.entries(SCHEDULING_TABLE_COLUMNS)) {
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

    it('applies the designed defaults on scheduling_events', async () => {
      const result = await admin.query<{
        event_id: string;
        ts: Date;
        identity_id: string | null;
        caller_id: string | null;
        reason: string | null;
        correlation_id: string | null;
        actor: string | null;
        source_ip: string | null;
        before_state: string | null;
        after_state: string | null;
        details: Record<string, unknown>;
      }>(
        `INSERT INTO seat_control.scheduling_events (kind) VALUES ('probe.kind') RETURNING *`
      );
      const row = result.rows[0];
      expect(row).toBeDefined();
      // bigserial 主键由库层分配。
      expect(BigInt(row?.event_id ?? '0') > 0n).toBe(true);
      // ts 默认 now()，details 默认 '{}'，其余可选字段为 NULL。
      expect(row?.ts).toBeInstanceOf(Date);
      expect(row?.details).toEqual({});
      expect(row?.identity_id).toBeNull();
      expect(row?.caller_id).toBeNull();
      expect(row?.reason).toBeNull();
      expect(row?.correlation_id).toBeNull();
      expect(row?.actor).toBeNull();
      expect(row?.source_ip).toBeNull();
      expect(row?.before_state).toBeNull();
      expect(row?.after_state).toBeNull();
    });

    it('enforces the designed primary keys on breaker scope and composite keys', async () => {
      await admin.query(`INSERT INTO seat_control.scheduling_breakers (scope, active) VALUES ('caller:c-1', true)`);
      // 同一 scope 重复熔断行拒绝。
      await expect(
        admin.query(`INSERT INTO seat_control.scheduling_breakers (scope, active) VALUES ('caller:c-1', false)`)
      ).rejects.toMatchObject({ code: '23505' });

      await admin.query(
        `INSERT INTO seat_control.scheduling_identity_faults
           (identity_id, fault_class, first_at, confirm_count, last_at)
         VALUES ('agy-001', 'upstream_5xx', now(), 1, now())`
      );
      // 同一 (identity_id, fault_class) 重复拒绝；不同 fault_class 各占一行。
      await expect(
        admin.query(
          `INSERT INTO seat_control.scheduling_identity_faults
             (identity_id, fault_class, first_at, confirm_count, last_at)
           VALUES ('agy-001', 'upstream_5xx', now(), 1, now())`
        )
      ).rejects.toMatchObject({ code: '23505' });
      await expect(
        admin.query(
          `INSERT INTO seat_control.scheduling_identity_faults
             (identity_id, fault_class, first_at, confirm_count, last_at)
           VALUES ('agy-001', 'tos_reject', now(), 1, now())`
        )
      ).resolves.toBeDefined();

      await admin.query(`INSERT INTO seat_control.scheduling_model_blocks (identity_id, model) VALUES ('agy-001', 'gemini-2.5-pro')`);
      // 同一 (identity_id, model) 重复拒绝；不同 model 各占一行。
      await expect(
        admin.query(
          `INSERT INTO seat_control.scheduling_model_blocks (identity_id, model) VALUES ('agy-001', 'gemini-2.5-pro')`
        )
      ).rejects.toMatchObject({ code: '23505' });
      await expect(
        admin.query(
          `INSERT INTO seat_control.scheduling_model_blocks (identity_id, model) VALUES ('agy-001', 'gemini-2.5-flash')`
        )
      ).resolves.toBeDefined();
    });
  });

  describe('SchedulingEventRepository', () => {
    let events: SchedulingEventRepository;

    beforeAll(() => {
      events = new SchedulingEventRepository(pool);
    });

    /** 最小合法 append 输入：可选字段全部省略，单字段用例在返回值上覆盖。 */
    function minimalInput(kind: string): SchedulingEventInput {
      return { kind };
    }

    /** 全字段 append 输入：覆盖每个可选字段与 details 的非空形态。 */
    const FULL_INPUT: SchedulingEventInput = {
      identityId: 'agy-001',
      callerId: 'caller-1',
      kind: 'dispatch.completed',
      reason: 'normal_completion',
      correlationId: 'corr-42',
      actor: 'pod-jupiter-7f9',
      sourceIp: '10.0.0.7',
      beforeState: 'occupied',
      afterState: 'released',
      details: { leaseTokenRef: 'lease-abc', attempts: 2 },
    };

    it('returns an empty page and zero total when nothing has been appended', async () => {
      expect(await events.list({ limit: 10, offset: 0 })).toEqual({ events: [], total: 0 });
    });

    it('appends an event and lists it back with all fields', async () => {
      await events.append(FULL_INPUT);
      const { events: listed, total } = await events.list({ limit: 10, offset: 0 });
      expect(total).toBe(1);
      expect(listed).toHaveLength(1);
      const event = listed[0];
      expect(event.eventId).toBeGreaterThan(0);
      expect(event.ts).toBeInstanceOf(Date);
      expect(event.identityId).toBe('agy-001');
      expect(event.callerId).toBe('caller-1');
      expect(event.kind).toBe('dispatch.completed');
      expect(event.reason).toBe('normal_completion');
      expect(event.correlationId).toBe('corr-42');
      expect(event.actor).toBe('pod-jupiter-7f9');
      expect(event.sourceIp).toBe('10.0.0.7');
      expect(event.beforeState).toBe('occupied');
      expect(event.afterState).toBe('released');
      expect(event.details).toEqual({ leaseTokenRef: 'lease-abc', attempts: 2 });
    });

    it('applies the designed defaults when optional append fields are omitted', async () => {
      await events.append(minimalInput('session.rebound'));
      const { events: listed } = await events.list({ limit: 10, offset: 0 });
      const event = listed[0];
      expect(event.kind).toBe('session.rebound');
      expect(event.identityId).toBeNull();
      expect(event.callerId).toBeNull();
      expect(event.reason).toBeNull();
      expect(event.correlationId).toBeNull();
      expect(event.actor).toBeNull();
      expect(event.sourceIp).toBeNull();
      expect(event.beforeState).toBeNull();
      expect(event.afterState).toBeNull();
      expect(event.details).toEqual({});
    });

    it('round-trips nested structured details through jsonb', async () => {
      const details = {
        model: 'gemini-2.5-pro',
        counts: { attempts: 2, ok: 1 },
        flags: ['retry', 'sticky'],
      };
      await events.append({ kind: 'dispatch.failed', details });
      const { events: listed } = await events.list({ limit: 10, offset: 0 });
      // jsonb 持久化往返：嵌套对象与数组形状逐层保留。
      expect(listed[0]?.details).toEqual(details);
    });

    it('filters by kind and identityId and reports total across the filtered set', async () => {
      // 布景：3 条 kind=dispatch.completed + identity=agy-001，
      // 2 条 kind=dispatch.failed + identity=agy-001，1 条 kind=dispatch.completed + identity=agy-002。
      for (let i = 0; i < 3; i += 1) {
        await events.append({ identityId: 'agy-001', kind: 'dispatch.completed' });
      }
      for (let i = 0; i < 2; i += 1) {
        await events.append({ identityId: 'agy-001', kind: 'dispatch.failed' });
      }
      await events.append({ identityId: 'agy-002', kind: 'dispatch.completed' });

      const byKind = await events.list({ kind: 'dispatch.completed', limit: 10, offset: 0 });
      expect(byKind.total).toBe(4);
      expect(byKind.events.every((event) => event.kind === 'dispatch.completed')).toBe(true);

      const byIdentity = await events.list({ identityId: 'agy-001', limit: 10, offset: 0 });
      expect(byIdentity.total).toBe(5);
      expect(byIdentity.events.every((event) => event.identityId === 'agy-001')).toBe(true);

      const byBoth = await events.list({
        identityId: 'agy-001',
        kind: 'dispatch.completed',
        limit: 10,
        offset: 0,
      });
      expect(byBoth.total).toBe(3);
      expect(byBoth.events).toHaveLength(3);

      const noMatch = await events.list({ identityId: 'agy-missing', kind: 'dispatch.completed', limit: 10, offset: 0 });
      expect(noMatch).toEqual({ events: [], total: 0 });
    });

    it('paginates deterministically by event_id while total stays the full filtered count', async () => {
      // 顺序 append 5 条同 kind 事件，event_id 递增即插入顺序。
      for (let i = 0; i < 5; i += 1) {
        await events.append({ kind: 'dispatch.completed', correlationId: `corr-${i}` });
      }

      const page1 = await events.list({ kind: 'dispatch.completed', limit: 2, offset: 0 });
      expect(page1.total).toBe(5);
      expect(page1.events.map((event) => event.correlationId)).toEqual(['corr-0', 'corr-1']);

      const page2 = await events.list({ kind: 'dispatch.completed', limit: 2, offset: 2 });
      expect(page2.total).toBe(5);
      expect(page2.events.map((event) => event.correlationId)).toEqual(['corr-2', 'corr-3']);

      const page3 = await events.list({ kind: 'dispatch.completed', limit: 2, offset: 4 });
      expect(page3.total).toBe(5);
      expect(page3.events.map((event) => event.correlationId)).toEqual(['corr-4']);

      const pastEnd = await events.list({ kind: 'dispatch.completed', limit: 2, offset: 5 });
      expect(pastEnd.total).toBe(5);
      expect(pastEnd.events).toEqual([]);
    });

    it('keeps unfiltered listing unrestricted when filters are absent', async () => {
      // 布景：kind 与 identity 各不相同的 3 条事件，无过滤时应全量返回。
      await events.append({ identityId: 'agy-001', kind: 'breaker.frozen' });
      await events.append({ identityId: 'agy-002', kind: 'breaker.restored' });
      await events.append({ callerId: 'caller-9', kind: 'session.rebound' });
      const { events: listed, total } = await events.list({ limit: 10, offset: 0 });
      expect(total).toBe(3);
      expect(listed.map((event) => event.kind).sort()).toEqual([
        'breaker.frozen',
        'breaker.restored',
        'session.rebound',
      ]);
    });
  });
});

describe('pruneExpiredEvents 保留边界（真实 PG，harden-dispatch-state-machine 9.2）', () => {
  let adminPrune: Client;
  let poolPrune: Pool;
  let eventsPrune: SchedulingEventRepository;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    adminPrune = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(adminPrune);
    await runMigrations({ databaseUrl });
    poolPrune = await createDb({ databaseUrl });
    eventsPrune = new SchedulingEventRepository(poolPrune);
  });

  beforeEach(async () => {
    await truncateSchedulingTables(adminPrune);
  });

  afterAll(async () => {
    if (poolPrune !== undefined) await closeDb(poolPrune);
    await adminPrune?.end();
  });

  it('只删 ts 早于 cutoff 的事件行，保留期内事件原样', async () => {
    // 直接 SQL 预置新旧事件（append 的 ts 由 now() 分配，无法回填历史时刻）。
    await poolPrune.query(
      `INSERT INTO scheduling_events (ts, kind, details) VALUES
         (now() - interval '10 days', 'dispatch.completed', '{}'),
         (now() - interval '5 days', 'dispatch.completed', '{}'),
         (now() - interval '1 day', 'dispatch.failed', '{}')`
    );

    const result = await eventsPrune.pruneExpiredEvents({
      cutoff: new Date(Date.now() - 7 * 86_400_000),
      batchSize: 100,
    });

    expect(result.deleted).toBe(2);
    const remaining = await eventsPrune.list({ limit: 50, offset: 0 });
    expect(remaining.total).toBe(1);
    expect(remaining.events[0]?.kind).toBe('dispatch.failed');
  });

  it('全量超期时分批删完（批次数随 batchSize 收敛）', async () => {
    for (let i = 0; i < 5; i += 1) {
      await poolPrune.query(
        `INSERT INTO scheduling_events (ts, kind, details) VALUES (now() - interval '2 days', 'dispatch.completed', '{}')`
      );
    }

    const result = await eventsPrune.pruneExpiredEvents({
      cutoff: new Date(Date.now() - 86_400_000),
      batchSize: 2,
    });

    expect(result.deleted).toBe(5);
    expect(result.batches).toBe(3); // 2 + 2 + 1（末批不满即终止）
    expect((await eventsPrune.list({ limit: 50, offset: 0 })).total).toBe(0);
  });

  it('cutoff 之后没有任何事件时单轮空删（deleted=0）', async () => {
    await poolPrune.query(
      `INSERT INTO scheduling_events (ts, kind, details) VALUES (now(), 'dispatch.completed', '{}')`
    );

    const result = await eventsPrune.pruneExpiredEvents({ cutoff: new Date(Date.now() - 1000), batchSize: 100 });

    expect(result).toEqual({ deleted: 0, batches: 1 });
    expect((await eventsPrune.list({ limit: 50, offset: 0 })).total).toBe(1);
  });
});
