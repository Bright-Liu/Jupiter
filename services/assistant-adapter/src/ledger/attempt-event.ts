/**
 * 通道一台账事件组装（assistant-adapter Task 9）。
 *
 * 来源（task-9-brief.md 与任务裁决）：
 * - 输入为 Task 8 执行编排的 AttemptLedgerDraft，身份字段取自 draft.lease；
 * - 时间字段：received_at 用入参 receivedAt；started_at 可空，本阶段没有
 *   独立开始时刻，复用 receivedAt；finished_at 用入参 finishedAt；
 *   window_reset_at 恒 null（官方窗口重置时刻通道一拿不到）；
 * - 结果状态映射：contracts 的 LEDGER_RESULT_STATUS_VALUES 只有 'success'|'failed'，
 *   不含 cancelled。取消的尝试按 'failed' 记账，error_class 原样取 draft
 *   （Task 8 取消路径记 null）——取消也是一种未成功收场，状态集合又不容许
 *   第三值，故归入 failed 并保留 null 以区分于真实上游错误；
 * - 用量：通道一按次计数，usage.query_count 按 draft.upstreamDispatched 记
 *   1（触达上游）或 0（凭证缺失、连接被拒等未发出上游请求的失败），
 *   GE 消耗口径不虚计；
 * - 通道一不占槽位、无本地进程：pod 与 slot 恒 null。
 *
 * 纪律：组装函数只接收 draft 中的结构化字段，提示词正文无处可进；
 * 组装后立即过 channel1LedgerEventSchema.parse（strict），多余键与形态
 * 漂移在组装处即失败，不流向下游 sink。
 */

import { channel1LedgerEventSchema, type Channel1LedgerEvent } from '@jupiter/contracts';

import type { AttemptLedgerDraft } from '../executor/assist-executor.js';

/** buildChannel1Event 输入：调用方上下文加 Task 8 的台账草稿与起止时刻。 */
export interface BuildChannel1EventInput {
  /** 调用方标识（准入层解析出的 caller_id）。 */
  callerId: string;
  /** 逻辑请求关联标识。 */
  correlationId: string;
  /** 模型名。 */
  model: string;
  /** 单次尝试草稿（Task 8 执行编排产出，含 lease 身份字段）。 */
  draft: AttemptLedgerDraft;
  /** 请求进入适配器的时刻。 */
  receivedAt: Date;
  /** 尝试结束时刻。 */
  finishedAt: Date;
}

/**
 * 由 Task 8 台账草稿组装通道一台账事件。
 * 内部先过 channel1LedgerEventSchema.parse 再返回，保证产物恒为合法事件。
 */
export function buildChannel1Event(input: BuildChannel1EventInput): Channel1LedgerEvent {
  // cancelled → 'failed' 的映射理由见模块头注释。
  const status = input.draft.status === 'success' ? 'success' : 'failed';

  const event = {
    channel: 'channel1' as const,
    correlation: {
      caller_id: input.callerId,
      correlation_id: input.correlationId,
      attempt_id: input.draft.attemptId,
      model: input.model,
    },
    seat: {
      identity_id: input.draft.lease.identityId,
      scope: input.draft.lease.scope,
      pod: null,
      slot: null,
      internal_session_id: input.draft.lease.internalSessionId,
    },
    result: {
      status,
      error_class: input.draft.errorClass,
      switched_identity: input.draft.switchedIdentity,
      attempt_no: input.draft.attemptNo,
      first_chunk_ms: input.draft.firstChunkMs,
      total_ms: input.draft.totalMs,
    },
    time: {
      received_at: input.receivedAt.toISOString(),
      started_at: input.receivedAt.toISOString(),
      finished_at: input.finishedAt.toISOString(),
      window_reset_at: null,
    },
    // 未触达上游的失败（upstreamDispatched=false）按 0 记账，不虚计查询次数。
    usage: { query_count: input.draft.upstreamDispatched ? 1 : 0 },
  };

  return channel1LedgerEventSchema.parse(event);
}
