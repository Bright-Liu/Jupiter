/**
 * 台账 HTTP 生产客户端（complete-ledger-pipeline tasks 2.1 客户端面、2.2、2.3 /
 * design.md D1、D4、D5）。
 *
 * 职责：生产进程（assistant-adapter、agy-shell）内的 fire-and-forget 台账
 * 上报端。事件先过 contracts Zod 全字段校验，坏记录走死信出口（计数 +
 * 字段路径回调），绝不入队、不卡队头；好记录进有界队列，按批 POST 到
 * seat-ledger 的 /ledger/v1/attempts/events（Bearer LEDGER_WRITER_TOKEN）。
 *
 * 可靠性边界（design.md D4/D5）：
 * - 台账故障不得中断模型主链路：append* 同步返回、绝不触网；队列满驱逐最旧
 *   end 项（同 BoundedQueue 策略）；发送失败指数退避（base 100ms、上限 5s、
 *   预算 5 次），预算耗尽按策略牺牲一项并计丢弃。
 * - 服务端 rejected[]（批内部分失败）按死信计数，不重试（D4：客户端只对
 *   5xx/网络错误重试）。
 * - close() 有界排空：停定时器 → 等在途批次（至多 closeDrainTimeoutMs）→
 *   循环 drain+POST 至队列空或总时限/最大轮数到 → 剩余计入
 *   writeCloseRemaining 并经 onError 输出剩余数（不含事件内容）。每次 POST
 *   用独立 AbortSignal 超时（httpTimeoutMs），关停不被死连接拖住。
 * - enabled=false 或 endpoint 缺省时空实现（构造期不抛错、不触网），
 *   本地与测试行为退化为纯调用方日志（tasks 2.3 降级路径）。
 *
 * 与 LedgerClient（pg 直写）的关系（design.md Risks 2）：两个导出面各司其职，
 * 本类只走 HTTP，不引入 pg 依赖；seat-ledger 进程内接线在阶段二切换。
 */

import {
  attemptStartItemSchema,
  type LedgerIngestItem,
} from '@jupiter/contracts';

import { buildStartRecord, toFieldPaths, validateEndEvent, LedgerValidationError, type StartAttemptInput, type StartRecord } from './events.js';
import { BoundedQueue, type QueueItem } from './queue.js';
import type { LedgerEvent } from '@jupiter/contracts';

/** writer 计数快照：全部累计值，服务侧指标同步按差值取用。 */
export interface WriterCounters {
  writeSuccess: number;
  writeFailure: number;
  /** 队列溢出 / 重试预算耗尽被牺牲的事件数。 */
  writeDropped: number;
  /** 入队前校验失败被隔离的坏记录数（死信出口，D4）。 */
  writeDeadLetter: number;
  /** 服务端 rejected[] 条数（批内部分失败，不重试）。 */
  writeRejected: number;
  /** close() 排空时限到仍剩余的事件数（design.md D5）。 */
  writeCloseRemaining: number;
  /** 发送失败后的退避重试次数（成功后清零）。 */
  retries: number;
}

/** 坏记录死信交付：字段路径可安全进日志，原始 payload 绝不整体入日志（D4）。 */
export type DeadLetterCallback = (info: { kind: 'start' | 'end'; field_paths: string[] }) => void;

/**
 * ingest 端点返回非 2xx：携带状态码供调用方区分确定性失败（4xx 死信不重试，
 * D4）与可重试失败（5xx 与网络错误退避重试）。评审修复引入——此前所有非 2xx
 * 都是裸 Error，flush 无法分流。
 */
export class LedgerIngestHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`ledger ingest failed with HTTP ${status}`);
    this.name = 'LedgerIngestHttpError';
    this.status = status;
  }
}

export interface LedgerEventWriterOptions {
  /** 台账服务基地址（LEDGER_URL）；ingest 路径固定拼在后面。缺省时 writer 降级为空实现。 */
  endpoint?: string;
  /** 服务间写令牌（LEDGER_WRITER_TOKEN，单数；服务端是复数 LEDGER_WRITER_TOKENS）。 */
  token?: string;
  /** 显式开关（LEDGER_ENABLED）；缺省按 endpoint 是否存在判定。false 时为空实现。 */
  enabled?: boolean;
  /** 队列容量，默认 10000（与 LedgerClient 同界）。 */
  capacity?: number;
  /** 单批事件条数，默认 200（与服务端 LEDGER_INGEST_MAX_BATCH 缺省对齐）。 */
  batchSize?: number;
  /** 自动 flush 间隔毫秒，默认 200；0 关闭定时 flush（仍可手动）。 */
  flushIntervalMs?: number;
  /** 重试预算：超过后按策略丢弃，默认 5。 */
  maxRetries?: number;
  /** 首次重试等待毫秒，按 2^n 增长，默认 100。 */
  baseBackoffMs?: number;
  /** 单次 POST 超时毫秒（独立 AbortSignal），默认 5000。 */
  httpTimeoutMs?: number;
  /** close() 总排空时限毫秒（含在途等待），默认 10000。 */
  closeDrainTimeoutMs?: number;
  /** close() 排空循环最大轮数保护，默认 1000（时限为主，轮数兜底）。 */
  closeMaxRounds?: number;
  /** 事件被丢弃（队列溢出或重试预算耗尽）时回调。 */
  onDropped?: (kind: 'start' | 'end') => void;
  /** 发送失败 / 关停剩余回调（用于脱敏 warn 日志；不含事件内容）。 */
  onError?: (error: unknown) => void;
  /** 坏记录死信出口（tasks 2.2：计数 + 字段路径日志，payload 绝不整体入日志）。 */
  onDeadLetter?: DeadLetterCallback;
  /** fetch 注入点（测试用 fake fetch）；缺省全局 fetch。 */
  fetchImpl?: typeof fetch;
}

const DEFAULTS = {
  capacity: 10_000,
  batchSize: 200,
  flushIntervalMs: 200,
  maxRetries: 5,
  baseBackoffMs: 100,
  httpTimeoutMs: 5_000,
  closeDrainTimeoutMs: 10_000,
  closeMaxRounds: 1_000,
} as const;

/** 退避上限：无论指数多大，重试等待不超过 5 秒（design.md D5）。 */
const MAX_BACKOFF_MS = 5_000;

const INGEST_PATH = '/ledger/v1/attempts/events';

export class LedgerEventWriter {
  private readonly options: LedgerEventWriterOptions;
  private readonly queue: BoundedQueue;
  private readonly fetchImpl: typeof fetch;
  private readonly counters: WriterCounters = {
    writeSuccess: 0,
    writeFailure: 0,
    writeDropped: 0,
    writeDeadLetter: 0,
    writeRejected: 0,
    writeCloseRemaining: 0,
    retries: 0,
  };

  private timer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private processing = false;
  private closed = false;
  private disabled = false;
  /** 最近一次 flush 开始时刻（毫秒时钟）；null 表示从未 flush 过。 */
  private lastFlushStartedAt: number | null = null;

  constructor(options: LedgerEventWriterOptions = {}) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.queue = new BoundedQueue(options.capacity ?? DEFAULTS.capacity);
    const explicitEnabled = options.enabled;
    const hasEndpoint = typeof options.endpoint === 'string' && options.endpoint.trim().length > 0;
    // 降级判定（tasks 2.3）：enabled=false 或 endpoint 缺省都走空实现，
    // 构造期不抛错、不触网；显式 enabled=true 而 endpoint 缺失同样降级。
    this.disabled = explicitEnabled === false || !hasEndpoint;
    if (!this.disabled && (options.flushIntervalMs ?? DEFAULTS.flushIntervalMs) > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, options.flushIntervalMs ?? DEFAULTS.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  /** 队列中待发送事件数（待发量观测，design.md D5）。 */
  get pending(): number {
    return this.queue.size;
  }

  /** 最近一次 flush 开始距今的毫秒数；从未 flush 过或已禁用时为 null。 */
  get lastFlushAgeMs(): number | null {
    if (this.lastFlushStartedAt === null) return null;
    return Date.now() - this.lastFlushStartedAt;
  }

  /** 登记一次上游尝试开始：生成 attempt_id、全字段校验、入队。坏记录返回 null（死信隔离）。 */
  appendStart(input: StartAttemptInput): StartRecord | null {
    let record: StartRecord;
    try {
      record = buildStartRecord(input);
    } catch (error) {
      this.deadLetter('start', error);
      return null;
    }
    // 全字段 Zod 校验（tasks 2.2）：buildStartRecord 只校验关联字段，
    // 这里按 contracts attemptStartItemSchema 校验全部字段后才入队。
    // event_kind 只存在于信封层，校验前补判别键。
    const parsed = attemptStartItemSchema.safeParse({ event_kind: 'attempt_start', ...record });
    if (!parsed.success) {
      this.deadLetter('start', parsed.error);
      return null;
    }
    this.enqueue({ kind: 'start', record });
    return record;
  }

  /** 登记一次上游尝试结束：contracts 事件 schema 全字段校验。坏记录返回 false（死信隔离）。 */
  appendEnd(event: unknown): boolean {
    let parsedEvent: LedgerEvent;
    try {
      parsedEvent = validateEndEvent(event);
    } catch (error) {
      this.deadLetter('end', error);
      return false;
    }
    this.enqueue({ kind: 'end', record: parsedEvent });
    return true;
  }

  /**
   * 立即尝试发送一批。处理中或退避等待时直接返回；队列空或禁用是 no-op。
   * 失败时批次放回队头并安排退避重试。永不抛错。
   */
  async flush(): Promise<void> {
    if (this.disabled || this.closed || this.processing || this.retryTimer !== null) return;
    const batch = this.queue.drain(this.options.batchSize ?? DEFAULTS.batchSize);
    if (batch.length === 0) return;
    this.processing = true;
    this.lastFlushStartedAt = Date.now();
    let failed = false;
    try {
      await this.postBatch(batch);
      this.counters.writeSuccess += batch.length;
      this.counters.retries = 0;
    } catch (error) {
      if (error instanceof LedgerIngestHttpError && error.status >= 400 && error.status < 500) {
        // 确定性 4xx（401 token 配错、413 体积超限、422 校验拒绝）重试必然原地失败：
        // 按 D4「只对 5xx/网络错误重试」直接死信整批——计 writeRejected（服务端拒收
        // 口径）、报 onError，不回队、不安排退避（评审修复：旧逻辑把 4xx 也拖进
        // 指数退避，白耗重试预算并连坐后续批次）。
        this.counters.writeRejected += batch.length;
        this.options.onError?.(error);
      } else {
        failed = true;
        this.counters.writeFailure += 1;
        this.options.onError?.(error);
        this.queue.restore(batch);
      }
    } finally {
      this.processing = false;
    }
    if (failed) this.afterWriteFailure();
  }

  /** 当前计数快照。 */
  getCounters(): WriterCounters {
    return { ...this.counters };
  }

  /**
   * 优雅关停（design.md D5 五步）：停定时器 → 等在途批次（有界）→ 循环
   * drain+POST 至队列空或总时限/最大轮数到 → 剩余计入 writeCloseRemaining 并
   * onError 输出剩余数。时限内正常排空时零剩余。
   */
  async close(): Promise<void> {
    if (this.disabled) return;
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const deadline = Date.now() + (this.options.closeDrainTimeoutMs ?? DEFAULTS.closeDrainTimeoutMs);

    // 1) 等在途批次完成（有界，防 PG/端点长时间故障把关停挂住）。
    while (this.processing && Date.now() < deadline) {
      await sleep(5);
    }

    // 2) 有界循环排空：每批独立超时的 POST；失败即放弃重试（关停期无退避）。
    let rounds = 0;
    while (this.queue.size > 0 && Date.now() < deadline && rounds < (this.options.closeMaxRounds ?? DEFAULTS.closeMaxRounds)) {
      rounds += 1;
      const batch = this.queue.drain(this.options.batchSize ?? DEFAULTS.batchSize);
      if (batch.length === 0) break;
      this.lastFlushStartedAt = Date.now();
      try {
        await this.postBatch(batch);
        this.counters.writeSuccess += batch.length;
      } catch (error) {
        if (error instanceof LedgerIngestHttpError && error.status >= 400 && error.status < 500) {
          // 确定性 4xx：与 flush 同口径死信整批（不重试，close 本就不退避，仅换计数）。
          this.counters.writeRejected += batch.length;
        } else {
          this.counters.writeFailure += 1;
        }
        this.options.onError?.(error);
        break;
      }
    }

    // 3) 剩余计数与回调（不含事件内容，design.md D5 第 4 步）。
    const remaining = this.queue.size;
    if (remaining > 0) {
      this.counters.writeCloseRemaining += remaining;
      this.options.onError?.(new Error(`ledger writer closed with ${remaining} events not drained`));
    }
  }

  /** 入队：溢出驱逐计丢弃并回调。push 同步返回、永不抛错。 */
  private enqueue(item: QueueItem): void {
    if (this.disabled) return;
    this.queue.push(item, (evicted) => {
      this.counters.writeDropped += 1;
      this.options.onDropped?.(evicted.kind);
    });
  }

  /** 坏记录死信出口：计数 + 字段路径回调；LedgerValidationError 直接取 issues。 */
  private deadLetter(kind: 'start' | 'end', error: unknown): void {
    this.counters.writeDeadLetter += 1;
    const fieldPaths = error instanceof LedgerValidationError
      ? error.issues
      : toFieldPaths(error as { issues: readonly unknown[] });
    this.options.onDeadLetter?.({ kind, field_paths: fieldPaths });
  }

  /** 写失败后：递增重试计数；超预算按策略牺牲一项并重置；安排下一次退避重试。 */
  private afterWriteFailure(): void {
    if (this.closed) return;
    this.counters.retries += 1;
    if (this.counters.retries > (this.options.maxRetries ?? DEFAULTS.maxRetries)) {
      this.dropOldestQueued();
      this.counters.retries = 0;
    }
    if (this.queue.size === 0) return;
    const exponent = Math.max(this.counters.retries, 1) - 1;
    const delay = Math.min((this.options.baseBackoffMs ?? DEFAULTS.baseBackoffMs) * 2 ** exponent, MAX_BACKOFF_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delay);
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
   * 单批 POST：信封 { events: [...] }，条目转 contracts ingest 形态
   * （event_kind 判别）；独立 AbortSignal 超时（design.md D5 第 5 步）。
   * 服务端 rejected[] 按死信计数、不重试（D4 客户端纪律）。
   */
  private async postBatch(batch: QueueItem[]): Promise<void> {
    const events: LedgerIngestItem[] = batch.map((item) =>
      item.kind === 'start'
        ? startRecordToItem(item.record as StartRecord)
        : { event_kind: 'attempt_finish', ...(item.record as LedgerEvent) },
    );
    const base = (this.options.endpoint ?? '').replace(/\/$/, '');
    const response = await this.fetchImpl(`${base}${INGEST_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.options.token ?? ''}`,
      },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(this.options.httpTimeoutMs ?? DEFAULTS.httpTimeoutMs),
    });
    if (!response.ok) {
      // 响应体不读进内存展开：状态码足够定位（错误消息不含令牌与事件内容）。
      await response.arrayBuffer();
      throw new LedgerIngestHttpError(response.status);
    }
    const body = (await response.json()) as { accepted?: number; rejected?: Array<{ index: number }> };
    const rejectedCount = body.rejected?.length ?? 0;
    this.counters.writeRejected += rejectedCount;
  }
}

/** StartRecord → ingest 开始项（字段同名直传；undefined 字段经 JSON 序列化自然省略）。 */
function startRecordToItem(record: StartRecord): LedgerIngestItem {
  return {
    event_kind: 'attempt_start',
    channel: record.channel,
    attempt_id: record.attempt_id,
    correlation_id: record.correlation_id,
    new_api_request_id: record.new_api_request_id,
    caller_id: record.caller_id,
    model: record.model,
    identity_id: record.identity_id,
    scope: record.scope,
    pod: record.pod,
    slot: record.slot,
    internal_session_id: record.internal_session_id,
    switched_identity: record.switched_identity,
    attempt_no: record.attempt_no,
    received_at: record.received_at,
    started_at: record.started_at,
    window_reset_at: record.window_reset_at,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
