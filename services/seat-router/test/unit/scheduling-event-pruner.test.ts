import { Registry } from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SchedulingEventPruner } from '../../src/scheduling/event-pruner.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import { DispatchReliabilityMetrics } from '../../src/scheduling/reliability-metrics.js';

/**
 * 调度事件保留期清理单测（harden-dispatch-state-machine tasks.md 9.2/9.3）：
 * pruneExpiredEvents 用 fake QueryRunner 断言 SQL 形态、参数传递、循环终止与计数；
 * 清理器用假定时器覆盖默认关闭零删除、开启分批删除、repository reject 不杀定时器。
 * 真实 PG 删行与保留边界用例在 test/integration/scheduling-event-repository.test.ts（九江运行）。
 */

const T0 = 1_700_000_000_000;

describe('SchedulingEventRepository.pruneExpiredEvents（tasks.md 9.2）', () => {
  /** fake QueryRunner：记录 (sql, values)，按预置的每批行数序列返回 RETURNING 行。 */
  function makeRunner(batchSizes: number[]) {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    let call = 0;
    const runner = {
      query: vi.fn(async <T extends Record<string, unknown>>(sql: string, values: unknown[]) => {
        queries.push({ sql, values });
        const deleted = batchSizes[Math.min(call, batchSizes.length - 1)] ?? 0;
        call += 1;
        return { rows: Array.from({ length: deleted }, () => ({ event_id: '1' })) as T[] };
      }),
    };
    return { runner, queries, executed: () => call };
  }

  it('SQL 含固定子查询与 LIMIT，cutoff/批次参数按序传递，循环到本批 0 行终止', async () => {
    const { runner, queries } = makeRunner([2, 2, 0]);
    const repo = new SchedulingEventRepository(runner as never);
    const cutoff = new Date(T0);

    const result = await repo.pruneExpiredEvents({ cutoff, batchSize: 2 });

    expect(result).toEqual({ deleted: 4, batches: 3 });
    expect(queries).toHaveLength(3);
    for (const { sql, values } of queries) {
      expect(sql).toContain('DELETE FROM scheduling_events');
      expect(sql).toContain('SELECT event_id FROM scheduling_events WHERE ts < $1 ORDER BY event_id LIMIT $2');
      expect(values).toEqual([cutoff, 2]);
    }
  });

  it('单批删满后继续下一批，部分批即终止（rowsInBatch < batchSize）', async () => {
    const { runner, queries } = makeRunner([2, 1]);
    const repo = new SchedulingEventRepository(runner as never);

    const result = await repo.pruneExpiredEvents({ cutoff: new Date(T0), batchSize: 2 });

    expect(result).toEqual({ deleted: 3, batches: 2 });
    expect(queries).toHaveLength(2);
  });

  it('空结果单轮终止，deleted=0', async () => {
    const { runner } = makeRunner([0]);
    const repo = new SchedulingEventRepository(runner as never);

    const result = await repo.pruneExpiredEvents({ cutoff: new Date(T0), batchSize: 1000 });

    expect(result).toEqual({ deleted: 0, batches: 1 });
  });
});

describe('SchedulingEventPruner（tasks.md 9.3）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makePrunePort() {
    const calls: Array<{ cutoff: Date; batchSize: number }> = [];
    let behavior: 'ok' | 'throw' = 'ok';
    let deletedPerCall = 0;
    return {
      calls,
      setBehavior(mode: 'ok' | 'throw'): void {
        behavior = mode;
      },
      setDeletedPerCall(count: number): void {
        deletedPerCall = count;
      },
      port: {
        async pruneExpiredEvents(input: { cutoff: Date; batchSize: number }) {
          calls.push(input);
          if (behavior === 'throw') throw new Error('pg unavailable');
          return { deleted: deletedPerCall, batches: 1 };
        },
      },
    };
  }

  async function counterValue(registry: Registry, name: string): Promise<number> {
    const metric = registry.getSingleMetric(name);
    if (metric === undefined) return 0;
    const { values } = await metric.get();
    return values.reduce((sum, entry) => sum + entry.value, 0);
  }

  it('周期调用 pruneExpiredEvents，cutoff 按 retentionDays 回推，指标与结构化日志同步', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { port, calls, setDeletedPerCall } = makePrunePort();
    setDeletedPerCall(42);
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const info = vi.fn();
    const pruner = new SchedulingEventPruner({
      events: port,
      retentionDays: 90,
      batchSize: 1000,
      intervalMs: 86_400_000,
      metrics,
      logger: { info, warn: vi.fn() },
    });

    pruner.start();
    await vi.advanceTimersByTimeAsync(86_400_000); // 首拍
    await vi.advanceTimersByTimeAsync(86_400_000); // 次拍

    expect(calls).toHaveLength(2);
    // 每轮 cutoff 按当轮时钟回推：首拍在 T0+interval，次拍再推进一个周期。
    expect(calls[0]?.batchSize).toBe(1000);
    expect(calls[0]?.cutoff.getTime()).toBe(T0 + 86_400_000 - 90 * 86_400_000);
    expect(calls[1]?.batchSize).toBe(1000);
    expect(calls[1]?.cutoff.getTime()).toBe(T0 + 2 * 86_400_000 - 90 * 86_400_000);
    expect(await counterValue(registry, 'jupiter_dispatch_event_prune_total')).toBe(84); // 2 轮 × 42 行
    expect(info).toHaveBeenCalledTimes(2);
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      retentionDays: 90,
      batchSize: 1000,
      deleted: 42,
      batches: 1,
    });
    pruner.stop();
  });

  it('repository reject 不杀定时器：下一轮仍被调用', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { port, calls, setBehavior } = makePrunePort();
    setBehavior('throw');
    const warn = vi.fn();
    const pruner = new SchedulingEventPruner({
      events: port,
      retentionDays: 30,
      batchSize: 100,
      intervalMs: 3_600_000,
      logger: { info: vi.fn(), warn },
    });

    pruner.start();
    await vi.advanceTimersByTimeAsync(3_600_000); // 首拍（失败）
    await vi.advanceTimersByTimeAsync(3_600_000); // 次拍（失败）

    expect(calls).toHaveLength(2); // 失败后定时器仍活着
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ err: expect.any(Error), retentionDays: 30 });
    pruner.stop();
  });

  it('stop 后推进时钟不再调用仓库', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const { port, calls } = makePrunePort();
    const pruner = new SchedulingEventPruner({
      events: port,
      retentionDays: 90,
      batchSize: 1000,
      intervalMs: 1_000,
    });

    pruner.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls.length).toBeGreaterThan(0);
    pruner.stop();
    const callsAtStop = calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.length).toBe(callsAtStop);
  });

  it('默认关闭语义：开关关闭时装配层不构造组件（未 start 即零 DELETE 调用）', () => {
    // SCHEDULING_EVENT_RETENTION_ENABLED=false（默认）时 assembleDispatchStack 不创建
    // SchedulingEventPruner——此处以「构造但不 start」锁定「不 start 绝不产生 DELETE」的
    // 组件契约，配合 config.test.ts 的默认值断言共同守住默认关闭零删除。
    const { port, calls } = makePrunePort();
    new SchedulingEventPruner({
      events: port,
      retentionDays: 90,
      batchSize: 1000,
      intervalMs: 86_400_000,
    });
    expect(calls).toEqual([]);
  });
});
