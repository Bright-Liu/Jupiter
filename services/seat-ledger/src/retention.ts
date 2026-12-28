/**
 * 保留期清理作业（tasks 3.6 / design.md D11，#44）。
 *
 * 模式对齐 HungScanner（定时器 unref、start/stop 幂等、防重入、单轮失败只进
 * onError），按两个保留期配置分批删除过期行：
 * - retentionDays（LEDGER_RETENTION_DAYS，attempts 流水，缺省 180；0 关闭）；
 * - aggregateRetentionDays（LEDGER_AGGREGATE_RETENTION_DAYS，聚合表/snapshots/
 *   reports，缺省 400；0 关闭该类清理）。
 *
 * 删除按 ctid 分批（每批限量，循环至无命中，带轮数上限防长事务与失控循环），
 * 谓词用各表自身的时间列（attempts 用 received_at，窗口类表用 window_start）；
 * usage_snapshots 的 window_start 可空行永不删除（无窗口归属，交由人工处置）。
 * dry-run（LEDGER_RETENTION_DRY_RUN=true）只统计将删行数不执行 DELETE，首次
 * 现场启用前先 dry-run（tasks 3.6 验证注记）。
 *
 * 每轮经 onScan 交付逐表摘要（表名/批数/行数，无任何行内容），server 接线到
 * jupiter_ledger_retention_deleted_total{table} 指标与脱敏日志。
 */

import type { Pool } from 'pg';

/** attempts 流水的删除谓词：received_at 早于截止时刻。 */
const ATTEMPTS_TABLE = { table: 'attempts', predicate: 'received_at < $1::timestamptz' } as const;

/** 聚合侧各表的删除谓词：window_start 早于截止时刻（reports 的 window_start 非空）。 */
const AGGREGATE_TABLES = [
  { table: 'identity_usage_daily', predicate: 'window_start < $1::timestamptz' },
  { table: 'identity_usage_weekly', predicate: 'window_start < $1::timestamptz' },
  { table: 'usage_snapshots', predicate: 'window_start IS NOT NULL AND window_start < $1::timestamptz' },
  { table: 'reconciliation_reports', predicate: 'window_start < $1::timestamptz' },
] as const;

export interface RetentionTableSummary {
  table: string;
  /** 本轮实际删除（dry-run 为统计到）的行数。 */
  deleted: number;
  /** 执行的批次循环数。 */
  batches: number;
  /** dry-run 只统计不删除。 */
  dryRun: boolean;
}

export interface RetentionScanOptions {
  /** 单批删除行数上限，缺省 1000（design.md D11：每批 1000–5000）。 */
  batchSize?: number;
  /** 单轮批循环的轮数上限（防失控循环）；到上限即停并在摘要体现。 */
  maxBatchesPerTable?: number;
  /** 扫描基准时刻，缺省 new Date()；测试可注入固定时刻。 */
  now?: Date;
}

export interface RetentionScannerOptions {
  /** attempts 流水保留天数；0 关闭流水清理。 */
  retentionDays: number;
  /** 聚合表/快照/报告保留天数；0 关闭该类清理。 */
  aggregateRetentionDays: number;
  /** 清理周期毫秒，缺省 3600000（1 小时；不暴露环境变量，测试注入短周期）。 */
  intervalMs?: number;
  /** 单批删除行数，缺省 1000。 */
  batchSize?: number;
  /** dry-run：只统计将删行数，不执行 DELETE。缺省 false。 */
  dryRun?: boolean;
  /** 单轮结束回调：收到逐表摘要（只含表名/批数/行数）。 */
  onScan: (summaries: RetentionTableSummary[]) => void;
  /** 清理失败回调（含查询异常），用于打日志；缺省静默吞掉。 */
  onError?: (error: unknown) => void;
}

const DEFAULT_INTERVAL_MS = 3_600_000;
const DEFAULT_BATCH_SIZE = 1_000;
const DEFAULT_MAX_BATCHES = 10_000;

/** 单批删除：ctid 子查询限量，短事务不长时间持锁。 */
function batchDeleteSql(table: string, predicate: string): string {
  return `DELETE FROM ${table} WHERE ctid IN (
  SELECT ctid FROM ${table} WHERE ${predicate} LIMIT $2::int
)`;
}

/** dry-run 统计：同谓词限量计数，不写库。 */
function dryRunCountSql(table: string, predicate: string): string {
  return `SELECT count(*)::bigint AS total FROM (
  SELECT 1 FROM ${table} WHERE ${predicate} LIMIT $2::int
) AS would_delete`;
}

/**
 * 清理一张表：分批循环至无命中（dry-run 时单批统计即止——计数上限即 batchSize，
 * 「还有多少待删」交给下一轮周期性统计）。只读/删除行数据，绝不触碰表结构。
 */
async function cleanOneTable(
  pool: Pool,
  table: string,
  predicate: string,
  cutoff: Date,
  options: Required<Pick<RetentionScanOptions, 'batchSize' | 'maxBatchesPerTable'>> & { dryRun: boolean }
): Promise<RetentionTableSummary> {
  let deleted = 0;
  let batches = 0;
  // dry-run 只需一批统计（本轮报 batchSize 内的待删量，不追求全量计数）
  const maxBatches = options.dryRun ? 1 : options.maxBatchesPerTable;
  while (batches < maxBatches) {
    batches += 1;
    if (options.dryRun) {
      const result = await pool.query(dryRunCountSql(table, predicate), [cutoff, options.batchSize]);
      const total = Number((result.rows[0] as { total?: string } | undefined)?.total ?? 0);
      deleted += total;
      break;
    }
    const result = await pool.query(batchDeleteSql(table, predicate), [cutoff, options.batchSize]);
    const affected = result.rowCount ?? 0;
    deleted += affected;
    if (affected < options.batchSize) break; // 本批不满：已无更多命中行
  }
  return { table, deleted, batches, dryRun: options.dryRun };
}

/**
 * 执行一轮保留期清理（tasks 3.6）：attempts 按流水保留期、聚合侧按聚合保留期，
 * 各自 0 值关闭对应类目。失败抛给调用方（scanOnce 兜进 onError）。
 */
export async function runRetentionSweep(
  pool: Pool,
  options: RetentionScannerOptions,
  scanOptions: RetentionScanOptions = {}
): Promise<RetentionTableSummary[]> {
  const now = scanOptions.now ?? new Date();
  const batchSize = scanOptions.batchSize ?? options.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxBatchesPerTable = scanOptions.maxBatchesPerTable ?? DEFAULT_MAX_BATCHES;
  const dryRun = options.dryRun ?? false;
  const summaries: RetentionTableSummary[] = [];

  if (options.retentionDays > 0) {
    const cutoff = new Date(now.getTime() - options.retentionDays * 24 * 3600 * 1000);
    summaries.push(
      await cleanOneTable(pool, ATTEMPTS_TABLE.table, ATTEMPTS_TABLE.predicate, cutoff, {
        batchSize,
        maxBatchesPerTable,
        dryRun,
      })
    );
  }

  if (options.aggregateRetentionDays > 0) {
    const cutoff = new Date(now.getTime() - options.aggregateRetentionDays * 24 * 3600 * 1000);
    for (const target of AGGREGATE_TABLES) {
      summaries.push(
        await cleanOneTable(pool, target.table, target.predicate, cutoff, {
          batchSize,
          maxBatchesPerTable,
          dryRun,
        })
      );
    }
  }

  return summaries;
}

/**
 * 保留期定时清理器：start 后按 intervalMs 周期执行 runRetentionSweep，每轮把
 * 逐表摘要交给 onScan。清理进行中跳过下一个 tick（防重入）；单轮失败只进
 * onError，不影响后续轮次。定时器 unref，不阻止进程退出。
 */
export class RetentionScanner {
  private readonly pool: Pool;
  private readonly options: RetentionScannerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;

  constructor(pool: Pool, options: RetentionScannerOptions) {
    this.pool = pool;
    this.options = options;
  }

  /** 启动定时清理；重复 start 幂等（已有定时器时不新建）。 */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.options.intervalMs ?? DEFAULT_INTERVAL_MS);
    // 清理是后台职责，不阻止进程自然退出。
    this.timer.unref?.();
  }

  /** 停止定时清理；进行中的一轮自行收尾（其 onScan 仍会触发）。 */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 单轮清理：防重入；查询异常吞掉交给 onError，永不抛出。 */
  private async sweepOnce(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    let summaries: RetentionTableSummary[];
    try {
      summaries = await runRetentionSweep(this.pool, this.options);
    } catch (error) {
      this.options.onError?.(error);
      return;
    } finally {
      this.sweeping = false;
    }
    // onScan 在异常边界之外调用：清理器只兜底清理查询的失败，
    // 回调自身抛出的错误不归本类吞掉，避免静默丢失。
    this.options.onScan(summaries);
  }
}
