/**
 * 台账批量写入客户端（tasks 2.2、2.3）。
 *
 * 职责：把事件产生方（agy-runtime、assistant-adapter 等）的 start/end 事件
 * 缓冲进有界队列，按批交由 pg-sink 的 persistEventBatch 在单事务里 upsert 进
 * seat_ledger.attempts，并在同一事务内、COMMIT 之前调用聚合重算注入。
 *
 * 可靠性边界（design.md D2）：响应已开始后台账故障不得中断模型流——
 * startAttempt/completeAttempt 只入队、同步返回、绝不触库；flush 失败按
 * baseBackoffMs * 2^n（上限 5s）指数退避重试，批次原样放回队头；重试预算
 * 耗尽（超过 maxRetries）按队列策略牺牲一项（优先最旧 end）并计丢弃数。
 * 退避等待期抑制间隔触发的 flush，避免间隔与重试计时器级联出尝试风暴。
 *
 * 导出面拆分（complete-ledger-pipeline tasks 2.1 / design.md Risks 2）：PG
 * 事务写入与 SQL 构造在 pg-sink.ts（服务端持久化面，ingest 路由复用），
 * 本文件只保留队列/退避/关停的客户端编排；事务数据类型经此处再导出兼容
 * 既有导入（aggregate.ts、hung.ts、test）。
 */

import type { Pool } from 'pg';

import type { LedgerEvent } from '@jupiter/contracts';

import { buildStartRecord, validateEndEvent, type StartAttemptInput, type StartRecord } from './events.js';
import { persistEventBatch, type AggregateRecomputer } from './pg-sink.js';
import { recomputeAggregates } from './aggregate.js';
import { BoundedQueue, type QueueItem } from './queue.js';

export type { AffectedKey, AggregateRecomputer, TransactionRunner } from './pg-sink.js';
export { buildEndInsert, buildStartInsert, deriveAffectedKeys, persistEventBatch } from './pg-sink.js';

export interface LedgerClientOptions {
  /** 队列容量，默认 10000（design.md D2 有界队列）。 */
  capacity?: number;
  /** 单批最多写入的行数，默认 100。 */
  batchSize?: number;
  /** 自动 flush 间隔毫秒，默认 200；设 0 关闭定时 flush（仍可手动 flush）。 */
  flushIntervalMs?: number;
  /** 重试预算：超过后按策略丢弃，默认 5。 */
  maxRetries?: number;
  /** 首次重试等待毫秒，按 2^n 增长，默认 100。 */
  baseBackoffMs?: number;
  /** 事件被丢弃（队列溢出或重试预算耗尽）时回调，kind 为被牺牲项的类型。 */
  onDropped?: (kind: 'start' | 'end') => void;
  /** 写入失败回调（含退避重试与 close 尽力 flush 的失败），用于打日志。 */
  onError?: (error: unknown) => void;
  /** 聚合重算注入点；缺省用 aggregate 模块的真身（DELETE+INSERT...SELECT 重算）。 */
  recomputeAggregates?: AggregateRecomputer;
}

export interface LedgerCounters {
  writeSuccess: number;
  writeFailure: number;
  writeDropped: number;
  hungAttempts: number;
}

/** 退避上限：无论指数多大，重试等待不超过 5 秒（design.md D2）。 */
const MAX_BACKOFF_MS = 5_000;

const DEFAULTS = {
  capacity: 10_000,
  batchSize: 100,
  flushIntervalMs: 200,
  maxRetries: 5,
  baseBackoffMs: 100,
} as const;

export class LedgerClient {
  private readonly pool: Pool;
  private readonly options: LedgerClientOptions;
  /** 聚合重算实现：注入优先，缺省用 aggregate 真身（事务内 DELETE+重算）。 */
  private readonly recompute: AggregateRecomputer;
  private readonly queue: BoundedQueue;
  private readonly counters: LedgerCounters = {
    writeSuccess: 0,
    writeFailure: 0,
    writeDropped: 0,
    hungAttempts: 0,
  };

  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private processing = false;
  private retries = 0;
  private closed = false;

  constructor(pool: Pool, options: LedgerClientOptions = {}) {
    this.pool = pool;
    this.options = options;
    this.recompute = options.recomputeAggregates ?? recomputeAggregates;
    this.queue = new BoundedQueue(options.capacity ?? DEFAULTS.capacity);
    // pg Pool 的空闲 client 可能发 'error' 事件；只转交 onError，不打断调用方。
    this.pool.on('error', (error: Error) => {
      this.options.onError?.(error);
    });
    if ((options.flushIntervalMs ?? DEFAULTS.flushIntervalMs) > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, options.flushIntervalMs ?? DEFAULTS.flushIntervalMs);
      // 不阻止进程自然退出：定时 flush 是后台职责。
      this.timer.unref?.();
    }
  }

  /**
   * 登记一次上游尝试的开始：生成 attempt_id、入队 start 记录、同步返回。
   * 调用方拿到返回的 StartRecord 后，把 attempt_id 带进结束事件。
   * 输入非法（如 correlation_id 不合法）抛 LedgerValidationError。
   */
  startAttempt(input: StartAttemptInput): StartRecord {
    const record = buildStartRecord(input);
    this.enqueue({ kind: 'start', record });
    return record;
  }

  /**
   * 登记一次上游尝试的结束：按 contracts ledgerEventSchema 校验（非法抛
   * LedgerValidationError、不进队列），合法则入队等待批量 upsert。
   * 同一 attempt_id 的结束事件重复投递由 upsert 幂等吸收（tasks 2.3）。
   */
  completeAttempt(event: unknown): void {
    const parsed = validateEndEvent(event);
    this.enqueue({ kind: 'end', record: parsed });
  }

  /**
   * 立即尝试写出一批。处理中或退避等待时直接返回（防并发与退避期轰炸）；
   * 队列为空是 no-op。失败时批次放回队头并安排退避重试。永不抛错。
   */
  async flush(): Promise<void> {
    if (this.closed || this.processing || this.retryTimer !== null) return;
    const batch = this.queue.drain(this.options.batchSize ?? DEFAULTS.batchSize);
    if (batch.length === 0) return;
    this.processing = true;
    let failed = false;
    try {
      await persistEventBatch(this.pool, batch, { recomputeAggregates: this.recompute });
      this.counters.writeSuccess += batch.length;
      this.retries = 0;
    } catch (error) {
      failed = true;
      this.counters.writeFailure += 1;
      this.options.onError?.(error);
      this.queue.restore(batch);
    } finally {
      this.processing = false;
    }
    if (failed) this.afterWriteFailure();
  }

  /** 当前计数快照。hungAttempts 由悬挂扫描（tasks 2.4）经 recordHungAttempts 递增。 */
  getCounters(): LedgerCounters {
    return { ...this.counters };
  }

  /** 悬挂扫描结果回填（tasks 2.4 与服务端指标接线用）。 */
  recordHungAttempts(count: number): void {
    this.counters.hungAttempts = count;
  }

  /** 停定时器、尽力 flush 一次（失败不抛、不再安排重试）、保留计数。 */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.processing) return; // 在途批次自行收尾；尽力语义不等待、不叠加事务
    const batch = this.queue.drain(this.options.batchSize ?? DEFAULTS.batchSize);
    if (batch.length === 0) return;
    try {
      await persistEventBatch(this.pool, batch, { recomputeAggregates: this.recompute });
      this.counters.writeSuccess += batch.length;
    } catch (error) {
      this.counters.writeFailure += 1;
      this.options.onError?.(error);
    }
  }

  /** 入队：溢出驱逐经 onEvicted 计丢弃数并回调。push 本身永不抛错。 */
  private enqueue(item: QueueItem): void {
    this.queue.push(item, (evicted) => {
      this.counters.writeDropped += 1;
      this.options.onDropped?.(evicted.kind);
    });
  }

  /** 写失败后：递增重试计数；超预算按策略牺牲一项并重置计数；安排下一次重试。 */
  private afterWriteFailure(): void {
    if (this.closed) return;
    this.retries += 1;
    if (this.retries > (this.options.maxRetries ?? DEFAULTS.maxRetries)) {
      this.dropOldestQueued();
      this.retries = 0;
    }
    if (this.queue.size === 0) return;
    // 预算内第 n 次失败后等 base * 2^(n-1)；牺牲重置后从头退避（等 base）。
    const exponent = Math.max(this.retries, 1) - 1;
    const delay = Math.min((this.options.baseBackoffMs ?? DEFAULTS.baseBackoffMs) * 2 ** exponent, MAX_BACKOFF_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delay);
    // 与 interval 一致：退避重试是后台职责，不阻止进程自然退出。
    this.retryTimer.unref?.();
  }

  /** 重试预算耗尽：从队头优先牺牲最旧 end 项（全是 start 时牺牲最旧 start）。 */
  private dropOldestQueued(): void {
    const items = this.queue.drain(this.queue.size);
    if (items.length === 0) return;
    const firstEndIndex = items.findIndex((candidate) => candidate.kind === 'end');
    const evictIndex = firstEndIndex === -1 ? 0 : firstEndIndex;
    const [evicted] = items.splice(evictIndex, 1);
    this.queue.restore(items);
    if (evicted !== undefined) {
      this.counters.writeDropped += 1;
      this.options.onDropped?.(evicted.kind);
    }
  }
}
