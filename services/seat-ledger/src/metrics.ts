/**
 * 台账 Prometheus 指标集（task 10；登记面补齐见 complete-ledger-pipeline 4.4）。
 *
 * 指标名已全部登记进 contracts METRIC_CATALOG（complete-ledger-pipeline tasks
 * 4.4）：构造时逐名过 metricNameSchema，contracts 漂移（名字被移除或改名）时
 * 服务启动即失败。prom-client 版本 ^15.1.3（Ruling-5：registry 无 15.3.2）。
 *
 * 指标语义：
 * - 三个 counter（write_success/write_failures/write_dropped）：累计值。
 *   数据源有二：一是 LedgerClient 计数快照（server.ts 的 syncMetrics 回调经
 *   syncFromClient 差值同步，覆盖历史直写路径）；二是 ingest 路由写入计数
 *   （tasks 2.6：persistEventBatch 成功按 accepted 行数、失败按批次累加，
 *   直写计数不经差值同步）。
 * - hung_attempts：gauge，值 = 最近一次悬挂扫描的当次悬挂数（快照，非累计），
 *   由 server 的 HungScanner onScan 直接写。
 * - query_duration_ms：histogram，label `route`（台账查询路由的处理时长）。
 * - reconciliation_diffs_total：counter，label `report_type`（Task 12 对账累加）。
 * - retention_deleted_total：counter，label `table`（tasks 3.6 保留期清理，
 *   RetentionScanner onScan 逐表累加；dry-run 只统计不删除、不进本计数）。
 * - unclassified_error_class_total：counter（tasks 1.1/2.6）：ingest 落库的
 *   终态事件 error_class 非空但未命中分类词表的计数（词表漂移信号，无标签
 *   ——error_class 是自由字符串，进标签会产生无界序列）。
 */

import { Counter, Gauge, Histogram, Registry } from 'prom-client';

import { metricNameSchema } from '@jupiter/contracts';
import type { LedgerCounters } from '@jupiter/ledger-client';

/** 台账指标的暴露名（/metrics 文本中出现的就是这些名字；已登记 METRIC_CATALOG）。 */
export const LEDGER_METRIC_NAMES = {
  writeSuccessTotal: 'jupiter_ledger_write_success_total',
  writeFailuresTotal: 'jupiter_ledger_write_failures_total',
  writeDroppedTotal: 'jupiter_ledger_write_dropped_total',
  hungAttempts: 'jupiter_ledger_hung_attempts',
  queryDurationMs: 'jupiter_ledger_query_duration_ms',
  reconciliationDiffsTotal: 'jupiter_ledger_reconciliation_diffs_total',
  retentionDeletedTotal: 'jupiter_ledger_retention_deleted_total',
  unclassifiedErrorClassTotal: 'jupiter_ledger_unclassified_error_class_total',
} as const;

/** Prometheus 文本格式（v0.0.4）的 Content-Type。 */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/** syncFromClient 需要的最小客户端面：LedgerClient 满足，测试也可用快照替身。 */
export interface LedgerCountersSource {
  getCounters(): LedgerCounters;
}

/** syncFromClient 里与 counter 对应的三个累计字段快照。 */
interface CounterSnapshot {
  writeSuccess: number;
  writeFailure: number;
  writeDropped: number;
}

/** 台账指标集：一个 registry + 八个指标。每个服务实例一份（测试各自隔离）。 */
export class LedgerMetrics {
  readonly registry: Registry;

  private readonly writeSuccess: Counter;
  private readonly writeFailures: Counter;
  private readonly writeDropped: Counter;
  private readonly hungAttempts: Gauge;
  private readonly queryDuration: Histogram<'route'>;
  private readonly reconciliationDiffs: Counter<'report_type'>;
  private readonly retentionDeleted: Counter<'table'>;
  private readonly unclassifiedErrorClass: Counter;
  /** 每个 counter 数据源上次同步到的累计值，差值才进 Prometheus counter。 */
  private readonly syncedSnapshots = new WeakMap<LedgerCountersSource, CounterSnapshot>();

  constructor() {
    // 登记校验（tasks 4.4）：指标名必须在 contracts METRIC_CATALOG 内，
    // 未登记名（contracts 漂移或私造名）构造即失败。
    for (const name of Object.values(LEDGER_METRIC_NAMES)) {
      metricNameSchema.parse(name);
    }
    this.registry = new Registry();
    this.writeSuccess = new Counter({
      name: LEDGER_METRIC_NAMES.writeSuccessTotal,
      help: 'Total ledger attempt rows successfully written in flush batches',
      registers: [this.registry],
    });
    this.writeFailures = new Counter({
      name: LEDGER_METRIC_NAMES.writeFailuresTotal,
      help: 'Total failed ledger flush attempts (batch retried or dropped afterwards)',
      registers: [this.registry],
    });
    this.writeDropped = new Counter({
      name: LEDGER_METRIC_NAMES.writeDroppedTotal,
      help: 'Total ledger events dropped by queue overflow or retry budget exhaustion',
      registers: [this.registry],
    });
    this.hungAttempts = new Gauge({
      name: LEDGER_METRIC_NAMES.hungAttempts,
      help: 'Hung started attempts found by the latest hung scan (snapshot, not cumulative)',
      registers: [this.registry],
    });
    this.queryDuration = new Histogram({
      name: LEDGER_METRIC_NAMES.queryDurationMs,
      help: 'Duration of ledger query route handling in milliseconds',
      labelNames: ['route'],
      registers: [this.registry],
    });
    this.reconciliationDiffs = new Counter({
      name: LEDGER_METRIC_NAMES.reconciliationDiffsTotal,
      help: 'Total reconciliation report rows with non-zero diff, by report type',
      labelNames: ['report_type'],
      registers: [this.registry],
    });
    this.retentionDeleted = new Counter({
      name: LEDGER_METRIC_NAMES.retentionDeletedTotal,
      help: 'Total rows removed by the retention sweep, by table (dry-run counts are not included)',
      labelNames: ['table'],
      registers: [this.registry],
    });
    this.unclassifiedErrorClass = new Counter({
      name: LEDGER_METRIC_NAMES.unclassifiedErrorClassTotal,
      help: 'Finish events persisted with a non-null error_class outside the classification vocabulary',
      registers: [this.registry],
    });
  }

  /** 写入成功累计（按批行数）。 */
  incWriteSuccess(count: number): void {
    if (count > 0) this.writeSuccess.inc(count);
  }

  /** flush 失败次数累计。 */
  incWriteFailures(count: number): void {
    if (count > 0) this.writeFailures.inc(count);
  }

  /** 丢弃事件数累计。 */
  incWriteDropped(count: number): void {
    if (count > 0) this.writeDropped.inc(count);
  }

  /** 悬挂尝试快照值（每轮扫描覆盖写，不累计）。 */
  setHungAttempts(count: number): void {
    this.hungAttempts.set(count);
  }

  /** 台账查询路由处理时长观测（毫秒）。 */
  observeQueryDuration(route: string, durationMs: number): void {
    this.queryDuration.observe({ route }, durationMs);
  }

  /** 对账差额累计（Task 12 接线）。 */
  incReconciliationDiffs(reportType: string, count: number): void {
    if (count > 0) this.reconciliationDiffs.inc({ report_type: reportType }, count);
  }

  /** 保留期清理删除行数累计（按表；dry-run 统计不进本计数）。 */
  incRetentionDeleted(table: string, count: number): void {
    if (count > 0) this.retentionDeleted.inc({ table }, count);
  }

  /** 词表漂移信号累计：终态事件 error_class 非空但未命中分类词表（ingest 接线）。 */
  incUnclassifiedErrorClass(count: number): void {
    if (count > 0) this.unclassifiedErrorClass.inc(count);
  }

  /**
   * 把 LedgerClient 计数快照同步进三个 counter：按与上次同步值的差值累加，
   * 抓取前调用一次即可让 /metrics 反映最新计数。gauge（hung_attempts）不在
   * 此同步：快照语义由 onScan 直接覆盖写，避免两处来源不一致。
   */
  syncFromClient(source: LedgerCountersSource): void {
    const snapshot = source.getCounters();
    const last =
      this.syncedSnapshots.get(source) ?? { writeSuccess: 0, writeFailure: 0, writeDropped: 0 };
    this.incWriteSuccess(snapshot.writeSuccess - last.writeSuccess);
    this.incWriteFailures(snapshot.writeFailure - last.writeFailure);
    this.incWriteDropped(snapshot.writeDropped - last.writeDropped);
    this.syncedSnapshots.set(source, {
      writeSuccess: snapshot.writeSuccess,
      writeFailure: snapshot.writeFailure,
      writeDropped: snapshot.writeDropped,
    });
  }

  /** 渲染 Prometheus 文本格式。 */
  async render(): Promise<string> {
    return this.registry.metrics();
  }
}

/** 工厂入口：服务与测试各自创建实例，互不串数。 */
export function createLedgerMetrics(): LedgerMetrics {
  return new LedgerMetrics();
}
