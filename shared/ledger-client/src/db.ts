import { Pool } from 'pg';

/**
 * 连接层：台账库连接池（tasks 2.2 前半）。
 *
 * 本模块只含 schema 常量与连接池工厂，不含任何业务逻辑；批量写入
 * 的编排由后续任务的 LedgerClient 承担。
 *
 * 隔离规则（add-seat-ledger design）：台账写入只访问 seat_ledger schema，
 * 与平台库的 seat_control、New API 在 public 的表互不干扰。每个物理连接
 * 在进入连接池之前都执行 `SET search_path TO seat_ledger`（pg Pool 的
 * onConnect 钩子，pg-pool 会等钩子完成后才把连接交给查询，无竞态）。
 */

/** 台账事件所在的 PostgreSQL schema 名。 */
export const LEDGER_SCHEMA = 'seat_ledger';

const SEARCH_PATH_SQL = `SET search_path TO ${LEDGER_SCHEMA}`;

/**
 * 创建台账写入连接池。
 *
 * search_path 由 onConnect 在每个新连接上固定，批量写入无需再写 schema
 * 前缀。与 seat-router 的 createDb 不同，这里不做建连即验证（SELECT 1）：
 * 连通性验证的时机由调用方决定，池本身保持惰性。
 */
export function createLedgerPool(databaseUrl: string, overrides?: { max?: number }): Pool {
  return new Pool({
    connectionString: databaseUrl,
    // overrides 缺省时传 undefined，pg-pool 会回落到自己的默认连接数。
    max: overrides?.max,
    onConnect: (client) => client.query(SEARCH_PATH_SQL),
  });
}
