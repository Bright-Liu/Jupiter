import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import { Client } from 'pg';

/** 平台专用 schema（design.md §2）：所有平台表都住在这里，绝不读写 New API 的 public 表。 */
export const SEAT_CONTROL_SCHEMA = 'seat_control';

/** node-pg-migrate 记账表，落在 seat_control 内，保持 public 不含任何平台对象。 */
export const MIGRATIONS_TABLE = 'pgmigrations';

/**
 * 迁移目录。相对 src/db/migrate.ts 与 dist/db/migrate.js 都解析到包根下的 migrations/。
 */
const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

/** 迁移文件命名约定：<时间戳>_<名称>.js；目录里的其他文件（如模板）不视为迁移。 */
const MIGRATION_FILE_PATTERN = /^\d+_.+\.js$/;

/**
 * 列出磁盘上的迁移文件名（不含扩展名），与 node-pg-migrate 写入记账表的 name 一致。
 */
export async function listMigrationFileNames(): Promise<string[]> {
  const entries = await readdir(MIGRATIONS_DIR);
  return entries
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .map((name) => name.replace(/\.js$/, ''))
    .sort();
}

export interface RunMigrationsOptions {
  /** 连接串。迁移使用独立连接，结束后立即关闭，不影响调用方的连接池。 */
  databaseUrl: string;
}

/**
 * 对给定数据库执行全部待应用的迁移（幂等：已应用的迁移不会重复执行）。
 * 返回本次实际应用的迁移名；空数组表示此前已是最新。
 */
export async function runMigrations(options: RunMigrationsOptions): Promise<string[]> {
  const client = new Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    const applied = await runner({
      dbClient: client,
      dir: MIGRATIONS_DIR,
      direction: 'up',
      migrationsTable: MIGRATIONS_TABLE,
      migrationsSchema: SEAT_CONTROL_SCHEMA,
      // 空库上 pgmigrations 必须先有 seat_control 才能落位，由 runner 在建记账表之前创建。
      createMigrationsSchema: true,
      // 静默常规输出保持测试与启动日志干净；迁移失败仍会抛出异常。
      log: () => {},
    });
    return applied.map((migration) => migration.name);
  } finally {
    await client.end();
  }
}
