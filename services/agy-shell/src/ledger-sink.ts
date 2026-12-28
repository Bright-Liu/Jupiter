/**
 * 台账 Sink（tasks.md 2.3 / Task 6；complete-ledger-pipeline tasks 2.5 重写映射面）。
 *
 * 进程内收集与日志落地之外，本模块现在提供 ingest 信封条目映射（D7 五类）与
 * HTTP sink：回合 start → attempt_start 条目（appendStart 入队）、回合 end →
 * attempt_finish 条目（appendEnd 入队，usage 为「完整六字段 | 缺失标记」联合）。
 *
 * 绑定口径（审查裁决三条在本模块的落点）：
 * 1. raw 绝不写入台账事件或日志：两个 sink 在 write 时统一剥离 usage.raw（原始线格式
 *    用量），映射 contracts channel2Usage（strict 六字段）时只取
 *    NormalizedUsage.normalized。
 * 2. usageSource 为 'intermediate'（回合以 tool_calls 收尾、ACP 挂起的 vendor 中间步
 *    估算用量）不得映射成完整用量事件（防双计）——complete-ledger-pipeline 2.5 起
 *    按 D7 推荐形态改发缺失标记（reason=intermediate_suppressed），回合终态可追溯。
 * 3. errorClass 口径在 server 侧回合收尾处生成（失败取 mapUpstreamError().upstreamClass，
 *    超时本地码 round_timeout 直接作 errorClass，成功为 null）；本模块原样透传。
 *
 * D7 五类的 usage 决策（usageForFinish）：
 * - intermediate → missing(intermediate_suppressed)
 * - 成功且用量可解析 → 完整六字段（normalized，含 quotatype）
 * - 成功但用量缺失/不可解析 → missing(usage_unavailable)
 * - 失败且 errorClass=round_timeout → missing(timeout)
 * - 失败且 errorClass=cancelled/client_disconnected（本地终止，无上游用量）→ missing(cancelled)
 * - 其余失败（上游错误）→ missing(upstream_error)
 * 绝不写全零 token 冒充真实用量。
 */
import {
  attemptStartItemSchema,
  channel2FinishItemSchema,
  type AttemptStartItem,
  type Channel2FinishItem,
} from '@jupiter/contracts';
import type { StartAttemptInput } from '@jupiter/ledger-client';
import type { ModalityCounts } from '@jupiter/contracts';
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
  /**
   * 多模态输入计量（add-multimodal-image-input tasks 2.6，design D7）：
   * 只存图片数与格式/大小桶（契约 ModalityCounts 形态），绝不存 URL/base64/提示正文。
   * end 事件语义生效；start 事件不携带。
   */
  modalityCounts?: ModalityCounts;
}

export interface LedgerSink {
  write(event: AgyRuntimeEvent): void;
}

/** toChannel2 映射的调用方上下文（caller/scope/pod/slot 来自生产配置）。 */
export interface LedgerCallContext {
  callerId: string;
  scope: string;
  pod: string | null;
  slot: number | null;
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

/** 台账事件只能由对应 kind 的回合事件构造（start/end 各一个映射）。 */
function expectKind(event: AgyRuntimeEvent, kind: 'start' | 'end'): void {
  if (event.kind !== kind) {
    throw new Error(`台账 ${kind} 条目只能由回合 ${kind} 事件构造，收到 ${event.kind}`);
  }
}

/**
 * 回合 start 事件 → ingest 信封 attempt_start 条目（strict 校验）。
 * attempt_id 复用 event.attemptId（roundId=attempt-id 头或服务端生成，start/finish
 * 同 id）；身份不换号（agy-shell 无换号重试，attempt_no 恒 1，switched_identity 恒
 * false）；vendor ACP session id 未由 pool 暴露，internal_session_id 回退 shell
 * 会话键（同为进程内不透明标识，不含 PII）。
 */
export function toChannel2StartItem(event: AgyRuntimeEvent, ctx: LedgerCallContext): AttemptStartItem {
  expectKind(event, 'start');
  return attemptStartItemSchema.parse({
    event_kind: 'attempt_start',
    channel: 'channel2',
    attempt_id: event.attemptId,
    correlation_id: event.correlationId,
    caller_id: ctx.callerId,
    model: event.model,
    identity_id: event.identityId,
    scope: ctx.scope,
    pod: ctx.pod,
    slot: ctx.slot,
    internal_session_id: event.internalSessionId ?? event.sessionKey,
    switched_identity: false,
    attempt_no: 1,
    received_at: event.receivedAt,
    started_at: event.startedAt,
    window_reset_at: null,
  });
}

/** D7 五类的 usage 决策（见模块头注释）；绝不返回伪造零值。 */
function usageForFinish(event: AgyRuntimeEvent): Channel2FinishItem['usage'] {
  // 防双计裁决（审查裁决 2）：中间步估算不作终局用量，按 D7 推荐形态发缺失标记。
  if (event.usageSource === 'intermediate') {
    return { status: 'missing', reason: 'intermediate_suppressed' };
  }
  if (event.status === 'success') {
    return event.usage !== undefined &&
      event.usage.status === 'ok' &&
      event.usage.normalized !== undefined
      ? event.usage.normalized
      : { status: 'missing', reason: 'usage_unavailable' };
  }
  // 失败回合：按本地终止 vs 上游失败区分缺失原因（errorClass 由 server 生成）。
  if (event.errorClass === 'round_timeout') {
    return { status: 'missing', reason: 'timeout' };
  }
  if (event.errorClass === 'cancelled' || event.errorClass === 'client_disconnected') {
    return { status: 'missing', reason: 'cancelled' };
  }
  return { status: 'missing', reason: 'upstream_error' };
}

/**
 * 回合 end 事件 → ingest 信封 attempt_finish 条目（strict 校验，D7 五类）。
 * usage 为「完整六字段 | 缺失标记」联合：完整形态只在「成功且 usageSource=final
 * 且用量可解析」时出现，其余四类如实记缺失原因。
 */
export function toChannel2FinishItem(event: AgyRuntimeEvent, ctx: LedgerCallContext): Channel2FinishItem {
  expectKind(event, 'end');
  return channel2FinishItemSchema.parse({
    event_kind: 'attempt_finish',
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
      status: event.status === 'success' ? 'success' : 'failed',
      error_class: event.errorClass ?? null,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: event.firstChunkMs ?? null,
      total_ms: event.totalMs ?? null,
      ...(event.modalityCounts !== undefined ? { modality_counts: event.modalityCounts } : {}),
    },
    time: {
      received_at: event.receivedAt,
      started_at: event.startedAt,
      finished_at: event.finishedAt,
      window_reset_at: null,
    },
    usage: usageForFinish(event),
  });
}

/** HTTP sink 依赖的 writer 最小面（LedgerEventWriter 满足；测试可注入假件）。 */
export interface LedgerWriterSinkTarget {
  appendStart(input: StartAttemptInput): unknown;
  appendEnd(event: unknown): boolean;
}

/**
 * HTTP sink（tasks 2.5）：回合事件入队 LedgerEventWriter（fire-and-forget，
 * 同步返回、绝不触网），按批 POST 到 seat-ledger ingest。appendStart/appendEnd
 * 内部再做一次全字段校验，坏记录走 writer 死信出口，不阻塞后续事件。
 * 空壳映射在 start 条目上剥离 event_kind（StartAttemptInput 无该键）。
 */
export function createHttpSink(writer: LedgerWriterSinkTarget, ctx: LedgerCallContext): LedgerSink {
  return {
    write(event) {
      if (event.kind === 'start') {
        const item = toChannel2StartItem(event, ctx);
        const { event_kind: _discarded, ...startInput } = item;
        writer.appendStart(startInput);
        return;
      }
      // appendEnd 校验的是已冻结的 ledgerEventSchema（无 event_kind 键）：
      // 信封判别键只在信封层存在，入队前剥离。
      const item = toChannel2FinishItem(event, ctx);
      const { event_kind: _discarded, ...finishEvent } = item;
      writer.appendEnd(finishEvent);
    },
  };
}
