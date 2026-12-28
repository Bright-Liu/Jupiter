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
