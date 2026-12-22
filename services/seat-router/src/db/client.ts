import { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { listMigrationFileNames, MIGRATIONS_TABLE } from './migrate.js';

/**
 * 仓库依赖的最小查询面：Pool 与事务里的 PoolClient 都满足该结构。
 * 服务层据此用同一个事务客户端构造仓库实例，把业务行与审计行放进同一个事务。
 */
export type QueryRunner = Pick<Pool, 'query'>;

/**
 * 连接层：平台连接池固定 search_path 到 seat_control，附带迁移状态检查与优雅关闭。
 *
 * 隔离规则（design.md §2）：平台只访问 seat_control，绝不读写 New API 在 public 的表。
 * 每个物理连接在进入连接池之前都执行 `SET search_path TO seat_control`（pg Pool 的
 * onConnect 钩子，pg-pool 会等钩子完成后才把连接交给查询，无竞态）。
 */

const SEARCH_PATH_SQL = 'SET search_path TO seat_control';

export interface MigrationStatus {
  /** 记账表中已登记的迁移名（按名称排序）。 */
  applied: string[];
  /** 磁盘上存在但记账表未登记、尚未应用的迁移名。 */
  pending: string[];
}

/**
 * 创建平台连接池并完成一次连通性验证。
 * search_path 由 onConnect 在每个新连接上固定，业务查询无需再写 schema 前缀。
 */
export async function createDb(config: Pick<AppConfig, 'databaseUrl'>): Promise<Pool> {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    onConnect: (client) => client.query(SEARCH_PATH_SQL),
  });
  // 立即建立第一条连接：验证数据库可达，同时让 onConnect 的 search_path 设置生效。
  await pool.query('SELECT 1');
  return pool;
}

/**
 * 读取当前迁移状态：对比磁盘上的迁移文件与 seat_control.pgmigrations 记账表。
 * 记账表不存在（全新数据库）时视为没有任何已应用迁移。
 * 服务启动可用 pending 非空来判断数据库尚未迁移。
 */
export async function getMigrationStatus(pool: Pool): Promise<MigrationStatus> {
  const files = await listMigrationFileNames();
  let applied: string[];
  try {
    const result = await pool.query<{ name: string }>(`SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY name`);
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

/** pg 错误的 42P01 = undefined_table（表不存在）。 */
function isUndefinedTableError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '42P01'
  );
}
