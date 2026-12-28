/**
 * 台账 HTTP writer 指标同步（complete-ledger-pipeline tasks 2.6）。
 *
 * writer 计数是进程内累计值，本模块把它差值映射进进程内 Metrics 快照
 * （agy-shell 的自定义 counter/gauge 实现，无 prom-client 依赖），
 * /internal/metrics 渲染前调用一次，seat-agent 聚合层经快照透传。
 *
 * 五个指标名与 contracts METRIC_CATALOG 及 assistant-adapter 侧完全同名同义
 * （创建时逐名过 metricNameSchema，未登记名启动即失败——快照实现自身只校验
 * 形态不校验登记，这里补齐登记约束）：
 * - jupiter_ledger_writer_pending（gauge，覆盖写队列深度快照）；
 * - jupiter_ledger_writer_dropped_total / dead_letter_total /
 *   send_failures_total / close_remaining_total（counter，按差值累加）。
 *
 * counter 差值经 N 次 counter() 调用累加（Metrics 接口无 add 语义，差值即
 * 调用次数；每次抓取差值都很小）。last 基线在同步后更新，重复调用幂等。
 */

import { metricNameSchema } from '@jupiter/contracts';
import type { WriterCounters } from '@jupiter/ledger-client';

import type { Metrics } from './metrics.js';

/** writer 指标数据源最小面（LedgerEventWriter 满足；测试可注入快照替身）。 */
export interface LedgerWriterMetricsSource {
  getCounters(): WriterCounters;
  readonly pending: number;
}

/** 五个 writer 指标名（与 contracts METRIC_CATALOG、assistant-adapter 侧一致）。 */
export const LEDGER_WRITER_METRIC_NAMES = {
  pending: 'jupiter_ledger_writer_pending',
  dropped: 'jupiter_ledger_writer_dropped_total',
  deadLetter: 'jupiter_ledger_writer_dead_letter_total',
  sendFailures: 'jupiter_ledger_writer_send_failures_total',
  closeRemaining: 'jupiter_ledger_writer_close_remaining_total',
} as const;

/** 差值累加进 counter：Metrics.counter 每次调用 +1，delta 即调用次数。 */
function bumpCounter(metrics: Metrics, name: string, delta: number): void {
  for (let i = 0; i < Math.max(delta, 0); i += 1) {
    metrics.counter(name);
  }
}

/** 创建 /internal/metrics 渲染前调用的同步闭包；创建时逐名校验登记。 */
export function createLedgerWriterMetricsSync(
  metrics: Metrics,
  source: LedgerWriterMetricsSource,
): () => void {
  for (const name of Object.values(LEDGER_WRITER_METRIC_NAMES)) {
    metricNameSchema.parse(name);
  }

  let last: WriterCounters = {
    writeSuccess: 0,
    writeFailure: 0,
    writeDropped: 0,
    writeDeadLetter: 0,
    writeRejected: 0,
    writeCloseRemaining: 0,
    retries: 0,
  };

  return () => {
    const snapshot = source.getCounters();
    // 计数单调不减；max(0) 兜底替换 writer 实例等理论回退场景，不产生负差值。
    const delta = (current: number, previous: number): number => Math.max(current - previous, 0);
    bumpCounter(metrics, LEDGER_WRITER_METRIC_NAMES.dropped, delta(snapshot.writeDropped, last.writeDropped));
    bumpCounter(metrics, LEDGER_WRITER_METRIC_NAMES.deadLetter, delta(snapshot.writeDeadLetter, last.writeDeadLetter));
    bumpCounter(metrics, LEDGER_WRITER_METRIC_NAMES.sendFailures, delta(snapshot.writeFailure, last.writeFailure));
    bumpCounter(metrics, LEDGER_WRITER_METRIC_NAMES.closeRemaining, delta(snapshot.writeCloseRemaining, last.writeCloseRemaining));
    // pending 是快照语义（非累计）：覆盖写最近一次观测值。
    metrics.gauge(LEDGER_WRITER_METRIC_NAMES.pending, undefined, source.pending);
    last = snapshot;
  };
}
