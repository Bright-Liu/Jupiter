/**
 * 执行编排：取消、断流与有限重试（assistant-adapter Task 8）。
 *
 * 来源（task-8-brief.md 与 task-8-rulings.md 裁决）：
 * - 流程：parseChatRequest → resolveSessionKey（只进关联日志，不进上游请求体）
 *   → selector.select → buildStreamAssistPayload → callStreamAssist →
 *   consumeUpstream 逐事件转 OpenAI 帧；
 * - chatId（chatcmpl-<12hex>）与 created 每逻辑请求生成一次，重试不换（裁决 9）；
 * - 流式：sseHeader 首帧 → 逐 text/thought 事件转 delta 帧 → finish chunk
 *   （finish_reason='stop'）→ doneFrame；session 事件只记日志级变量，不产出帧；
 * - 非流式：收集全部 text/thought 后产出一个整段 chunk（thought 进
 *   delta.reasoning_content）+ finish chunk + end（裁决 1）；
 * - 输出开始前的上游故障按裁决 2 决定重试：5xx、连接类（upstream_unavailable
 *   且非取消）、upstream_body 重试，4xx 与 invalid_request 不重试；重试前
 *   release 旧租约（failed）再重新 select（裁决 3）；
 * - 外部取消：signal 直通 callStreamAssist，上游读取以 upstream_cancelled
 *   收场；编排产 end（无 chunk/error）、release('cancelled')、台账记
 *   cancelled（裁决 4）；事件循环里也检查 signal，保证取消及时被发现；
 * - 输出开始后出错：不重试、不二次 select；已收到内容随消费即时产出，
 *   随后一个 error 事件再 end；台账记 failed（裁决 5）；
 * - 台账与指标解耦：每次尝试结束（无论成败取消）各调一次 onLedger 与
 *   metrics.observeAttempt（裁决 8）；回调抛错被吞掉，不影响事件流完整性；
 * - parse/resolveSessionKey/无租约 select
 *   失败不产生尝试，只出 error + end，不记台账；
 * - 内部未知异常包装为 kind='internal' 走失败路径，绝不吞成成功。
 */

import { randomBytes } from 'node:crypto';

import type { AdapterConfig } from '../config.js';
import { AdapterError } from '../errors.js';
import type { IdentityLease, IdentitySelector } from '../identity/types.js';
import {
  buildStreamAssistPayload,
  parseChatRequest,
  type ChatRequest,
} from '../protocol/openai-request.js';
import {
  chunkToSse,
  doneFrame,
  makeChatChunk,
  sseHeader,
  type OpenAiChunkDelta,
} from '../protocol/openai-response.js';
import { resolveSessionKey } from '../session/session-key.js';
import {
  callStreamAssist,
  UpstreamStatusError,
  type FetchLike,
} from '../upstream/client.js';
import type { CredentialProvider } from '../upstream/credentials.js';
import { consumeUpstream } from '../upstream/sse-parse.js';

/** 单次尝试台账草稿（brief 定义）；lease 字段由执行编排从 IdentityLease 投影。 */
export interface AttemptLedgerDraft {
  attemptId: string;
  attemptNo: number;
  status: 'success' | 'failed' | 'cancelled';
  errorClass: string | null;
  switchedIdentity: boolean;
  firstChunkMs: number | null;
  totalMs: number;
  lease: { identityId: string; scope: string; internalSessionId: string };
}

/**
 * onLedger 端口入参：尝试草稿加请求级关联字段。
 * 台账事件组装（buildChannel1Event 的 callerId/correlationId/model）与关联日志共用这份入参，
 * correlationId 与对外错误体的 request_id、响应头 x-request-id 同值。
 */
export type AttemptLedgerEvent = AttemptLedgerDraft & {
  callerId: string;
  model: string;
  correlationId: string;
};

/** 尝试指标端口：每次尝试结束（无论成败取消）调用一次。 */
export interface AttemptMetrics {
  observeAttempt(d: AttemptLedgerDraft & { callerId: string; model: string }): void;
}

/** 执行编排依赖注入集合。 */
export interface ExecuteDeps {
  fetchImpl: FetchLike;
  provider: CredentialProvider;
  selector: IdentitySelector;
  config: AdapterConfig;
  onLedger: (event: AttemptLedgerEvent) => void;
  metrics: AttemptMetrics;
}

/** 执行编排输入。 */
export interface ExecuteInput {
  callerId: string;
  model: string;
  body: unknown;
  correlationId: string;
  signal: AbortSignal;
}

/** 执行编排产出事件：data 为已序列化 SSE 帧，end 后生成器终止。 */
export type ExecutorEvent =
  | { type: 'chunk'; data: string }
  | { type: 'error'; error: AdapterError }
  | { type: 'end' };

/** 非 AdapterError 兜底包装：内部异常不吞成成功，也不漏出原始对象。 */
function toAdapterError(err: unknown): AdapterError {
  if (err instanceof AdapterError) return err;
  const text = err instanceof Error ? err.message : String(err);
  return new AdapterError({
    kind: 'internal',
    detail: `executor unexpected error: ${text}`,
    cause: err,
  });
}

/** 单次尝试的结束方式；failed 是否重试由输出前窗口与 maxRetries 判定。 */
type AttemptOutcome =
  | { kind: 'success' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: AdapterError };

/** GE session 事件的日志级记录形态：本阶段仅保留最近一次取值。 */
export interface SessionTrace {
  /** 上游 sessionInfo.session 最近一次取值；未收到为 null。 */
  lastSession: string | null;
}

/**
 * 输出开始前的重试判定（裁决 2）：upstream_status 且原始状态 >=500、
 * upstream_unavailable 且非取消（credential_missing 除外，它补不出凭证）、
 * upstream_body 三类重试；4xx（含 429、401、403）、
 * invalid_request、upstream_cancelled、identity/internal 类一律不重试。
 * upstream_status 优先取 UpstreamStatusError 携带的原始状态，避免 httpStatus
 * 字段的缺省回退（如 404 → 502）误判成可重试。
 */
function isRetryableFailure(error: AdapterError): boolean {
  if (error.kind === 'upstream_status') {
    const status = error instanceof UpstreamStatusError ? error.upstreamStatus : error.httpStatus;
    return status >= 500;
  }
  if (error.kind === 'upstream_unavailable') {
    // retryable 是子类表达「重试也无济于事」的口子：credential_missing 把它
    // 覆盖为 false，重试补不出凭证，只会多选身份并把身份多标一次 failed。
    return error.errorClass !== 'upstream_cancelled' && error.retryable;
  }
  return error.kind === 'upstream_body';
}

/**
 * 执行一次逻辑请求：产出 OpenAI 兼容 SSE 帧序列。
 * 取消、重试与断流语义见模块头注释；end 事件后生成器终止。
 */
export async function* executeAssist(
  deps: ExecuteDeps,
  input: ExecuteInput,
): AsyncGenerator<ExecutorEvent> {
  // 1. 请求解析：invalid_request 不产生尝试，error + end 收场。
  let req: ChatRequest;
  try {
    req = parseChatRequest(input.body, deps.config);
  } catch (err) {
    yield { type: 'error', error: toAdapterError(err) };
    yield { type: 'end' };
    return;
  }

  // 2. 会话键：进关联日志（本阶段挂在与 payload 同级的局部变量上），不进上游请求体。
  let sessionKey: string;
  try {
    sessionKey = resolveSessionKey({
      callerId: input.callerId,
      explicitSessionId: req.explicitSessionId,
      systemPrompt: req.systemPrompt,
      firstUserMessage: req.firstUserMessage,
    }).sessionKey;
  } catch (err) {
    yield { type: 'error', error: toAdapterError(err) };
    yield { type: 'end' };
    return;
  }

  // chatId 与 created 每逻辑请求生成一次，重试不换（裁决 9）。
  const chatId = `chatcmpl-${randomBytes(6).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const payload = buildStreamAssistPayload(req, deps.config);

  let prevLease: IdentityLease | undefined;
  let attemptNo = 0;

  for (;;) {
    attemptNo += 1;
    const attemptStartMs = performance.now();

    // 3. 身份租约：select 失败无租约可记，error + end 收场（不记台账）。
    let lease: IdentityLease;
    try {
      lease = await deps.selector.select({
        callerId: input.callerId,
        sessionKey,
        model: input.model,
      });
    } catch (err) {
      yield { type: 'error', error: toAdapterError(err) };
      yield { type: 'end' };
      return;
    }

    // switchedIdentity：重试后身份与上一次尝试不同才为 true（裁决口径：
    // 执行编排不主动换身份，仅如实记录 re-select 的结果）。
    const switchedIdentity =
      prevLease !== undefined && lease.identityId !== prevLease.identityId;

    // 台账/指标收口：每次尝试结束各调一次（裁决 8）。
    const leaseView = {
      identityId: lease.identityId,
      scope: lease.scope,
      internalSessionId: lease.internalSessionId,
    };
    const emitLedger = (
      status: AttemptLedgerDraft['status'],
      errorClass: string | null,
      firstChunkMs: number | null,
      totalMs: number,
    ): void => {
      const draft: AttemptLedgerDraft = {
        attemptId: lease.attemptId,
        attemptNo,
        status,
        errorClass,
        switchedIdentity,
        firstChunkMs,
        totalMs,
        lease: leaseView,
      };
      const event: AttemptLedgerEvent = {
        ...draft,
        callerId: input.callerId,
        model: input.model,
        correlationId: input.correlationId,
      };
      // 台账与指标是依赖端口：回调内抛错不得逃逸进生成器，否则失败路径会
      // 吞掉 error/end、成功路径会丢 end，把可观测性故障放大成断裂流。
      // 两个回调各自独立保护，互不牵连；catch 保持静默。
      try {
        deps.onLedger(event);
      } catch {
        // 3.x 日志层接入后此处应记录依赖故障指标。
      }
      try {
        deps.metrics.observeAttempt(event);
      } catch {
        // 3.x 日志层接入后此处应记录依赖故障指标。
      }
    };

    // select 期间已取消：不发起上游调用，直接按取消收场。
    if (input.signal.aborted) {
      await deps.selector.release(lease, 'cancelled');
      emitLedger('cancelled', null, null, performance.now() - attemptStartMs);
      yield { type: 'end' };
      return;
    }

    // 4. 单次尝试：call → consume → 转帧。异常统一在 catch 分类。
    // 流式首帧惰性产出：首个内容事件（或收尾）时才发 header，使「输出开始前」
    // 的重试窗口内没有已下发帧被污染；一旦 header 下发即视为输出已开始。
    let headerSent = false;
    let firstChunkMs: number | null = null;
    const sessionTrace: SessionTrace = { lastSession: null };
    let outcome: AttemptOutcome = { kind: 'success' };

    try {
      const resp = await callStreamAssist(
        { fetchImpl: deps.fetchImpl, provider: deps.provider, config: deps.config },
        payload,
        input.signal,
      );

      if (req.stream) {
        // 流式：首帧 role → 逐事件 delta 帧 → finish → done。
        for await (const ev of consumeUpstream(resp)) {
          if (input.signal.aborted) break;
          if (ev.kind === 'session') {
            sessionTrace.lastSession = ev.session ?? null;
            continue;
          }
          if (!headerSent) {
            yield { type: 'chunk', data: sseHeader(chatId, created, input.model) };
            headerSent = true;
          }
          if (firstChunkMs === null) firstChunkMs = performance.now() - attemptStartMs;
          const delta: OpenAiChunkDelta = ev.kind === 'text'
            ? { content: ev.text ?? '' }
            : { reasoning_content: ev.text ?? '' };
          yield {
            type: 'chunk',
            data: chunkToSse(makeChatChunk(chatId, created, input.model, delta)),
          };
        }
        if (!input.signal.aborted) {
          if (!headerSent) {
            yield { type: 'chunk', data: sseHeader(chatId, created, input.model) };
            headerSent = true;
          }
          yield {
            type: 'chunk',
            data: chunkToSse(makeChatChunk(chatId, created, input.model, {}, 'stop')),
          };
          yield { type: 'chunk', data: doneFrame() };
        } else {
          outcome = { kind: 'cancelled' };
        }
      } else {
        // 非流式：收集全部事件后产出一个整段 chunk + finish chunk（裁决 1）。
        // firstChunkMs 按裁决 6 以首个 text/thought 事件计时，与产出时机无关。
        let text = '';
        let thought = '';
        for await (const ev of consumeUpstream(resp)) {
          if (input.signal.aborted) break;
          if (ev.kind === 'session') {
            sessionTrace.lastSession = ev.session ?? null;
            continue;
          }
          if (firstChunkMs === null) firstChunkMs = performance.now() - attemptStartMs;
          if (ev.kind === 'text') text += ev.text ?? '';
          else thought += ev.text ?? '';
        }
        if (!input.signal.aborted) {
          // 裁决 1：非流式只产出整段 chunk + finish chunk，不带 role 首帧。
          const delta: OpenAiChunkDelta = { content: text };
          if (thought.length > 0) delta.reasoning_content = thought;
          yield {
            type: 'chunk',
            data: chunkToSse(makeChatChunk(chatId, created, input.model, delta)),
          };
          yield {
            type: 'chunk',
            data: chunkToSse(makeChatChunk(chatId, created, input.model, {}, 'stop')),
          };
        } else {
          outcome = { kind: 'cancelled' };
        }
      }
    } catch (err) {
      const error = toAdapterError(err);
      // 外部取消以 upstream_cancelled 呈现（裁决 4）。
      if (error.errorClass === 'upstream_cancelled') {
        outcome = { kind: 'cancelled' };
      } else if (headerSent && error.kind === 'upstream_body') {
        // 输出开始后上游半途断流：Task 4 的读流失败兜底为 upstream_body，
        // 但语义是连接中断——归一为 upstream_unavailable（retryable=true），
        // 供调用方决定整请求重试；原始错误挂 cause 供排查（裁决 5）。
        outcome = {
          kind: 'failed',
          error: new AdapterError({
            kind: 'upstream_unavailable',
            detail: error.detail,
            cause: err,
          }),
        };
      } else {
        outcome = { kind: 'failed', error };
      }
    }

    // 5. 尝试收场：release → 台账/指标 → 生成器事件。
    const totalMs = performance.now() - attemptStartMs;

    if (outcome.kind === 'cancelled') {
      await deps.selector.release(lease, 'cancelled');
      emitLedger('cancelled', null, firstChunkMs, totalMs);
      yield { type: 'end' };
      return;
    }

    if (outcome.kind === 'failed') {
      // 重试判定（裁决 2）：仅输出开始前（header 未下发）且未超 maxRetries
      // （额外尝试次数）。重试前 release 旧租约（failed）再重新 select。
      const canRetry =
        !headerSent
        && attemptNo <= deps.config.maxRetries
        && isRetryableFailure(outcome.error);
      if (canRetry) {
        await deps.selector.release(lease, 'failed');
        emitLedger('failed', outcome.error.errorClass, firstChunkMs, totalMs);
        prevLease = lease;
        continue;
      }
      // 失败收场：不重试也不二次 select，error 事件 + end。
      await deps.selector.release(lease, 'failed');
      emitLedger('failed', outcome.error.errorClass, firstChunkMs, totalMs);
      yield { type: 'error', error: outcome.error };
      yield { type: 'end' };
      return;
    }

    await deps.selector.release(lease, 'success');
    emitLedger('success', null, firstChunkMs, totalMs);
    yield { type: 'end' };
    return;
  }
}
