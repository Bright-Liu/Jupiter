/**
 * 台账 HTTP writer 指标（complete-ledger-pipeline tasks 2.6/4.4）。
 *
 * 五个指标名全部登记在 contracts METRIC_CATALOG（与 seat-ledger 服务端指标、
 * agy-shell 快照指标三方同名同义）：
 * - jupiter_ledger_writer_pending（gauge）：writer 队列待发送事件数；
 * - jupiter_ledger_writer_dropped_total（counter）：队列溢出/重试预算耗尽被牺牲；
 * - jupiter_ledger_writer_dead_letter_total（counter）：入队前校验失败的坏记录；
 * - jupiter_ledger_writer_send_failures_total（counter）：发送失败批次数；
 * - jupiter_ledger_writer_close_remaining_total（counter）：关停排空剩余数。
 *
 * 同步纪律（与 seat-ledger 的 syncFromClient 同构）：writer 计数是进程内累计值，
 * /metrics 渲染前由 sync() 按「上次同步快照 → 当前快照」差值累加进 Prometheus
 * counter（writer 保持无指标依赖）；pending 是快照语义，覆盖写。sync 幂等：
 * 差值取过即更新基线，同一次抓取内重复调用不会重复累计。
 *
 * 无标签裁决：writer 是进程级单例，队列深度与失败数不属于任何 caller_id；
 * 接入方维度 MUST 带 caller_id 的约定只约束按接入方拆分的指标（contracts 头注释）。
 */

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';
import type { WriterCounters } from '@jupiter/ledger-client';
import { Counter, Gauge, type Registry } from 'prom-client';

/** writer 指标数据源最小面（LedgerEventWriter 满足；测试可注入快照替身）。 */
export interface LedgerWriterMetricsSource {
  getCounters(): WriterCounters;
  readonly pending: number;
}

/**
 * 取登记指标的 help 文案；名称未登记时启动即失败（与 server/metrics.ts 的
 * registeredHelp 同纪律：未登记名不通过契约校验，漂移启动即暴露）。
 */
function registeredHelp(name: string): string {
  metricNameSchema.parse(name);
  const definition = findMetricDefinition(name);
  if (definition === undefined) {
    throw new Error(`指标 ${name} 未登记在 METRIC_CATALOG，拒绝创建`);
  }
  return definition.description;
}

/** writer 计数零基线（WriterCounters 全字段清零）。 */
function zeroCounters(): WriterCounters {
  return {
    writeSuccess: 0,
    writeFailure: 0,
    writeDropped: 0,
    writeDeadLetter: 0,
    writeRejected: 0,
    writeCloseRemaining: 0,
    retries: 0,
  };
}

/**
 * 在注册表上创建五个 writer 指标，返回 /metrics 渲染前调用的同步闭包。
 * 计数器首次同步（含零差值）即建立序列，抓取面上五个名字恒可见。
 */
export function createLedgerWriterMetrics(
  registry: Registry,
  source: LedgerWriterMetricsSource,
): () => void {
  const pending = new Gauge({
    name: 'jupiter_ledger_writer_pending',
    help: registeredHelp('jupiter_ledger_writer_pending'),
    registers: [registry],
  });
  const dropped = new Counter({
    name: 'jupiter_ledger_writer_dropped_total',
    help: registeredHelp('jupiter_ledger_writer_dropped_total'),
    registers: [registry],
  });
  const deadLetter = new Counter({
    name: 'jupiter_ledger_writer_dead_letter_total',
    help: registeredHelp('jupiter_ledger_writer_dead_letter_total'),
    registers: [registry],
  });
  const sendFailures = new Counter({
    name: 'jupiter_ledger_writer_send_failures_total',
    help: registeredHelp('jupiter_ledger_writer_send_failures_total'),
    registers: [registry],
  });
  const closeRemaining = new Counter({
    name: 'jupiter_ledger_writer_close_remaining_total',
    help: registeredHelp('jupiter_ledger_writer_close_remaining_total'),
    registers: [registry],
  });

  let last = zeroCounters();
  return () => {
    const snapshot = source.getCounters();
    // 计数单调不减；max(0) 兜底替换 writer 实例等理论回退场景，不产生负值。
    const delta = (current: number, previous: number): number => Math.max(current - previous, 0);
    dropped.inc(delta(snapshot.writeDropped, last.writeDropped));
    deadLetter.inc(delta(snapshot.writeDeadLetter, last.writeDeadLetter));
    sendFailures.inc(delta(snapshot.writeFailure, last.writeFailure));
    closeRemaining.inc(delta(snapshot.writeCloseRemaining, last.writeCloseRemaining));
    // pending 是快照语义（非累计）：覆盖写最近一次观测值。
    pending.set(source.pending);
    last = snapshot;
  };
}
