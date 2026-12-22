/**
 * 台账 Sink（tasks.md 2.3 / Task 6）：回合 start/end 事件的进程内收集与日志落地。
 * add-seat-ledger 的 ledger-client 就绪前，事件只进内存 sink（测试/观测）与日志 sink
 * （persisted: false，明确台账未落库）；之后由真实台账写入实现替换。
 *
 * 绑定口径（审查裁决三条在本模块的落点）：
 * 1. raw 绝不写入台账事件或日志：两个 sink 在 write 时统一剥离 usage.raw（原始线格式
 *    用量），映射 contracts channel2Usage（strict 六字段）时只取
 *    NormalizedUsage.normalized。
 * 2. usageSource 为 'intermediate'（回合以 tool_calls 收尾、ACP 挂起的 vendor 中间步
 *    估算用量）的事件不得映射成台账事件：toChannel2LedgerEvent 只接受
 *    usageSource==='final' 的 end 事件，intermediate 传入即抛
 *    IntermediateUsageError，防止与续回合的终局用量双计。
 * 3. errorClass 口径在 server 侧回合收尾处生成（失败取 mapUpstreamError().upstreamClass，
 *    超时本地码 round_timeout 直接作 errorClass，成功为 null）；本模块原样透传。
 */
import { channel2LedgerEventSchema, type Channel2LedgerEvent } from '@jupiter/contracts';
import type { NormalizedUsage } from './usage.js';
import type { Logger } from './logger.js';

/**
 * 回合运行事件（Task 6 简报钉死字段）。start 事件在回合登记时发，end 事件在终态收敛时发；
 * usageSource 只在 end 事件上语义生效（start 事件无 usage，占位 'final'）。
 */
export interface AgyRuntimeEvent {
  kind: 'start' | 'end';
  channel: 'channel2';
  correlationId: string;
  attemptId: string;
  identityId: string;
  model: string;
  sessionKey: string;
  internalSessionId?: string;
  status?: 'success' | 'failed';
  errorClass?: string | null;
  firstChunkMs?: number | null;
  totalMs?: number | null;
  usage?: NormalizedUsage;
  receivedAt: string;
  startedAt: string | null;
  finishedAt: string;
  usageMissingReason?: string;
  usageSource: 'final' | 'intermediate';
}

export interface LedgerSink {
  write(event: AgyRuntimeEvent): void;
}

/** toChannel2LedgerEvent 的调用方上下文（caller/scope/pod/slot 来自生产配置）。 */
export interface LedgerCallContext {
  callerId: string;
  scope: string;
  pod: string | null;
  slot: number | null;
}

/** 回合缺可解析用量：调用方不得伪造零值台账事件，映射直接抛出。 */
export class UsageMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageMissingError';
  }
}

/** 中间步用量（tool_calls 挂起）传入台账映射：防双计入账，映射直接抛出。 */
export class IntermediateUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntermediateUsageError';
  }
}

/** log sink 的固定日志事件名。 */
export const LEDGER_LOG_EVENT = 'ledger_event_local';

/**
 * 绑定口径 1 的边界：剥掉 usage.raw，只留归一六字段或缺失原因。
 * 台账事件与日志里只允许出现 normalized 计数键（logger 对 *_tokens 键放行）。
 */
function stripRawUsage(usage: NormalizedUsage): NormalizedUsage {
  if (usage.status === 'ok') {
    return usage.normalized !== undefined
      ? { status: 'ok', normalized: usage.normalized }
      : { status: 'ok' };
  }
  return usage.reason !== undefined
    ? { status: 'missing', reason: usage.reason }
    : { status: 'missing' };
}

function sanitizeEvent(event: AgyRuntimeEvent): AgyRuntimeEvent {
  return event.usage !== undefined
    ? { ...event, usage: stripRawUsage(event.usage) }
    : { ...event };
}

/** 内存 sink：测试与观测消费；写入副本已剥 raw。 */
export function createInMemorySink(): LedgerSink & { events: AgyRuntimeEvent[] } {
  const events: AgyRuntimeEvent[] = [];
  return {
    events,
    write(event) {
      events.push(sanitizeEvent(event));
    },
  };
}

/** 日志 sink：单行 JSON 落日志，固定 persisted: false（台账未落库事实）。 */
export function createLogSink(logger: Logger): LedgerSink {
  return {
    write(event) {
      logger.info(LEDGER_LOG_EVENT, { persisted: false, ledger_event: sanitizeEvent(event) });
    },
  };
}

/**
 * 把成功终局的回合 end 事件映射成 contracts channel2 台账事件并 strict 校验。
 * - 仅 end 事件、status==='success' 且 usage.status==='ok' 可构造；
 * - usageSource!=='final'（tool_calls 挂起的中间步估算）抛 IntermediateUsageError；
 * - 缺可解析用量抛 UsageMissingError（不伪造零值事件）。
 * 身份不换号（agy-shell 无换号重试，attempt_no 恒 1，switched_identity 恒 false）；
 * vendor ACP session id 未由 pool 暴露，internal_session_id 回退 shell 会话键
 * （同为进程内不透明标识，不含 PII）。
 */
export function toChannel2LedgerEvent(event: AgyRuntimeEvent, ctx: LedgerCallContext): Channel2LedgerEvent {
  if (event.kind !== 'end') {
    throw new Error(`台账事件只能由回合 end 事件构造，收到 ${event.kind}`);
  }
  if (event.usageSource !== 'final') {
    throw new IntermediateUsageError(
      '回合以 tool_calls 收尾（ACP 挂起），usage 为 vendor 中间步估算，不得写入台账（防双计入账）',
    );
  }
  if (event.status !== 'success') {
    throw new UsageMissingError(`失败回合无台账用量事件（status=${event.status ?? 'unknown'}），不伪造零值入账`);
  }
  const usage = event.usage;
  if (usage === undefined || usage.status !== 'ok' || usage.normalized === undefined) {
    throw new UsageMissingError(event.usageMissingReason ?? '回合缺可解析用量，不伪造零值入账');
  }
  return channel2LedgerEventSchema.parse({
    channel: 'channel2',
    correlation: {
      caller_id: ctx.callerId,
      correlation_id: event.correlationId,
      attempt_id: event.attemptId,
      model: event.model,
    },
    seat: {
      identity_id: event.identityId,
      scope: ctx.scope,
      pod: ctx.pod,
      slot: ctx.slot,
      internal_session_id: event.internalSessionId ?? event.sessionKey,
    },
    result: {
      status: 'success',
      error_class: null,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: event.firstChunkMs ?? null,
      total_ms: event.totalMs ?? null,
    },
    time: {
      received_at: event.receivedAt,
      started_at: event.startedAt,
      finished_at: event.finishedAt,
      window_reset_at: null,
    },
    usage: usage.normalized,
  });
}
