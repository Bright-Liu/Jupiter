import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { closeDb, createDb, getMigrationStatus } from '../../src/db/client.js';
import { listMigrationFileNames, runMigrations } from '../../src/db/migrate.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  type Client,
} from './support.js';

/** 执行真实的 npm script 子进程（如 npm run migrate），让测试直接覆盖 package.json 里的脚本内容。 */
const runNpmScript = promisify(execFile);

/** 平台四张表与 node-pg-migrate 记账表。不允许其中任何一张出现在 public。 */
const PLATFORM_TABLES = ['callers', 'caller_models', 'api_keys', 'admin_audit', 'pgmigrations'] as const;

/** 按 design.md §2 固化的关键列形态（表 → 列 → information_schema.data_type）。 */
const EXPECTED_COLUMN_TYPES: Record<string, Record<string, string>> = {
  callers: {
    caller_id: 'text',
    display_name: 'text',
    owner: 'text',
    status: 'text',
    rpm_limit: 'integer',
    max_concurrency: 'integer',
    allowed_cidrs: 'ARRAY',
    created_at: 'timestamp with time zone',
    updated_at: 'timestamp with time zone',
  },
  caller_models: {
    caller_id: 'text',
    pattern: 'text',
    created_at: 'timestamp with time zone',
  },
  api_keys: {
    key_id: 'uuid',
    caller_id: 'text',
    key_prefix: 'text',
    key_hash: 'character',
    status: 'text',
    expires_at: 'timestamp with time zone',
    last_used_at: 'timestamp with time zone',
    created_at: 'timestamp with time zone',
    revoked_at: 'timestamp with time zone',
  },
  admin_audit: {
    audit_id: 'bigint',
    actor: 'text',
    actor_role: 'text',
    action: 'text',
    caller_id: 'text',
    key_id: 'uuid',
    correlation_id: 'text',
    source_ip: 'text',
    before_data: 'jsonb',
    after_data: 'jsonb',
    created_at: 'timestamp with time zone',
  },
};

/** callers 表的最小合法插入；测试里用它验证 CHECK 约束放行与拦截。显式传 status: null 时插入 NULL。 */
async function insertCaller(
  admin: Client,
  callerId: string,
  overrides: { status?: string | null; rpmLimit?: number; maxConcurrency?: number } = {}
): Promise<void> {
  const status = 'status' in overrides ? overrides.status : 'enabled';
  const rpmLimit = overrides.rpmLimit ?? 10;
  const maxConcurrency = overrides.maxConcurrency ?? 5;
  await admin.query(
    `INSERT INTO seat_control.callers
       (caller_id, display_name, owner, status, rpm_limit, max_concurrency, allowed_cidrs)
     VALUES ($1, $2, $3, $4, $5, $6, '{}'::text[])`,
    [callerId, '显示名', 'platform-team', status ?? null, rpmLimit, maxConcurrency]
  );
}

async function bookkeepingRows(admin: Client): Promise<unknown[]> {
  const result = await admin.query('SELECT id, name, run_on::text AS run_on FROM seat_control.pgmigrations ORDER BY id');
  return result.rows;
}

describe('migrations (seat_control schema)', () => {
  let admin: Client;
  let databaseUrl: string;

  beforeAll(async () => {
    databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    // 清掉历史遗留的 public.pgmigrations（修复前的 migrate 脚本会记账到 public），
    // 否则上一轮运行残留会让本文件的 public 隔离断言误报。
    await admin.query('DROP TABLE IF EXISTS public.pgmigrations');
  });

  afterAll(async () => {
    await admin.end();
  });

  it('reports pending migrations and none applied on an empty platform database', async () => {
    const pool = await createDb({ databaseUrl });
    try {
      const status = await getMigrationStatus(pool);
      expect(status.applied).toEqual([]);
      expect(status.pending.length).toBeGreaterThan(0);
    } finally {
      await closeDb(pool);
    }
  });

  it('migrating an empty database creates the four platform tables and bookkeeping only inside seat_control', async () => {
    const applied = await runMigrations({ databaseUrl });
    expect(applied.length).toBeGreaterThan(0);

    const seatTables = await admin.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'seat_control'`
    );
    const names = seatTables.rows.map((row) => row.table_name);
    for (const table of PLATFORM_TABLES) {
      expect(names).toContain(table);
    }

    // schema 隔离：平台表绝不能落进 public（New API 所在 schema）。
    const publicTables = await admin.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    for (const row of publicTables.rows) {
      expect(PLATFORM_TABLES).not.toContain(row.table_name);
    }
  });

  it('columns match the data model defined in design.md §2', async () => {
    for (const [table, expectedColumns] of Object.entries(EXPECTED_COLUMN_TYPES)) {
      const columns = await admin.query<{ column_name: string; data_type: string }>(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'seat_control' AND table_name = $1`,
        [table]
      );
      const actual = new Map(columns.rows.map((row) => [row.column_name, row.data_type]));
      for (const [column, expectedType] of Object.entries(expectedColumns)) {
        expect(actual.get(column), `${table}.${column}`).toBe(expectedType);
      }
    }
  });

  it('second migrate run is a no-op and leaves the bookkeeping table unchanged', async () => {
    const before = await bookkeepingRows(admin);
    expect(before.length).toBeGreaterThan(0);

    const applied = await runMigrations({ databaseUrl });

    expect(applied).toEqual([]);
    expect(await bookkeepingRows(admin)).toEqual(before);
  });

  it('migration status reports all applied and none pending after migrating', async () => {
    const pool = await createDb({ databaseUrl });
    try {
      const status = await getMigrationStatus(pool);
      expect(status.applied.length).toBeGreaterThan(0);
      expect(status.pending).toEqual([]);
    } finally {
      await closeDb(pool);
    }
  });

  it('every platform pool connection is pinned to search_path = seat_control', async () => {
    const pool = await createDb({ databaseUrl });
    try {
      const searchPath = await pool.query<{ search_path: string }>('SHOW search_path');
      expect(searchPath.rows[0]?.search_path).toBe('seat_control');

      const currentSchema = await pool.query<{ current_schema: string | null }>('SELECT current_schema()');
      expect(currentSchema.rows[0]?.current_schema).toBe('seat_control');

      // 每个新物理连接都执行了 SET：强制池扩容到新连接再验证一次。
      const blockers = await Promise.all(
        Array.from({ length: 12 }, () => pool.query<{ ok: number }>('SELECT 1 AS ok'))
      );
      for (const result of blockers) {
        expect(result.rows[0]?.ok).toBe(1);
      }
      const expanded = await pool.query<{ search_path: string }>('SHOW search_path');
      expect(expanded.rows[0]?.search_path).toBe('seat_control');
    } finally {
      await closeDb(pool);
    }
  });

  it('platform connections cannot resolve New API tables (public.users invisible in a transaction)', async () => {
    const pool = await createDb({ databaseUrl });
    try {
      await pool.query('BEGIN');
      await expect(pool.query('SELECT * FROM users')).rejects.toMatchObject({ code: '42P01' });
      await expect(pool.query('SELECT * FROM public.users')).rejects.toMatchObject({ code: '42P01' });
      await pool.query('COMMIT');
    } catch (error) {
      await pool.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      await closeDb(pool);
    }
  });

  it('enforces the caller_id pattern with a CHECK constraint', async () => {
    await expect(insertCaller(admin, 'Bad_Caller')).rejects.toMatchObject({ code: '23514' });
    await expect(insertCaller(admin, 'ab')).rejects.toMatchObject({ code: '23514' });
    await expect(insertCaller(admin, `-leading-${'a'.repeat(58)}`)).rejects.toMatchObject({ code: '23514' });
    await insertCaller(admin, 'abc');
    await insertCaller(admin, `a${'-'.repeat(62)}z`);
    const count = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM seat_control.callers WHERE caller_id LIKE 'a%'`
    );
    expect(Number(count.rows[0]?.count)).toBe(2);
  });

  it('restricts caller status to enabled or disabled', async () => {
    await expect(insertCaller(admin, 'status-test', { status: 'paused' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertCaller(admin, 'status-test', { status: 'ENABLED' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertCaller(admin, 'status-test', { status: null })).rejects.toMatchObject({ code: '23502' });
  });

  it('requires positive integer limits on callers', async () => {
    await expect(insertCaller(admin, 'limit-test', { rpmLimit: 0 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertCaller(admin, 'limit-test', { rpmLimit: -5 })).rejects.toMatchObject({ code: '23514' });
    await expect(insertCaller(admin, 'limit-test', { maxConcurrency: 0 })).rejects.toMatchObject({ code: '23514' });
  });

  it('keys caller_models rows by (caller_id, pattern) composite primary key', async () => {
    await insertCaller(admin, 'pattern-owner');
    await admin.query(`INSERT INTO seat_control.caller_models (caller_id, pattern) VALUES ('pattern-owner', 'gpt-4o')`);
    await expect(
      admin.query(`INSERT INTO seat_control.caller_models (caller_id, pattern) VALUES ('pattern-owner', 'gpt-4o')`)
    ).rejects.toMatchObject({ code: '23505' });
    await admin.query(`INSERT INTO seat_control.caller_models (caller_id, pattern) VALUES ('pattern-owner', 'gpt-4o*')`);
    const count = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM seat_control.caller_models WHERE caller_id = 'pattern-owner'`
    );
    expect(Number(count.rows[0]?.count)).toBe(2);
  });

  it('cascades caller_models deletes with the caller and rejects unknown callers', async () => {
    await insertCaller(admin, 'cascade-test');
    await admin.query(`INSERT INTO seat_control.caller_models (caller_id, pattern) VALUES ('cascade-test', 'glm-5*')`);
    await expect(
      admin.query(`INSERT INTO seat_control.caller_models (caller_id, pattern) VALUES ('no-such-caller', 'glm-5*')`)
    ).rejects.toMatchObject({ code: '23503' });

    await admin.query(`DELETE FROM seat_control.callers WHERE caller_id = 'cascade-test'`);
    const left = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM seat_control.caller_models WHERE caller_id = 'cascade-test'`
    );
    expect(Number(left.rows[0]?.count)).toBe(0);
  });

  it('rejects api_keys pointing at unknown callers and enforces unique key_hash', async () => {
    const keySql = `INSERT INTO seat_control.api_keys (key_id, caller_id, key_prefix, key_hash)
                    VALUES (gen_random_uuid(), $1, 'sk-seat-demo1', $2)`;
    await expect(admin.query(keySql, ['no-such-caller', 'a'.repeat(64)])).rejects.toMatchObject({ code: '23503' });

    await insertCaller(admin, 'key-owner');
    await admin.query(keySql, ['key-owner', 'b'.repeat(64)]);
    await expect(admin.query(keySql, ['key-owner', 'b'.repeat(64)])).rejects.toMatchObject({ code: '23505' });
  });

  it('restricts api_keys status to active or revoked', async () => {
    await insertCaller(admin, 'key-status-owner');
    await expect(
      admin.query(
        `INSERT INTO seat_control.api_keys (caller_id, key_prefix, key_hash, status)
         VALUES ('key-status-owner', 'sk-seat-demo2', $1, 'paused')`,
        ['c'.repeat(64)]
      )
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('indexes api_keys by (caller_id, status)', async () => {
    const indexes = await admin.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'seat_control' AND tablename = 'api_keys'`
    );
    const index = indexes.rows.find((row) => row.indexname === 'api_keys_caller_id_status_idx');
    expect(index).toBeDefined();
    expect(index?.indexdef).toContain('USING btree (caller_id, status)');
    expect(index?.indexdef).not.toContain('CREATE UNIQUE');
  });

  it('attaches append-only triggers to admin_audit', async () => {
    const triggers = await admin.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger
       WHERE tgrelid = 'seat_control.admin_audit'::regclass AND NOT tgisinternal`
    );
    const names = triggers.rows.map((row) => row.tgname);
    expect(names).toContain('admin_audit_no_update');
    expect(names).toContain('admin_audit_no_delete');
  });

  it('npm run migrate books migrations into seat_control so getMigrationStatus reports no pending', { timeout: 30_000 }, async () => {
    // 回到空平台数据库：本用例验证 CLI 脚本自己把记账表与平台表都建在 seat_control。
    await admin.query('DROP SCHEMA IF EXISTS seat_control CASCADE');
    await admin.query('DROP TABLE IF EXISTS public.pgmigrations');

    // 直接跑 package.json 里的 migrate 脚本（npm run migrate），覆盖真实脚本内容而非复制旗标。
    // 脚本必须带 --migrations-schema seat_control --create-migrations-schema：
    // 旧脚本会记账到 public.pgmigrations，getMigrationStatus 将永远报 pending。
    const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
    await runNpmScript('npm', ['run', 'migrate'], {
      cwd: packageRoot,
      env: { ...process.env, DATABASE_URL: databaseUrl },
    });

    const seatBookkeeping = await admin.query<{ table_schema: string }>(
      `SELECT table_schema FROM information_schema.tables
       WHERE table_schema = 'seat_control' AND table_name = 'pgmigrations'`
    );
    expect(seatBookkeeping.rows).toHaveLength(1);

    const publicBookkeeping = await admin.query<{ table_schema: string }>(
      `SELECT table_schema FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'pgmigrations'`
    );
    expect(publicBookkeeping.rows).toHaveLength(0);

    const pool = await createDb({ databaseUrl });
    try {
      const status = await getMigrationStatus(pool);
      expect(status.applied).toEqual(await listMigrationFileNames());
      expect(status.pending).toEqual([]);
    } finally {
      await closeDb(pool);
    }
  });
});

describe('scheduling_events 索引迁移（真实 PG，harden-dispatch-state-machine 9.1）', () => {
  let adminIdx: Client;
  let databaseUrlIdx: string;
  let poolIdx: Pool;

  beforeAll(async () => {
    databaseUrlIdx = integrationDatabaseUrl();
    adminIdx = await createAdminClient(databaseUrlIdx);
    await dropSeatControlSchema(adminIdx);
    poolIdx = await createDb({ databaseUrl: databaseUrlIdx });
  });

  afterAll(async () => {
    if (poolIdx !== undefined) await closeDb(poolIdx);
    await adminIdx?.end();
  });

  it('迁移成功后 pg_indexes 能查到两个复合索引，列序与 design D6 一致', async () => {
    await runMigrations({ databaseUrl: databaseUrlIdx });

    const { rows } = await poolIdx.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'seat_control' AND tablename = 'scheduling_events'
         AND indexname IN ('idx_scheduling_events_identity_event', 'idx_scheduling_events_kind_event')
       ORDER BY indexname`
    );
    expect(rows).toHaveLength(2);
    const defs = rows.map((row) => row.indexdef).join('\n');
    expect(defs).toContain('(identity_id, event_id)');
    expect(defs).toContain('(kind, event_id)');
  });

  it('重复执行迁移幂等（runMigrations 报告无 pending，CREATE INDEX IF NOT EXISTS 兜底）', async () => {
    const applied = await runMigrations({ databaseUrl: databaseUrlIdx });
    expect(applied).toHaveLength(0);

    const { rows } = await poolIdx.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'seat_control' AND tablename = 'scheduling_events'
         AND indexname IN ('idx_scheduling_events_identity_event', 'idx_scheduling_events_kind_event')`
    );
    expect(rows).toHaveLength(2);
  });
});
