/**
 * 台账 HTTP writer 指标同步单测（complete-ledger-pipeline tasks 2.6）。
 *
 * 快照替身驱动同步闭包，断言：
 * - 差值映射：counter 按「上次同步快照 → 当前快照」差值累加，重复同步幂等；
 * - pending 覆盖写：gauge 是快照语义，不随计数累计；
 * - 未装配 writer 的降级路径由 server.ts 条件式保证（syncLedgerWriterMetrics
 *   为 null），本文件只覆盖同步闭包本体。
 */

import { describe, expect, it } from 'vitest';

import { createMetrics } from '../../src/metrics.ts';
import {
  LEDGER_WRITER_METRIC_NAMES,
  createLedgerWriterMetricsSync,
  type LedgerWriterMetricsSource,
} from '../../src/ledger-writer-metrics.ts';
import type { WriterCounters } from '@jupiter/ledger-client';

function countersOf(overrides: Partial<WriterCounters> = {}): WriterCounters {
  return {
    writeSuccess: 0,
    writeFailure: 0,
    writeDropped: 0,
    writeDeadLetter: 0,
    writeRejected: 0,
    writeCloseRemaining: 0,
    retries: 0,
    ...overrides,
  };
}

/** 快照替身：计数与队列深度都可改写。 */
function makeSource(initial: WriterCounters, initialPending = 0) {
  let snapshot = { ...initial };
  let pending = initialPending;
  const source: LedgerWriterMetricsSource = {
    getCounters: () => ({ ...snapshot }),
    get pending() {
      return pending;
    },
  };
  return {
    source,
    set(next: WriterCounters) {
      snapshot = { ...next };
    },
    setPending(value: number) {
      pending = value;
    },
  };
}

function counterValue(
  metrics: ReturnType<typeof createMetrics>,
  name: string,
): number {
  return metrics.snapshot().find((m) => m.name === name && m.type === 'counter')?.value ?? 0;
}

function gaugeValue(metrics: ReturnType<typeof createMetrics>, name: string): number {
  return metrics.snapshot().find((m) => m.name === name && m.type === 'gauge')?.value ?? 0;
}

describe('createLedgerWriterMetricsSync', () => {
  it('差值映射进 counter，重复同步幂等', () => {
    const metrics = createMetrics();
    const { source, set } = makeSource(countersOf({ writeFailure: 2, writeDropped: 1 }));
    const sync = createLedgerWriterMetricsSync(metrics, source);

    sync();
    sync(); // 快照未变：不重复累计
    expect(counterValue(metrics, LEDGER_WRITER_METRIC_NAMES.sendFailures)).toBe(2);
    expect(counterValue(metrics, LEDGER_WRITER_METRIC_NAMES.dropped)).toBe(1);

    set(countersOf({ writeFailure: 5, writeDropped: 1, writeDeadLetter: 3, writeCloseRemaining: 7 }));
    sync();
    expect(counterValue(metrics, LEDGER_WRITER_METRIC_NAMES.sendFailures)).toBe(5);
    expect(counterValue(metrics, LEDGER_WRITER_METRIC_NAMES.deadLetter)).toBe(3);
    expect(counterValue(metrics, LEDGER_WRITER_METRIC_NAMES.closeRemaining)).toBe(7);
    expect(counterValue(metrics, LEDGER_WRITER_METRIC_NAMES.dropped)).toBe(1);
  });

  it('pending 覆盖写为 gauge 快照，不随计数累计', () => {
    const metrics = createMetrics();
    const { source, set, setPending } = makeSource(countersOf(), 3);
    const sync = createLedgerWriterMetricsSync(metrics, source);

    sync();
    expect(gaugeValue(metrics, LEDGER_WRITER_METRIC_NAMES.pending)).toBe(3);

    set(countersOf({ writeSuccess: 4 }));
    setPending(9);
    sync();
    expect(gaugeValue(metrics, LEDGER_WRITER_METRIC_NAMES.pending)).toBe(9);
    expect(counterValue(metrics, LEDGER_WRITER_METRIC_NAMES.sendFailures)).toBe(0);
  });
});
