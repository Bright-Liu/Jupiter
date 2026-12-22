/**
 * 悬挂尝试扫描（tasks 2.4）。
 *
 * 语义（add-seat-ledger spec）：悬挂尝试 = status='started' 且 received_at
 * 超过阈值仍无结束事件的行。扫描只读、绝不改 status——不伪造成功结果，
 * 真实结果由后到的 end 事件 upsert 吸收。
 *
 * 查询走 attempts 的 partial index (status='started')：WHERE 同时命中
 * status='started' 与 received_at 条件。间隔计算参数化（$n * interval
 * '1 millisecond'），不拼接 SQL 字符串。
 */

import type { Pool } from 'pg';

import type { TransactionRunner } from './writer.js';

/** 悬挂尝试的查询结果面：供服务层打指标与日志使用。 */
export interface HungAttempt {
  attempt_id: string;
  correlation_id: string;
  caller_id: string;
  identity_id: string;
  channel: string;
  received_at: Date;
}

export interface ScanHungAttemptsOptions {
  /** 超时阈值毫秒：received_at 早于 now - hungTimeoutMs 的 started 行算悬挂。 */
  hungTimeoutMs: number;
  /** 扫描基准时刻，缺省 new Date()；测试可注入回拨。 */
  now?: Date;
  /** 单次最多返回行数，缺省 500。 */
  limit?: number;
}

/** 单次扫描默认返回上限。 */
const DEFAULT_SCAN_LIMIT = 500;

/**
 * 扫描悬挂尝试：status='started' 且 received_at < now - hungTimeoutMs 的行，
 * 按 received_at 升序（最早悬挂优先）。只读，不写任何表。
 * runner 可传 Pool（事务面兼容）或事务内 PoolClient。
 */
export async function scanHungAttempts(
  runner: TransactionRunner,
  options: ScanHungAttemptsOptions,
): Promise<HungAttempt[]> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? DEFAULT_SCAN_LIMIT;
  const { rows } = await runner.query(
    `SELECT attempt_id, correlation_id, caller_id, identity_id, channel, received_at
       FROM attempts
      WHERE status = 'started'
        AND received_at < $1::timestamptz - ($2::bigint * interval '1 millisecond')
      ORDER BY received_at ASC
      LIMIT $3::int`,
    [now, options.hungTimeoutMs, limit],
  );
  return rows as HungAttempt[];
}

export interface HungScannerOptions {
  hungTimeoutMs: number;
  /** 扫描间隔毫秒。 */
  intervalMs: number;
  /** 每轮扫描结束回调：收到当次悬挂结果（快照语义，不做累计去重）。 */
  onScan: (hung: HungAttempt[]) => void;
  /** 扫描失败回调（含查询异常），用于打日志；缺省静默吞掉。 */
  onError?: (error: unknown) => void;
}

/**
 * 悬挂尝试定时扫描器：start 后按 intervalMs 周期执行 scanHungAttempts，
 * 每轮把当次结果交给 onScan。扫描进行中跳过下一个 tick（防重入）；
 * 单轮失败只进 onError，不影响后续轮次。定时器 unref，不阻止进程退出。
 */
export class HungScanner {
  private readonly pool: Pool;
  private readonly options: HungScannerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private scanning = false;

  constructor(pool: Pool, options: HungScannerOptions) {
    this.pool = pool;
    this.options = options;
  }

  /** 启动定时扫描；重复 start 幂等（已有定时器时不新建）。 */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.scanOnce();
    }, this.options.intervalMs);
    // 扫描是后台职责，不阻止进程自然退出。
    this.timer.unref?.();
  }

  /** 停止定时扫描；进行中的一轮自行收尾（其 onScan 仍会触发）。 */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 单轮扫描：防重入；扫描查询异常吞掉交给 onError，永不抛出。 */
  private async scanOnce(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    let hung: HungAttempt[];
    try {
      hung = await scanHungAttempts(this.pool, { hungTimeoutMs: this.options.hungTimeoutMs });
    } catch (error) {
      this.options.onError?.(error);
      return;
    } finally {
      this.scanning = false;
    }
    // onScan 在异常边界之外调用：扫描器只兜底扫描查询的失败，
    // 回调自身抛出的错误不归本类吞掉，避免静默丢失。
    this.options.onScan(hung);
  }
}
