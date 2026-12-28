/**
 * 台账 HTTP writer 指标单测（complete-ledger-pipeline tasks 2.6）。
 *
 * 快照替身驱动差值同步闭包，断言：
 * - 零计数首次同步后五个登记名全部出现在 /metrics 渲染面（序列恒可见）；
 * - 差值语义：计数器按「上次同步快照 → 当前快照」累加，重复 sync 不重复累计；
 * - pending 是快照语义：覆盖写最近一次观测值，非累计；
 * - 未登记名拒绝创建：指标模块对 METRIC_CATALOG 的依赖由启动即校验兜底
 *   （registeredHelp 内 metricNameSchema.parse，漂移时构造即抛）。
 */

import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';

import type { WriterCounters } from '@jupiter/ledger-client';

import {
  createLedgerWriterMetrics,
  type LedgerWriterMetricsSource,
} from '../../src/server/ledger-writer-metrics.js';

const WRITER_METRIC_NAMES = [
  'jupiter_ledger_writer_pending',
  'jupiter_ledger_writer_dropped_total',
  'jupiter_ledger_writer_dead_letter_total',
  'jupiter_ledger_writer_send_failures_total',
  'jupiter_ledger_writer_close_remaining_total',
] as const;

/** 快照替身：可直接改写内部快照与队列深度，驱动差值同步的各分支。 */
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

async function sampleLine(registry: Registry, name: string): Promise<string> {
  const body = await registry.metrics();
  const line = body
    .split('\n')
    .filter((l) => l.startsWith(`${name} `) || l.startsWith(`${name}{`))
    .map((l) => l.trim())
    .join(' ');
  return line;
}

describe('createLedgerWriterMetrics', () => {
  it('零计数首次同步后五个登记名全部可见且值为 0', async () => {
    const registry = new Registry();
    const { source } = makeSource(countersOf());
    const sync = createLedgerWriterMetrics(registry, source);

    sync();
    const body = await registry.metrics();
    for (const name of WRITER_METRIC_NAMES) {
      expect(body).toContain(name);
    }
    expect(await sampleLine(registry, 'jupiter_ledger_writer_pending')).toContain('0');
  });

  it('差值累计：计数器按快照差值累加，重复 sync 幂等', async () => {
    const registry = new Registry();
    const { source, set } = makeSource(countersOf({ writeFailure: 2, writeDropped: 1 }));
    const sync = createLedgerWriterMetrics(registry, source);

    sync();
    sync(); // 快照未变：重复同步不累计
    expect(await sampleLine(registry, 'jupiter_ledger_writer_send_failures_total')).toContain('2');
    expect(await sampleLine(registry, 'jupiter_ledger_writer_dropped_total')).toContain('1');

    // 计数继续增长：只把增量累加进 Prometheus counter
    set(countersOf({ writeFailure: 5, writeDropped: 1, writeDeadLetter: 3, writeCloseRemaining: 7 }));
    sync();
    expect(await sampleLine(registry, 'jupiter_ledger_writer_send_failures_total')).toContain('5');
    expect(await sampleLine(registry, 'jupiter_ledger_writer_dead_letter_total')).toContain('3');
    expect(await sampleLine(registry, 'jupiter_ledger_writer_close_remaining_total')).toContain('7');
    expect(await sampleLine(registry, 'jupiter_ledger_writer_dropped_total')).toContain('1');
  });

  it('pending 覆盖写：新快照的队列深度替换旧值，不随计数累计', async () => {
    const registry = new Registry();
    const { source, set, setPending } = makeSource(countersOf(), 3);
    const sync = createLedgerWriterMetrics(registry, source);
    sync();
    expect(await sampleLine(registry, 'jupiter_ledger_writer_pending')).toContain('3');

    set(countersOf({ writeSuccess: 4 }));
    setPending(9);
    sync();
    expect(await sampleLine(registry, 'jupiter_ledger_writer_pending')).toContain('9');
    expect(await sampleLine(registry, 'jupiter_ledger_writer_send_failures_total')).toContain('0');
  });
});
