import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';

import { AppError } from '../errors.js';
import { resolveSessionKey } from '../scheduling/session-resolver.js';
import { SchedulingUnavailableError } from '../scheduling/scheduling-errors.js';
import type { DispatchOutcome, DispatchRoundRequest } from '../scheduling/dispatch-service.js';
import type { RoundContentHeaders, RoundContentSink } from '../scheduling/seat-agent.js';
import {
  normalizeResponsesRequest,
  type ResponsesNormalizeOptions,
} from '../protocol/responses-normalize.js';
import {
  chatCompletionToResponses,
  ResponsesStreamSink,
  type ResponsesStreamError,
} from '../protocol/responses-translate.js';
import { extractPromptFingerprint, type ChatDispatchPort, type DispatchReply } from './chat-dispatch.js';

/**
 * `POST /v1/responses` 真实分发处理器（add-openai-responses-api tasks.md 2.3/2.4/4.5，design D1/D9）。
 *
 * 处理链与 chat completions 同构（D1）：准入链（caller auth → model auth → RPM → 并发租约）
 * 已由 preHandler 完成；本处理器只负责：Responses 归一（protocol/responses-normalize.ts，
 * 含无状态裁决与字段策略）→ 会话键归一（复用 extractPromptFingerprint + resolveSessionKey，
 * 与 chat 同输入同 digest）→ 断连三信号接线 → DispatchService.dispatchRound 派发（同一
 * 派发链与字段白名单）→ 终态映射。租约由实例级生命周期钩子释放，本处理器不碰租约。
 *
 * 回程（D1）：
 * - 非流式：ResponsesBufferSink 缓冲上游 JSON 字节（不劫持响应），completed 后翻译为
 *   Responses 对象 reply.send；上游契约异常（tool_calls/空内容异常终态/坏 JSON）按 502
 *   `model_dispatch_upstream_error` 处理，不伪造文本完成（design D3）。
 * - 流式：ResponsesStreamSink 在上游 2xx 头到达时劫持并直出九段事件序列；已发头后的
 *   dispatch 级上游错误发 response.failed 后截断（D8），未发头走结构化错误信封。
 *
 * 终态映射（D8 表）：无可用身份 503 `model_dispatch_unavailable`+Retry-After（draft 码
 * identity_unavailable 不出口）；cancelled 静默/截断；timeout 504；上游 400 透传 400；
 * 上游 429 回程 429（显式 status/type 覆盖，OpenAI 客户端按 rate limit 重试——与 chat
 * 统一 502 的行为有意分歧，chat 已按 add-seat-dispatch 测试固化不动）；其余上游错误 502。
 *
 * 诚实标注（D3）：接受但未透传的采样字段写 `x-jupiter-unapplied-params` 头与一条结构化
 * info 日志；兼容开关丢弃的高级字段写 `x-jupiter-dropped-fields` 头；两者都不进派发请求。
 */

/** 非流式回程 sink：缓冲上游 JSON 字节，不劫持响应、不写客户端（AnthropicJsonSink 同构）。 */
class ResponsesBufferSink implements RoundContentSink {
  /** 非流式缓冲上限（字节，评审修复）：超限置 bufferExceeded、丢弃后续，内存有界。 */
  static readonly MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

  private readonly chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private exceeded = false;
  private headersSeen = false;
  private ended = false;

  onHeaders(_info: RoundContentHeaders): void {
    this.headersSeen = true;
  }

  write(chunk: Uint8Array): void {
    if (this.exceeded) return; // 超限丢弃：处理器按 bufferExceeded 走上游错误路径
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.byteLength;
    if (this.bufferedBytes > ResponsesBufferSink.MAX_BUFFERED_BYTES) {
      this.exceeded = true;
      this.chunks.length = 0; // 超限即放掉缓冲本体
    }
  }

  end(): void {
    this.ended = true;
  }

  /** 上游响应头是否已到达（2xx 必达；completed 但 false 属上游实现异常）。 */
  get upstreamSeen(): boolean {
    return this.headersSeen;
  }

  /** 缓冲是否超上限（处理器据此拒绝解析、按上游错误收尾）。 */
  get bufferExceeded(): boolean {
    return this.exceeded;
  }

  /** 缓冲字节解码为文本（终态后调用）。 */
  bodyText(): string {
    const total = this.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of this.chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }

  get complete(): boolean {
    return this.ended;
  }
}

/** responses 处理器依赖：调度端口、本地回合超时与兼容丢弃开关（与 chat 同款最小结构面）。 */
export interface ResponsesDispatchDeps {
  dispatch: ChatDispatchPort;
  /** 本地回合超时（毫秒）；超时路径 cancel agent 并按 504 收尾。 */
  roundTimeoutMs: number;
  /** RESPONSES_COMPAT_DROP_UNSUPPORTED 产物（默认 false 严格）；进归一的字段策略。 */
  dropUnsupported?: boolean;
}

/** DispatchRoundRequest 类型面收口（与 anthropic-messages 同款 re-export）。 */
export type { DispatchRoundRequest };

/** 502 上游契约异常的统一抛出（D3：tool_calls/空内容异常/坏 JSON 不伪造成功）。 */
function upstreamContractError(message: string): AppError {
  return new AppError(`model dispatch upstream error: ${message}`, {
    code: 'model_dispatch_upstream_error',
  });
}

/**
 * 创建 `/v1/responses` 处理器（真实分发版）。
 *
 * 诚实标注头在归一后立即写（成功与流式 hijack 经 getHeaders() 带出；纯错误路径的响应
 * 不含这些头——字段策略与错误无关）。归一 400 发生在派发之前，不消耗并发租约外的任何
 * 调度资源；租约由生命周期钩子在响应结束时释放。
 */
export function createResponsesDispatchHandler(
  deps: ResponsesDispatchDeps,
): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void> {
  const normalizeOptions: ResponsesNormalizeOptions = { dropUnsupported: deps.dropUnsupported === true };
  return async function handleResponses(request, reply) {
    const correlationId = request.correlationId;
    // 防御性身份守卫（chat 同款）：准入链保证 caller 存在，缺失即装配被破坏。
    const caller = request.caller;
    if (caller === undefined) {
      throw new AppError('caller identity missing in route handler', { code: 'internal_error' });
    }

    const normalized = normalizeResponsesRequest(request.body, normalizeOptions);

    // 诚实标注（D3/D6）：未透传采样字段与被丢弃高级字段的响应头 + 结构化日志（只记字段名）。
    if (normalized.unappliedParams.length > 0) {
      reply.header('x-jupiter-unapplied-params', normalized.unappliedParams.join(','));
    }
    if (normalized.droppedFields.length > 0) {
      reply.header('x-jupiter-dropped-fields', normalized.droppedFields.join(','));
    }
    if (normalized.unappliedParams.length > 0 || normalized.droppedFields.length > 0) {
      request.log.info(
        {
          correlation_id: correlationId,
          caller_id: caller.callerId,
          unapplied_params: normalized.unappliedParams,
          dropped_fields: normalized.droppedFields,
        },
        'responses params accepted but not forwarded',
      );
    }
    // 未知/扩展字段容忍忽略（D3）：debug 日志只记键名不记值。
    if (normalized.ignoredFields.length > 0) {
      request.log.debug(
        { correlation_id: correlationId, ignored_field_names: normalized.ignoredFields },
        'responses unknown fields ignored',
      );
    }

    // 会话键归一（D2.9）：指纹两段皆缺 → SchedulingInputError → 400，与 chat 同输入同 digest。
    const session = resolveSessionKey({
      callerId: caller.callerId,
      promptFingerprint: extractPromptFingerprint(normalized.messages),
    });

    // 断连信号（chat 同款三信号收敛一个 controller）。
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    const onReplyClosed = (): void => {
      if (!reply.raw.writableEnded) abort();
    };
    reply.raw.on('close', onReplyClosed);
    request.raw.on('aborted', abort);
    request.raw.on('error', abort);

    const stream = normalized.stream;
    const sink: RoundContentSink =
      stream
        ? new ResponsesStreamSink(reply, { model: normalized.model })
        : new ResponsesBufferSink();
    let outcome: DispatchOutcome;
    try {
      outcome = await deps.dispatch.dispatchRound({
        callerId: caller.callerId,
        model: normalized.model,
        correlationId,
        session,
        attemptId: `att_${randomUUID()}`,
        signal: controller.signal,
        timeoutMs: deps.roundTimeoutMs,
        messages: normalized.messages,
        stream,
        sink,
      });
    } catch (error) {
      if (error instanceof SchedulingUnavailableError) {
        throw new AppError('no available seat identity for this model', {
          code: 'model_dispatch_unavailable',
          retryAfter: error.retryAfterSeconds,
        });
      }
      throw error;
    } finally {
      request.raw.off('aborted', abort);
      request.raw.off('error', abort);
      reply.raw.off('close', onReplyClosed);
    }

    if (outcome.status === 'completed') {
      if (stream) {
        const streamSink = sink as ResponsesStreamSink;
        // completed 必然经过上游 sink 头（端口语义）；缺失属上游实现异常，按上游失败处理。
        if (!streamSink.upstreamHeadersSeen) {
          throw upstreamContractError('upstream stream never started');
        }
        const failedBeforeHeaders = streamSink.failedBeforeHeaders;
        if (failedBeforeHeaders !== null) {
          throw upstreamContractError(failedBeforeHeaders.message);
        }
        streamSink.end(); // 幂等兜底：agent 自然结束时已 finalize
        return reply;
      }
      // 非流式：缓冲 JSON → Responses 对象（tasks 2.1/2.2；契约异常走 502，不伪造完成）。
      const buffer = sink as ResponsesBufferSink;
      if (!buffer.upstreamSeen) {
        throw upstreamContractError('upstream completion never arrived');
      }
      // 缓冲超上限（评审修复）：拒绝解析按上游错误收尾，内存不随上游体积无界。
      if (buffer.bufferExceeded) {
        request.log.warn(
          { correlation_id: correlationId, model: normalized.model },
          'responses non-stream upstream body exceeded buffered cap',
        );
        throw upstreamContractError('upstream completion exceeded buffered cap');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.bodyText());
      } catch {
        throw upstreamContractError('upstream completion is not valid JSON');
      }
      const interpreted = chatCompletionToResponses(parsed, {
        responseId: `resp_${randomUUID()}`,
        messageId: `msg_${randomUUID()}`,
        fallbackCreatedAt: Math.floor(Date.now() / 1000),
        model: normalized.model,
      });
      if (interpreted.kind === 'anomaly') {
        throw upstreamContractError(interpreted.message);
      }
      return reply.code(200).send(interpreted.response);
    }

    if (outcome.status === 'cancelled') {
      // 客户端已断开：流式已发头由 sink 截断（不发终态事件，D9）；其余静默收尾。
      if (stream && sink instanceof ResponsesStreamSink && sink.headersSent) {
        sink.abortStream();
        return reply;
      }
      reply.hijack();
      reply.raw.end();
      return reply;
    }
    if (outcome.status === 'timeout') {
      // 已发头只能截断（流已开无法改状态码）；未发头走结构化 504。
      if (stream && sink instanceof ResponsesStreamSink && sink.headersSent) {
        sink.abortStream();
        return reply;
      }
      throw new AppError('model dispatch round timed out', { code: 'model_dispatch_timeout' });
    }
    if (outcome.status === 'upstream_error') {
      if (stream && sink instanceof ResponsesStreamSink && sink.headersSent) {
        // 已发头（D8）：发 response.failed 后截断；seat-agent 400 用 invalid_request 码。
        sink.failStream(resolveStreamFailure(outcome.httpStatus));
        return reply;
      }
      // seat-agent 400 是调用方输入问题（校验在 seat-agent 侧），透传 400 语义（chat 同款）。
      if (outcome.httpStatus === 400) {
        throw new AppError('upstream rejected the request payload', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      // 上游 429（D8 有意分歧）：Responses 回程 429 rate_limit_error，客户端按限速重试。
      if (outcome.httpStatus === 429) {
        throw new AppError('model dispatch upstream error', {
          code: 'model_dispatch_upstream_error',
          statusCode: 429,
          type: 'rate_limit_error',
        });
      }
      throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
    }
    // 'unavailable' 只在类型面存在（DispatchService 一律以异常表达），防御性收尾（chat 同款）。
    if (stream && sink instanceof ResponsesStreamSink && sink.headersSent) {
      sink.abortStream();
      return reply;
    }
    reply.hijack();
    reply.raw.end();
    return reply;
  };
}

/** dispatch 级上游错误的流中终态载荷（D8：code/message 摘要，不透出上游敏感文本）。 */
function resolveStreamFailure(httpStatus: number | undefined): ResponsesStreamError {
  return httpStatus === 400
    ? { code: 'invalid_request', message: 'upstream rejected the request payload' }
    : { code: 'model_dispatch_upstream_error', message: 'upstream stream failed' };
}

/** 结构面收口：DispatchReply 由 chat-dispatch 定义，responses 复用同一形状。 */
export type { DispatchReply };
