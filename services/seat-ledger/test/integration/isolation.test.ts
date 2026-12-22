import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkReady, closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
// Task 3 的 createLedgerPool 尚未从 @jupiter/ledger-client 出口 re-export（Task 5 补），
// 包 exports 只开放 "."，深层导入会被拒绝，所以这里临时按源码相对路径引入；
// Task 5 重新出口后应改回 '@jupiter/ledger-client'。
import { createLedgerPool } from '../../../../shared/ledger-client/src/db.js';
import {
  createAdminClient,
  dropLedgerSchema,
  integrationDatabaseUrl,
  type Client,
} from './support.js';

/** 执行真实的 docker 命令做故障注入（本容器是本任务专用的 5433 台账库）。 */
const run = promisify(execFile);

const CONTAINER = 'jupiter-ledger-postgres';

/** 等待容器内 PostgreSQL 恢复接受连接（docker start 返回不等于库已就绪）。 */
async function waitForPostgresReady(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await run('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres', '-d', 'seat_ledger'], {
        timeout: 5_000,
      });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`jupiter-ledger-postgres 未在 ${timeoutMs}ms 内恢复就绪: ${String(lastError)}`);
}

/**
 * 隔离边界说明（对半年后的读者）：
 * 本测试容器统一使用 postgres 超级用户连接，超级用户绕过一切 ACL，
 * 因此「显式带 schema 限定名的跨 schema 读」在超级用户下无法用 PostgreSQL 权限拦截。
 * 生产中的最终防线是凭据权限：台账服务使用非超级用户 + REVOKE，或干脆独立数据库。
 * 本测试覆盖的是连接层可控的隔离面：search_path 钉死使不带限定名的表名解析永不落到
 * seat_control，台账迁移与台账库也绝不供给 seat_control，任何显式跨 schema 访问都会响亮报错。
 */
describe('isolation (seat_ledger vs seat_control)', () => {
  let admin: Client;
  let databaseUrl: string;

  beforeAll(async () => {
    databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    // 故障注入期间 postgres 强杀空闲连接会以 'error' 事件异步冒出；
    // 裸 Client 无监听会变成 uncaught exception 打崩 worker。查询失败仍由 await 正常抛出。
    admin.on('error', () => {});
  });

  beforeEach(async () => {
    // 每个用例自带空库前置，单独用 -t 过滤运行也成立
    await admin.query('DROP SCHEMA IF EXISTS seat_control CASCADE');
    await dropLedgerSchema(admin);
  });

  afterAll(async () => {
    await admin.end();
    // 保险：无论用例过滤组合如何，结束时容器必须处于启动状态
    try {
      const state = await run('docker', ['inspect', '-f', '{{.State.Running}}', CONTAINER], {
        timeout: 5_000,
      });
      if (state.stdout.trim() !== 'true') {
        await run('docker', ['start', CONTAINER], { timeout: 30_000 });
        await waitForPostgresReady();
      }
    } catch {
      // 容器不存在等环境问题交由其他用例的失败暴露
    }
  });

  it('ledger migrations never touch a co-located seat_control.callers table', async () => {
    // 模拟生产「与 seat-router 共库」情形：预置一张平台侧假表，再跑台账迁移
    await admin.query('CREATE SCHEMA seat_control');
    await admin.query('CREATE TABLE seat_control.callers (caller_id text PRIMARY KEY)');
    await admin.query("INSERT INTO seat_control.callers VALUES ('decoy')");

    const applied = await runMigrations(databaseUrl);
    expect(applied).toEqual(['20261222120000_init_ledger_schema']);

    // 迁移只在 seat_ledger 动手：seat_control 里仍只有那张假表
    const seatControlTables = await admin.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'seat_control'`
    );
    expect(seatControlTables.rows.map((row) => row.table_name)).toEqual(['callers']);

    const decoyRows = await admin.query<{ count: string }>('SELECT count(*)::text AS count FROM seat_control.callers');
    expect(Number(decoyRows.rows[0]?.count)).toBe(1);

    // 台账连接按不带限定名的名字取表：search_path 钉死 seat_ledger，同名假表不可见
    const pool = createLedgerPool(databaseUrl);
    try {
      await expect(pool.query('SELECT * FROM callers')).rejects.toMatchObject({ code: '42P01' });
    } finally {
      await closeDb(pool);
    }
  });

  it('explicit seat_control.callers access fails loudly in the ledger database', async () => {
    // 台账栈跑完后，库里也不存在 seat_control：台账库不供给平台表
    await runMigrations(databaseUrl);
    const seatControlSchemas = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM information_schema.schemata WHERE schema_name = 'seat_control'`
    );
    expect(Number(seatControlSchemas.rows[0]?.count)).toBe(0);

    const pool = createLedgerPool(databaseUrl);
    try {
      await expect(pool.query('SELECT * FROM seat_control.callers')).rejects.toMatchObject({ code: '42P01' });
    } finally {
      await closeDb(pool);
    }
  });

  it('pins every pool connection created by createDb to search_path = seat_ledger', async () => {
    // 先迁移出 seat_ledger：current_schema() 对不存在的 schema 返回 null，无法反映 search_path
    await runMigrations(databaseUrl);
    const pool = await createDb({ databaseUrl });
    try {
      const searchPath = await pool.query<{ search_path: string }>("SELECT current_setting('search_path') AS search_path");
      expect(searchPath.rows[0]?.search_path).toContain('seat_ledger');

      const currentSchema = await pool.query<{ current_schema: string | null }>('SELECT current_schema()');
      expect(currentSchema.rows[0]?.current_schema).toBe('seat_ledger');

      // 每个新物理连接都执行了 SET：强制池扩容到新连接再验证一次
      await Promise.all(Array.from({ length: 6 }, () => pool.query('SELECT 1 AS ok')));
      const expanded = await pool.query<{ search_path: string }>("SELECT current_setting('search_path') AS search_path");
      expect(expanded.rows[0]?.search_path).toContain('seat_ledger');
    } finally {
      await closeDb(pool);
    }
  });

  it('checkReady flips with database availability across a docker stop/start cycle', { timeout: 90_000 }, async () => {
    // checkReady 语义 = SELECT 1 成功且迁移 pending 为空；HTTP 层接入在 Task 10
    await runMigrations(databaseUrl);
    const pool = await createDb({ databaseUrl });
    // 停库时池内空闲连接报错，pg-pool 会移除它们并向 Pool 冒发 'error'；
    // 无监听同样会变成 uncaught exception。生产侧的连接错误处理策略由 Task 10 接线。
    pool.on('error', () => {});
    try {
      expect(await checkReady(pool)).toBe(true);

      await run('docker', ['stop', CONTAINER], { timeout: 30_000 });
      expect(await checkReady(pool)).toBe(false);

      await run('docker', ['start', CONTAINER], { timeout: 30_000 });
      await waitForPostgresReady();
      expect(await checkReady(pool)).toBe(true);
    } finally {
      await closeDb(pool).catch(() => {});
    }
  });
});
