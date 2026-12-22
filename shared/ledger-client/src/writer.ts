/**
 * 台账批量写入客户端（tasks 2.2、2.3）。
 *
 * 职责：把事件产生方（agy-runtime、assistant-adapter 等）的 start/end 事件
 * 缓冲进有界队列，按批在单事务里 upsert 进 seat_ledger.attempts，并在同一
 * 事务内、COMMIT 之前调用聚合重算注入（真身在 tasks 3.1 的 aggregate 模块）。
 *
 * 可靠性边界（design.md D2）：响应已开始后台账故障不得中断模型流——
 * startAttempt/completeAttempt 只入队、同步返回、绝不触库；flush 失败按
 * baseBackoffMs * 2^n（上限 5s）指数退避重试，批次原样放回队头；重试预算
 * 耗尽（超过 maxRetries）按队列策略牺牲一项（优先最旧 end）并计丢弃数。
 * 退避等待期抑制间隔触发的 flush，避免间隔与重试计时器级联出尝试风暴。
 */

import type { Pool } from 'pg';

import type { LedgerEvent } from '@jupiter/contracts';

import { deriveLedgerKind, recomputeAggregates, windowStartFor } from './aggregate.js';
import { buildStartRecord, validateEndEvent, type StartAttemptInput, type StartRecord } from './events.js';
import { BoundedQueue, type QueueItem } from './queue.js';

/** 聚合重算的受影响分组键：与聚合表主键维度一致。 */
export interface AffectedKey {
  identity_id: string;
  ledger_kind: string;
  /** ISO 8601 的窗口起点（UTC）。 */
  window_start: string;
  model: string;
}

/** 事务内单条查询的最小结果面：rowCount 供写入方判断，rows 供用量查询读取。 */
export interface TransactionQueryResult {
  rowCount: number | null;
  rows: unknown[];
}

/** 事务内查询面：PoolClient 与 fake client 都满足该结构。 */
export interface TransactionRunner {
  query: (sql: string, params?: unknown[]) => Promise<TransactionQueryResult>;
}

/** 聚合重算注入：在写入事务内、COMMIT 之前执行（Task 7 提供真身）。 */
export type AggregateRecomputer = (runner: TransactionRunner, keys: AffectedKey[]) => Promise<void>;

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
  /** 已挂过 error 监听的借出连接（pg Pool 复用同一 client 对象，防监听累积）。 */
  private readonly errorHookedClients = new WeakSet<object>();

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
      await this.writeBatch(batch);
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
      await this.writeBatch(batch);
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

  /**
   * 单事务写一批：BEGIN → start/end 各一条多 VALUES INSERT → 聚合重算注入
   * → COMMIT；任何一步失败 ROLLBACK 后把异常抛给调用方计数与重试。
   */
  private async writeBatch(batch: QueueItem[]): Promise<void> {
    const client = (await this.pool.connect()) as PoolClientLike;
    // 借出期间连接被对端杀掉时 pg 会在 client 上发 'error'：吞掉即可，
    // 在途查询已以异常收场，错误经 flush 的 catch 进入计数与退避。
    // 每个连接对象只挂一次（pg 会复用连接对象，重复挂会让监听无上限累积）。
    if (!this.errorHookedClients.has(client)) {
      client.on('error', () => {});
      this.errorHookedClients.add(client);
    }
    try {
      await client.query('BEGIN');
      const starts = batch.filter((item) => item.kind === 'start').map((item) => item.record as StartRecord);
      const ends = batch.filter((item) => item.kind === 'end').map((item) => item.record as LedgerEvent);
      if (starts.length > 0) {
        const { sql, params } = buildStartInsert(starts);
        await client.query(sql, params);
      }
      if (ends.length > 0) {
        const { sql, params } = buildEndInsert(ends);
        await client.query(sql, params);
      }
      const keys = deriveAffectedKeys(batch);
      if (keys.length > 0) {
        await this.recompute(client, keys);
      }
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 回滚失败不再掩盖原始异常：连接即将随 release 归还/销毁。
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

/** 事务 client 的最小结构面（真实 PoolClient 与 fake client 都满足）。 */
interface PoolClientLike extends TransactionRunner {
  release: () => void;
  /** 监听连接意外终止（如数据库被杀）；避免 pg client error 无人接管变成 uncaught。 */
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

/** start 记录 → 单条多 VALUES INSERT（重复开始幂等：命中 attempt_id 什么都不做）。 */
function buildStartInsert(records: StartRecord[]): { sql: string; params: unknown[] } {
  const columns = [
    'attempt_id',
    'correlation_id',
    'new_api_request_id',
    'caller_id',
    'model',
    'channel',
    'identity_id',
    'scope',
    'pod',
    'slot',
    'internal_session_id',
    'status',
    'switched_identity',
    'attempt_no',
    'received_at',
    'started_at',
    'window_reset_at',
  ] as const;
  const values: string[] = [];
  const params: unknown[] = [];
  records.forEach((record, index) => {
    const base = index * columns.length;
    values.push(`(${columns.map((_, i) => `$${base + i + 1}`).join(', ')})`);
    params.push(
      record.attempt_id,
      record.correlation_id,
      record.new_api_request_id ?? null,
      record.caller_id,
      record.model,
      record.channel,
      record.identity_id,
      record.scope,
      record.pod,
      record.slot,
      record.internal_session_id,
      'started',
      record.switched_identity,
      record.attempt_no,
      record.received_at,
      record.started_at ?? null,
      record.window_reset_at ?? null,
    );
  });
  const sql = `INSERT INTO attempts (${columns.join(', ')}) VALUES ${values.join(', ')} ON CONFLICT (correlation_id, attempt_no) DO NOTHING`;
  return { sql, params };
}

/** 结束事件 → 单条多 VALUES INSERT，唯一仲裁键 (correlation_id, attempt_no)（见 Ruling-10）。 */
function buildEndInsert(events: LedgerEvent[]): { sql: string; params: unknown[] } {
  const columns = [
    'attempt_id',
    'correlation_id',
    'new_api_request_id',
    'caller_id',
    'model',
    'channel',
    'identity_id',
    'scope',
    'pod',
    'slot',
    'internal_session_id',
    'status',
    'error_class',
    'switched_identity',
    'attempt_no',
    'first_chunk_ms',
    'total_ms',
    'query_count',
    'prompt_tokens',
    'candidates_tokens',
    'thoughts_tokens',
    'cached_tokens',
    'total_tokens',
    'quotatype',
    'received_at',
    'started_at',
    'finished_at',
    'window_reset_at',
  ] as const;
  const values: string[] = [];
  const params: unknown[] = [];
  events.forEach((event, index) => {
    const base = index * columns.length;
    values.push(`(${columns.map((_, i) => `$${base + i + 1}`).join(', ')})`);
    const isChannel1 = event.channel === 'channel1';
    params.push(
      event.correlation.attempt_id ?? null,
      event.correlation.correlation_id,
      event.correlation.new_api_request_id ?? null,
      event.correlation.caller_id,
      event.correlation.model,
      event.channel,
      event.seat.identity_id,
      event.seat.scope,
      event.seat.pod,
      event.seat.slot,
      event.seat.internal_session_id,
      event.result.status,
      event.result.error_class,
      event.result.switched_identity,
      event.result.attempt_no,
      event.result.first_chunk_ms,
      event.result.total_ms,
      isChannel1 ? 1 : null,
      isChannel1 ? null : event.usage.prompt_tokens,
      isChannel1 ? null : event.usage.candidates_tokens,
      isChannel1 ? null : event.usage.thoughts_tokens,
      isChannel1 ? null : event.usage.cached_tokens,
      isChannel1 ? null : event.usage.total_tokens,
      isChannel1 ? null : event.usage.quotatype,
      event.time.received_at,
      event.time.started_at,
      event.time.finished_at,
      event.time.window_reset_at,
    );
  });
  const updateColumns = [
    'new_api_request_id',
    'status',
    'error_class',
    'switched_identity',
    'first_chunk_ms',
    'total_ms',
    'query_count',
    'prompt_tokens',
    'candidates_tokens',
    'thoughts_tokens',
    'cached_tokens',
    'total_tokens',
    'quotatype',
    'started_at',
    'finished_at',
    'window_reset_at',
  ];
  const updateSet = updateColumns.map((column) => `${column} = EXCLUDED.${column}`).join(', ');
  const sql =
    `INSERT INTO attempts (${columns.join(', ')}) VALUES ${values.join(', ')} ` +
    `ON CONFLICT (correlation_id, attempt_no) DO UPDATE SET ${updateSet}`;
  return { sql, params };
}

/** 从一批待写事件推导受影响聚合分组（去重后交给注入点）。 */
function deriveAffectedKeys(batch: QueueItem[]): AffectedKey[] {
  const keys = new Map<string, AffectedKey>();
  for (const item of batch) {
    if (item.kind === 'start') {
      const record = item.record as StartRecord;
      const kind = deriveLedgerKind(record.channel, record.model);
      const windowAt = record.started_at ?? record.received_at;
      addKey(keys, {
        identity_id: record.identity_id,
        ledger_kind: kind,
        window_start: windowStartFor(kind === 'functional' ? 'daily' : kind, new Date(windowAt)).toISOString(),
        model: record.model,
      });
      continue;
    }
    const event = item.record as LedgerEvent;
    const kind = deriveLedgerKind(event.channel, event.correlation.model);
    addKey(keys, {
      identity_id: event.seat.identity_id,
      ledger_kind: kind,
      window_start: windowStartFor(kind === 'functional' ? 'daily' : kind, new Date(event.time.finished_at)).toISOString(),
      model: event.correlation.model,
    });
  }
  return [...keys.values()];
}

function addKey(keys: Map<string, AffectedKey>, key: AffectedKey): void {
  keys.set(JSON.stringify(key), key);
}
