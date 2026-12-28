/**
 * 保留期清理单测（tasks 3.6 / design.md D11）。
 *
 * fake pool 记录 SQL 并按调用次序回放 rowCount，不依赖真实 PostgreSQL：
 * - 表清单：两侧保留期全开时 5 张表（attempts + 聚合侧 4 张），各自 0 值关闭；
 * - 批次循环：满批继续、不满批即停，删除数与批数正确；
 * - dry-run：只执行 count 统计，不出现 DELETE；
 * - RetentionScanner：start/stop 生命周期、onScan 交付摘要、失败进 onError；
 * - 指标：incRetentionDeleted 按 table label 进 /metrics 文本，0 不产生计数。
 * 真实删除行数与锁影响 DEFERRED-九江（tasks 3.6 / 5.6）。
 */

import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import { createLedgerMetrics } from '../../src/metrics.js';
import {
  RetentionScanner,
  runRetentionSweep,
  type RetentionTableSummary,
} from '../../src/retention.js';

/** 记录 SQL 并按次序回放 rowCount 的 fake pool（超出队列后恒为 0）。 */
function makeFakeSweepPool(rowCounts: number[] = []) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  let call = 0;
  const pool = {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      const rowCount = rowCounts[call] ?? 0;
      call += 1;
      return { rowCount, rows: [] };
    },
    on: () => {},
  } as unknown as Pool;
  return { pool, queries };
}

const BASE_OPTIONS = { retentionDays: 180, aggregateRetentionDays: 400 };

describe('runRetentionSweep 表清单与关闭语义', () => {
  it('两侧保留期全开：attempts + 聚合侧 4 张表各清理一次', async () => {
    const { pool, queries } = makeFakeSweepPool();

    const summaries = await runRetentionSweep(pool, BASE_OPTIONS);

    expect(summaries.map((s) => s.table)).toEqual([
      'attempts',
      'identity_usage_daily',
      'identity_usage_weekly',
      'usage_snapshots',
      'reconciliation_reports',
    ]);
    expect(queries).toHaveLength(5);
    expect(queries.every((q) => q.sql.includes('DELETE FROM'))).toBe(true);
    // attempts 用 received_at 截止，聚合侧用 window_start
    expect(queries[0]!.sql).toContain('received_at < $1::timestamptz');
    expect(queries[1]!.sql).toContain('window_start < $1::timestamptz');
  });

  it('attempts 保留 0：关闭流水清理，只清聚合侧', async () => {
    const { pool, queries } = makeFakeSweepPool();

    const summaries = await runRetentionSweep(pool, { retentionDays: 0, aggregateRetentionDays: 400 });

    expect(summaries.map((s) => s.table)).not.toContain('attempts');
    expect(queries.every((q) => !q.sql.includes('FROM attempts '))).toBe(true);
    expect(queries).toHaveLength(4);
  });

  it('聚合保留 0：关闭聚合侧清理，只清 attempts', async () => {
    const { pool, queries } = makeFakeSweepPool();

    const summaries = await runRetentionSweep(pool, { retentionDays: 180, aggregateRetentionDays: 0 });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.table).toBe('attempts');
    expect(queries).toHaveLength(1);
  });

  it('两侧都为 0：不执行任何查询', async () => {
    const { pool, queries } = makeFakeSweepPool();

    const summaries = await runRetentionSweep(pool, { retentionDays: 0, aggregateRetentionDays: 0 });

    expect(summaries).toEqual([]);
    expect(queries).toHaveLength(0);
  });
});

describe('runRetentionSweep 批次循环', () => {
  it('满批继续、不满批即停：删除数与批数正确', async () => {
    // 第 1、2 批各满 1000 行，第 3 批 300 行（< batchSize）停止
    const { pool, queries } = makeFakeSweepPool([1000, 1000, 300]);

    const summaries = await runRetentionSweep(
      pool,
      { retentionDays: 180, aggregateRetentionDays: 0 },
      { batchSize: 1000 }
    );

    expect(summaries[0]).toEqual({ table: 'attempts', deleted: 2300, batches: 3, dryRun: false });
    expect(queries).toHaveLength(3);
    // 每批的 LIMIT 都取 batchSize
    for (const q of queries) {
      expect(q.params?.[1]).toBe(1000);
    }
  });

  it('单批不满即单批：rowCount < batchSize 时一次收尾', async () => {
    const { pool } = makeFakeSweepPool([42]);

    const summaries = await runRetentionSweep(
      pool,
      { retentionDays: 180, aggregateRetentionDays: 0 },
      { batchSize: 1000 }
    );

    expect(summaries[0]!.deleted).toBe(42);
    expect(summaries[0]!.batches).toBe(1);
  });
});

describe('runRetentionSweep dry-run', () => {
  it('只统计不删除：SQL 是 count 子查询且不出现 DELETE', async () => {
    // dry-run 的 count 查询走 rows（total 字符串）而非 rowCount
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return { rowCount: 0, rows: [{ total: '7' }] };
      },
      on: () => {},
    } as unknown as Pool;

    const summaries = await runRetentionSweep(
      pool,
      { retentionDays: 180, aggregateRetentionDays: 400, dryRun: true }
    );

    expect(queries.every((q) => !q.sql.includes('DELETE FROM'))).toBe(true);
    expect(queries.every((q) => q.sql.includes('count(*)::bigint'))).toBe(true);
    // 每表一批统计，统计值进 deleted 供日志与指标侧区分 dryRun
    expect(summaries).toHaveLength(5);
    expect(summaries.every((s) => s.deleted === 7 && s.dryRun === true)).toBe(true);
  });
});

describe('RetentionScanner 生命周期', () => {
  it('start 后按周期执行、onScan 收摘要；stop 后不再触发', async () => {
    vi.useFakeTimers();
    try {
      const { pool, queries } = makeFakeSweepPool([0]);
      const onScan = vi.fn();
      const scanner = new RetentionScanner(pool, {
        ...BASE_OPTIONS,
        intervalMs: 10,
        onScan,
      });
      scanner.start();

      await vi.advanceTimersByTimeAsync(10);
      expect(onScan).toHaveBeenCalledTimes(1);
      expect(queries.length).toBeGreaterThan(0);

      scanner.stop();
      await vi.advanceTimersByTimeAsync(100);
      expect(onScan).toHaveBeenCalledTimes(1); // stop 后不再有新轮次
    } finally {
      vi.useRealTimers();
    }
  });

  it('重复 start 幂等：同一时刻只有一轮清理在跑', async () => {
    vi.useFakeTimers();
    try {
      const { pool } = makeFakeSweepPool([0]);
      const onScan = vi.fn();
      const scanner = new RetentionScanner(pool, { ...BASE_OPTIONS, intervalMs: 10, onScan });
      scanner.start();
      scanner.start();

      await vi.advanceTimersByTimeAsync(10);
      expect(onScan).toHaveBeenCalledTimes(1);
      scanner.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('查询失败进 onError，不抛出、不进 onScan', async () => {
    const pool = {
      query: async () => {
        throw new Error('simulated pg failure');
      },
      on: () => {},
    } as unknown as Pool;
    const onScan = vi.fn();
    const onError = vi.fn();
    const scanner = new RetentionScanner(pool, { ...BASE_OPTIONS, intervalMs: 10, onScan, onError });
    scanner.start();

    // 直接驱动一次单轮（不依赖定时器）：失败必须被吞掉
    await (scanner as unknown as { sweepOnce: () => Promise<void> }).sweepOnce();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onScan).not.toHaveBeenCalled();
    scanner.stop();
  });
});

describe('保留期指标', () => {
  it('incRetentionDeleted 按 table label 累计进 /metrics 文本', async () => {
    const metrics = createLedgerMetrics();
    metrics.incRetentionDeleted('attempts', 5);
    metrics.incRetentionDeleted('attempts', 2);
    metrics.incRetentionDeleted('usage_snapshots', 1);

    const text = await metrics.render();
    expect(text).toContain('jupiter_ledger_retention_deleted_total');
    expect(text).toContain('{table="attempts"} 7');
    expect(text).toContain('{table="usage_snapshots"} 1');
  });

  it('0 计数不产生指标行', async () => {
    const metrics = createLedgerMetrics();
    metrics.incRetentionDeleted('attempts', 0);
    // prom-client 仍会输出 HELP/TYPE 头，但不带任何非零样本
    const text = await metrics.render();
    expect(text).not.toMatch(/jupiter_ledger_retention_deleted_total\{.*\}\s+\d/);
  });

  it('摘要类型收口：dry-run 标记随摘要透传（server 侧据此跳过指标）', () => {
    const summary: RetentionTableSummary = { table: 'attempts', deleted: 3, batches: 1, dryRun: true };
    expect(summary.dryRun).toBe(true);
  });
});
