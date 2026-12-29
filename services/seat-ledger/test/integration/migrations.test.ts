import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { closeDb, createDb, getMigrationStatus } from '../../src/db/client.js';
import { listMigrationFileNames, runMigrations } from '../../src/db/migrate.js';
import {
  createAdminClient,
  dropLedgerSchema,
  integrationDatabaseUrl,
  type Client,
} from './support.js';

/** 台账五张业务表与 node-pg-migrate 记账表。不允许其中任何一张出现在 public。 */
const LEDGER_TABLES = [
  'attempts',
  'identity_usage_daily',
  'identity_usage_weekly',
  'usage_snapshots',
  'reconciliation_reports',
  'pgmigrations',
] as const;

/**
 * 五张表的全量列清单（表 → 列 → [类型, 是否可空]），与 change 简报 Interfaces 节逐列对齐。
 * 类型用 information_schema.data_type 的原文；可空性：'YES' = 可空，'NO' = NOT NULL。
 */
const EXPECTED_COLUMNS: Record<string, Record<string, [string, string]>> = {
  attempts: {
    attempt_id: ['text', 'NO'],
    correlation_id: ['text', 'NO'],
    new_api_request_id: ['text', 'YES'],
    caller_id: ['text', 'NO'],
    model: ['text', 'NO'],
    channel: ['text', 'NO'],
    identity_id: ['text', 'NO'],
    scope: ['text', 'NO'],
    pod: ['text', 'YES'],
    slot: ['integer', 'YES'],
    internal_session_id: ['text', 'NO'],
    status: ['text', 'NO'],
    error_class: ['text', 'YES'],
    switched_identity: ['boolean', 'NO'],
    attempt_no: ['integer', 'NO'],
    first_chunk_ms: ['integer', 'YES'],
    total_ms: ['integer', 'YES'],
    query_count: ['integer', 'YES'],
    prompt_tokens: ['bigint', 'YES'],
    candidates_tokens: ['bigint', 'YES'],
    thoughts_tokens: ['bigint', 'YES'],
    cached_tokens: ['bigint', 'YES'],
    total_tokens: ['bigint', 'YES'],
    quotatype: ['text', 'YES'],
    received_at: ['timestamp with time zone', 'NO'],
    started_at: ['timestamp with time zone', 'YES'],
    finished_at: ['timestamp with time zone', 'YES'],
    window_reset_at: ['timestamp with time zone', 'YES'],
    created_at: ['timestamp with time zone', 'NO'],
  },
  identity_usage_daily: {
    identity_id: ['text', 'NO'],
    ledger_kind: ['text', 'NO'],
    window_start: ['timestamp with time zone', 'NO'],
    model: ['text', 'NO'],
    attempts_count: ['integer', 'NO'],
    success_count: ['integer', 'NO'],
    failed_count: ['integer', 'NO'],
    query_count: ['integer', 'NO'],
    status_429_count: ['integer', 'NO'],
    status_403_count: ['integer', 'NO'],
    prompt_tokens: ['bigint', 'NO'],
    candidates_tokens: ['bigint', 'NO'],
    thoughts_tokens: ['bigint', 'NO'],
    cached_tokens: ['bigint', 'NO'],
    total_tokens: ['bigint', 'NO'],
    last_used_at: ['timestamp with time zone', 'YES'],
    updated_at: ['timestamp with time zone', 'NO'],
  },
  identity_usage_weekly: {
    identity_id: ['text', 'NO'],
    ledger_kind: ['text', 'NO'],
    window_start: ['timestamp with time zone', 'NO'],
    model: ['text', 'NO'],
    attempts_count: ['integer', 'NO'],
    success_count: ['integer', 'NO'],
    failed_count: ['integer', 'NO'],
    query_count: ['integer', 'NO'],
    status_429_count: ['integer', 'NO'],
    status_403_count: ['integer', 'NO'],
    prompt_tokens: ['bigint', 'NO'],
    candidates_tokens: ['bigint', 'NO'],
    thoughts_tokens: ['bigint', 'NO'],
    cached_tokens: ['bigint', 'NO'],
    total_tokens: ['bigint', 'NO'],
    last_used_at: ['timestamp with time zone', 'YES'],
    updated_at: ['timestamp with time zone', 'NO'],
  },
  usage_snapshots: {
    snapshot_id: ['uuid', 'NO'],
    identity_id: ['text', 'NO'],
    scope: ['text', 'NO'],
    ledger_kind: ['text', 'NO'],
    bucket_type: ['text', 'NO'],
    window_start: ['timestamp with time zone', 'YES'],
    reset_time: ['timestamp with time zone', 'YES'],
    used_queries: ['bigint', 'YES'],
    used_tokens: ['bigint', 'YES'],
    payload: ['jsonb', 'NO'],
    collected_at: ['timestamp with time zone', 'NO'],
    created_at: ['timestamp with time zone', 'NO'],
  },
  reconciliation_reports: {
    report_id: ['uuid', 'NO'],
    report_type: ['text', 'NO'],
    identity_id: ['text', 'YES'],
    ledger_kind: ['text', 'YES'],
    channel: ['text', 'YES'],
    model: ['text', 'YES'],
    window_start: ['timestamp with time zone', 'NO'],
    window_end: ['timestamp with time zone', 'NO'],
    platform_value: ['bigint', 'YES'],
    official_value: ['bigint', 'YES'],
    diff_value: ['bigint', 'YES'],
    threshold_pct: ['numeric', 'NO'],
    platform_requests: ['bigint', 'YES'],
    official_requests: ['bigint', 'YES'],
    platform_successes: ['bigint', 'YES'],
    official_successes: ['bigint', 'YES'],
    status: ['text', 'NO'],
    note: ['text', 'YES'],
    created_at: ['timestamp with time zone', 'NO'],
  },
};

/** 关键默认值抽查（列 → 期望 default 原文片段）。 */
const EXPECTED_DEFAULTS: Array<[string, string, string]> = [
  ['attempts', 'status', 'started'],
  ['attempts', 'switched_identity', 'false'],
  ['attempts', 'created_at', 'now()'],
  ['identity_usage_daily', 'attempts_count', '0'],
  ['identity_usage_weekly', 'total_tokens', '0'],
  ['usage_snapshots', 'snapshot_id', 'gen_random_uuid()'],
  ['reconciliation_reports', 'threshold_pct', '5'],
];

async function bookkeepingRows(admin: Client): Promise<unknown[]> {
  const result = await admin.query('SELECT id, name, run_on::text AS run_on FROM seat_ledger.pgmigrations ORDER BY id');
  return result.rows;
}

describe('migrations (seat_ledger schema)', () => {
  let admin: Client;
  let databaseUrl: string;

  beforeAll(async () => {
    databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
  });

  beforeEach(async () => {
    // 每个用例自带空库前置，单独用 -t 过滤运行也成立
    await dropLedgerSchema(admin);
    // 清掉历史遗留的 public.pgmigrations，防止 public 隔离断言被旧残留误报
    await admin.query('DROP TABLE IF EXISTS public.pgmigrations');
  });

  afterAll(async () => {
    await admin.end();
  });

  it('migrating an empty database creates five ledger tables and bookkeeping only inside seat_ledger', async () => {
    const applied = await runMigrations(databaseUrl);
    expect(applied).toEqual(['20261222120000_init_ledger_schema']);

    const seatTables = await admin.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'seat_ledger'`
    );
    const names = seatTables.rows.map((row) => row.table_name);
    for (const table of LEDGER_TABLES) {
      expect(names, `seat_ledger.${table}`).toContain(table);
    }
    // 恰好六张：五张业务表 + 记账表，多建或少建都算失败
    expect(names.sort()).toEqual([...LEDGER_TABLES].sort());
  });

  it('second migrate run is a no-op and leaves the bookkeeping table unchanged', async () => {
    const first = await runMigrations(databaseUrl);
    expect(first.length).toBeGreaterThan(0);
    const before = await bookkeepingRows(admin);
    expect(before.length).toBeGreaterThan(0);

    const applied = await runMigrations(databaseUrl);

    expect(applied).toEqual([]);
    expect(await bookkeepingRows(admin)).toEqual(before);
  });

  it('migration status reports pending before migrating and none pending after', async () => {
    const before = await createDb({ databaseUrl });
    try {
      const statusBefore = await getMigrationStatus(before);
      expect(statusBefore.applied).toEqual([]);
      expect(statusBefore.pending).toEqual(await listMigrationFileNames());
      expect(statusBefore.pending.length).toBeGreaterThan(0);
    } finally {
      await closeDb(before);
    }

    await runMigrations(databaseUrl);

    const pool = await createDb({ databaseUrl });
    try {
      const status = await getMigrationStatus(pool);
      expect(status.applied).toEqual(await listMigrationFileNames());
      expect(status.pending).toEqual([]);
    } finally {
      await closeDb(pool);
    }
  });

  it('keeps every ledger table and the bookkeeping table out of public', async () => {
    await runMigrations(databaseUrl);
    const publicTables = await admin.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    expect(publicTables.rows).toHaveLength(0);
  });

  it('columns match the ledger data model column by column', async () => {
    await runMigrations(databaseUrl);
    for (const [table, expectedColumns] of Object.entries(EXPECTED_COLUMNS)) {
      const columns = await admin.query<{ column_name: string; data_type: string; is_nullable: string }>(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = 'seat_ledger' AND table_name = $1`,
        [table]
      );
      const actual = new Map(columns.rows.map((row) => [row.column_name, row]));
      // 不多列不少列，顺序无关
      expect([...actual.keys()].sort(), `${table} 列集合`).toEqual(Object.keys(expectedColumns).sort());
      for (const [column, [expectedType, expectedNullable]] of Object.entries(expectedColumns)) {
        const found = actual.get(column);
        expect(found, `${table}.${column} 存在`).toBeDefined();
        expect(found?.data_type, `${table}.${column} 类型`).toBe(expectedType);
        expect(found?.is_nullable, `${table}.${column} 可空性`).toBe(expectedNullable);
      }
    }
  });

  it('applies the key column defaults from the data model', async () => {
    await runMigrations(databaseUrl);

    for (const [table, column, fragment] of EXPECTED_DEFAULTS) {
      const result = await admin.query<{ column_default: string | null }>(
        `SELECT column_default FROM information_schema.columns
         WHERE table_schema = 'seat_ledger' AND table_name = $1 AND column_name = $2`,
        [table, column]
      );
      expect(result.rows[0]?.column_default, `${table}.${column} 默认值`).toContain(fragment);
    }
  });

  it('enforces the channel, status, attempt_no and query_count checks on attempts', async () => {
    await runMigrations(databaseUrl);
    const base = `INSERT INTO seat_ledger.attempts
      (attempt_id, correlation_id, caller_id, model, channel, identity_id, scope, internal_session_id, attempt_no, received_at)
      VALUES ($1, $2, 'caller-a', 'glm-5', $3, 'identity-a', 'seat', 'sess-1', 1, now())`;
    // 合法行
    await admin.query(base, ['att-ok', 'corr-ok', 'channel1']);
    // channel3（PAYG 兜底）已由 20261229120000_allow_channel3_attempts 放行
    await admin.query(base, ['att-channel3-ok', 'corr-ch3', 'channel3']);
    // channel 越界（三通道之外的值仍被 CHECK 拒绝）
    await expect(admin.query(base, ['att-bad-channel', 'corr-1', 'channelX'])).rejects.toMatchObject({ code: '23514' });
    // status 越界
    await expect(
      admin.query(
        `INSERT INTO seat_ledger.attempts
           (attempt_id, correlation_id, caller_id, model, channel, identity_id, scope, internal_session_id, status, attempt_no, received_at)
         VALUES ('att-bad-status', 'corr-2', 'caller-a', 'glm-5', 'channel1', 'identity-a', 'seat', 'sess-1', 'done', 1, now())`
      )
    ).rejects.toMatchObject({ code: '23514' });
    // attempt_no 必须为正
    await expect(
      admin.query(
        `INSERT INTO seat_ledger.attempts
           (attempt_id, correlation_id, caller_id, model, channel, identity_id, scope, internal_session_id, attempt_no, received_at)
         VALUES ('att-bad-no', 'corr-3', 'caller-a', 'glm-5', 'channel1', 'identity-a', 'seat', 'sess-1', 0, now())`
      )
    ).rejects.toMatchObject({ code: '23514' });
    // query_count 只允许 1 或 NULL
    await expect(
      admin.query(
        `INSERT INTO seat_ledger.attempts
           (attempt_id, correlation_id, caller_id, model, channel, identity_id, scope, internal_session_id, query_count, attempt_no, received_at)
         VALUES ('att-bad-qc', 'corr-4', 'caller-a', 'glm-5', 'channel1', 'identity-a', 'seat', 'sess-1', 2, 1, now())`
      )
    ).rejects.toMatchObject({ code: '23514' });
    // 默认 status 是 started
    const row = await admin.query<{ status: string }>(
      `SELECT status FROM seat_ledger.attempts WHERE attempt_id = 'att-ok'`
    );
    expect(row.rows[0]?.status).toBe('started');
  });

  it('rejects duplicate (correlation_id, attempt_no) across different attempt_id', async () => {
    await runMigrations(databaseUrl);
    // 同一请求同一尝试序号只允许一行：Task 5 结束事件 upsert 的唯一性支柱
    const insert = (attemptId: string, attemptNo: number) =>
      admin.query(
        `INSERT INTO seat_ledger.attempts
           (attempt_id, correlation_id, caller_id, model, channel, identity_id, scope, internal_session_id, attempt_no, received_at)
         VALUES ($1, 'corr-dup', 'caller-a', 'glm-5', 'channel2', 'identity-a', 'seat', 'sess-1', $2, now())`,
        [attemptId, attemptNo]
      );
    await insert('att-dup-1', 1);
    await expect(insert('att-dup-2', 1)).rejects.toMatchObject({ code: '23505' });
    // 同一 correlation_id 的第 2 次尝试放行
    await insert('att-dup-3', 2);
  });

  it('keys usage tables by (identity_id, ledger_kind, window_start, model) and restricts ledger_kind', async () => {
    await runMigrations(databaseUrl);
    const insert = (table: string, kind: string) =>
      admin.query(
        `INSERT INTO seat_ledger.${table} (identity_id, ledger_kind, window_start, model)
         VALUES ('identity-a', $1, '2026-12-22T00:00:00Z', 'glm-5')`,
        [kind]
      );
    // daily 表接受 daily 与 functional，拒绝 weekly
    await insert('identity_usage_daily', 'daily');
    await insert('identity_usage_daily', 'functional');
    await expect(insert('identity_usage_daily', 'weekly')).rejects.toMatchObject({ code: '23514' });
    // weekly 表只接受 weekly
    await insert('identity_usage_weekly', 'weekly');
    await expect(insert('identity_usage_weekly', 'daily')).rejects.toMatchObject({ code: '23514' });
    // 主键去重：同键重复插入报唯一冲突
    await expect(insert('identity_usage_daily', 'daily')).rejects.toMatchObject({ code: '23505' });
    // 计数与 token 列默认 0
    const row = await admin.query<{ attempts_count: string; total_tokens: string }>(
      `SELECT attempts_count::text AS attempts_count, total_tokens::text AS total_tokens
       FROM seat_ledger.identity_usage_daily WHERE identity_id = 'identity-a' AND ledger_kind = 'daily'`
    );
    expect(row.rows[0]?.attempts_count).toBe('0');
    expect(row.rows[0]?.total_tokens).toBe('0');
  });

  it('uniquely keys usage_snapshots by (identity_id, ledger_kind, collected_at)', async () => {
    await runMigrations(databaseUrl);
    const insert = () =>
      admin.query(
        `INSERT INTO seat_ledger.usage_snapshots (identity_id, scope, ledger_kind, bucket_type, payload, collected_at)
         VALUES ('identity-a', 'seat', 'daily', 'time_bucket', '{"raw": true}'::jsonb, '2026-12-22T08:00:00Z')`
      );
    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
    // ledger_kind 越界
    await expect(
      admin.query(
        `INSERT INTO seat_ledger.usage_snapshots (identity_id, scope, ledger_kind, bucket_type, payload, collected_at)
         VALUES ('identity-a', 'seat', 'monthly', 'time_bucket', '{"raw": true}'::jsonb, '2026-12-22T09:00:00Z')`
      )
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('restricts reconciliation_reports to the two report types and three statuses', async () => {
    await runMigrations(databaseUrl);
    const insert = (reportType: string, status: string) =>
      admin.query(
        `INSERT INTO seat_ledger.reconciliation_reports (report_type, window_start, window_end, status)
         VALUES ($1, '2026-12-22T00:00:00Z', '2026-12-22T01:00:00Z', $2)`,
        [reportType, status]
      );
    await insert('quota_diff', 'flagged');
    await insert('aggregate_check', 'aggregate_only');
    await expect(insert('identity_check', 'ok')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('quota_diff', 'pending')).rejects.toMatchObject({ code: '23514' });
    // threshold_pct 默认 5
    const row = await admin.query<{ threshold_pct: string }>(
      `SELECT threshold_pct::text AS threshold_pct FROM seat_ledger.reconciliation_reports WHERE report_type = 'quota_diff' LIMIT 1`
    );
    expect(row.rows[0]?.threshold_pct).toBe('5');
  });

  it('creates the required indexes including the started-only partial index', async () => {
    await runMigrations(databaseUrl);
    const indexes = await admin.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'seat_ledger' AND tablename = 'attempts'`
    );
    const defs = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect(defs.get('attempts_caller_id_finished_at_idx')).toContain('USING btree (caller_id, finished_at)');
    expect(defs.get('attempts_identity_id_finished_at_idx')).toContain('USING btree (identity_id, finished_at)');
    expect(defs.get('attempts_model_finished_at_idx')).toContain('USING btree (model, finished_at)');
    const partial = defs.get('attempts_started_idx');
    expect(partial, 'partial index 存在').toBeDefined();
    expect(partial).toContain("status = 'started'");
    expect(partial).toContain('WHERE');
  });

  it('creates the reconciliation window index', async () => {
    await runMigrations(databaseUrl);
    const indexes = await admin.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'seat_ledger' AND tablename = 'reconciliation_reports'`
    );
    const defs = new Map(indexes.rows.map((row) => [row.indexname, row.indexdef]));
    expect(defs.get('reconciliation_reports_window_idx')).toContain('USING btree (window_start, channel, model)');
  });
});
