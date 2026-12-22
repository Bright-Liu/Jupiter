import type { Pool } from 'pg';
import { createLedgerPool } from '@jupiter/ledger-client';
import { LEDGER_SCHEMA, listMigrationFileNames, MIGRATIONS_TABLE } from './migrate.js';

/**
 * 连接层：台账库连接池、迁移状态检查与优雅关闭（tasks 1.3）。
 *
 * 隔离规则（design.md D1）：台账只访问 seat_ledger，绝不读写 seat_control 与
 * New API 在 public 的表。连接池由 @jupiter/ledger-client 的 createLedgerPool
 * 提供，每个物理连接在进入连接池之前都执行 `SET search_path TO seat_ledger`
 * （pg-pool 会等 onConnect 钩子完成才把连接交给查询，无竞态）。
 */

export interface LedgerDbConfig {
  /** 连接串，例如 postgres://postgres:postgres@localhost:5433/seat_ledger */
  databaseUrl: string;
}

export interface MigrationStatus {
  /** 记账表中已登记的迁移名（按名称排序）。 */
  applied: string[];
  /** 磁盘上存在但记账表未登记、尚未应用的迁移名。 */
  pending: string[];
}

/**
 * 创建台账连接池并完成一次连通性验证。
 * search_path 由包内 onConnect 在每个新连接上固定，业务查询无需再写 schema 前缀。
 */
export async function createDb(config: LedgerDbConfig): Promise<Pool> {
  const pool = createLedgerPool(config.databaseUrl);
  // 立即建立第一条连接：验证数据库可达，同时让 onConnect 的 search_path 设置生效。
  await pool.query('SELECT 1');
  return pool;
}

/**
 * 读取当前迁移状态：对比磁盘上的迁移文件与 seat_ledger.pgmigrations 记账表。
 * SQL 显式带 schema 限定名（task 10 遗留接线）：不再依赖连接级 search_path，
 * 连接串指向别的库或 search_path 被改时也不误读他处同名表。
 * 记账表不存在（全新数据库）时视为没有任何已应用迁移。
 * 服务启动可用 pending 非空来判断数据库尚未迁移。
 */
export async function getMigrationStatus(pool: Pool): Promise<MigrationStatus> {
  const files = await listMigrationFileNames();
  let applied: string[];
  try {
    const result = await pool.query<{ name: string }>(
      `SELECT name FROM ${LEDGER_SCHEMA}.${MIGRATIONS_TABLE} ORDER BY name`
    );
    applied = result.rows.map((row) => row.name);
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    applied = [];
  }
  const appliedSet = new Set(applied);
  return {
    applied,
    pending: files.filter((name) => !appliedSet.has(name)),
  };
}

/** 优雅关闭：等待所有在途查询结束、关闭全部空闲连接。 */
export async function closeDb(pool: Pool): Promise<void> {
  await pool.end();
}

/**
 * 就绪语义：SELECT 1 成功且没有待应用迁移。数据库不可达或尚未迁移都返回 false。
 * HTTP 接线在 src/routes/health.ts 的 GET /health/ready（task 10）。
 */
export async function checkReady(pool: Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    const status = await getMigrationStatus(pool);
    return status.pending.length === 0;
  } catch {
    return false;
  }
}

/** pg 错误的 42P01 = undefined_table（表不存在）。 */
function isUndefinedTableError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '42P01'
  );
}
