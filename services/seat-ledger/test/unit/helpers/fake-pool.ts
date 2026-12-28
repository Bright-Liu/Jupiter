/**
 * 单测共用 fake pool（complete-ledger-pipeline tasks 4.5 / design.md D13）。
 *
 * ingest 路由经 pg-sink 的 persistEventBatch 使用 pool.connect() 拿事务 client；
 * fake client 记录每条 SQL 与参数供断言（ON CONFLICT 幂等片段、BEGIN/COMMIT
 * 顺序、start 先于 finish、ROLLBACK 尝试），可选按 SQL 片段注入失败模拟 PG 故障。
 */

import type { Pool } from 'pg';

export interface ExecutedQuery {
  sql: string;
  params?: unknown[];
}

export interface FakePoolControls {
  /** 让包含该片段的 SQL 抛错（模拟 PG 故障，如 'INSERT INTO attempts'）。 */
  failOnSql?: string;
}

export interface FakePool {
  pool: Pool;
  executed: ExecutedQuery[];
  connectCount: number;
  released: boolean;
  rollbackAttempted: () => boolean;
}

export function createFakePool(controls: FakePoolControls = {}): FakePool {
  const executed: ExecutedQuery[] = [];
  let connectCount = 0;
  let released = false;
  let rollbackAttempted = false;

  const client = {
    query: async (sql: string, params?: unknown[]) => {
      executed.push({ sql, params });
      if (controls.failOnSql !== undefined && sql.includes(controls.failOnSql)) {
        throw new Error('simulated pg failure');
      }
      return { rowCount: 1, rows: [] };
    },
    release: () => {
      released = true;
    },
    on: () => {},
  };

  const pool = {
    connect: async () => {
      connectCount += 1;
      return client;
    },
    query: async () => ({ rowCount: 0, rows: [] }),
    on: () => {},
  } as unknown as Pool;

  return {
    pool,
    executed,
    get connectCount() {
      return connectCount;
    },
    get released() {
      return released;
    },
    rollbackAttempted: () => rollbackAttempted,
  };
}

/** 记录 ROLLBACK 尝试的增强版：failOnSql 注入失败时同时标记 rollback。 */
export function createFakePoolWithRollbackTracking(controls: FakePoolControls = {}): FakePool & { rollbackAttempted: () => boolean } {
  const base = createFakePool(controls);
  let rollbackSeen = false;
  // 包装 connect 返回的 client：在 SQL 记录层观察 ROLLBACK。
  const originalConnect = base.pool.connect.bind(base.pool);
  (base.pool as { connect: () => Promise<unknown> }).connect = async () => {
    const client = (await originalConnect()) as { query: (sql: string, params?: unknown[]) => Promise<unknown> };
    const originalQuery = client.query.bind(client);
    (client as { query: (sql: string, params?: unknown[]) => Promise<unknown> }).query = async (
      sql: string,
      params?: unknown[],
    ) => {
      if (sql.includes('ROLLBACK')) rollbackSeen = true;
      return originalQuery(sql, params);
    };
    return client;
  };
  return { ...base, rollbackAttempted: () => rollbackSeen };
}

/**
 * 查询路由用记录池：直接记录 pool.query 的 SQL 与参数（不建事务），
 * 固定返回 setRows 注入的行集。列表路由的两次查询（数据页 + count）共用
 * 同一行集：count 查询只取 rows[0].total，缺该键时按 0 处理，不影响断言。
 */
export interface RecordingPool {
  pool: Pool;
  queries: ExecutedQuery[];
  setRows: (rows: unknown[]) => void;
}

export function createRecordingPool(initialRows: unknown[] = []): RecordingPool {
  const queries: ExecutedQuery[] = [];
  let rows = initialRows;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return { rowCount: rows.length, rows };
    },
    on: () => {},
  } as unknown as Pool;
  return {
    pool,
    queries,
    setRows: (next: unknown[]) => {
      rows = next;
    },
  };
}
