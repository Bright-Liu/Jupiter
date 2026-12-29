import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';

import { AppError } from '../errors.js';
import { resolveSessionKey } from '../scheduling/session-resolver.js';
import { SchedulingUnavailableError } from '../scheduling/scheduling-errors.js';
import type { DispatchOutcome, DispatchRoundRequest } from '../scheduling/dispatch-service.js';
import { AnthropicJsonSink, AnthropicTranslateSink, classifyStreamError } from './anthropic-sink.js';
import {
  assertModelString,
  guardAnthropicVersion,
  guardMaxTokens,
  guardSamplingParams,
  toCanonicalMessages,
  buildMessageEnvelope,
  mapOpenAiUsage,
  parseUpstreamCompletion,
  type AnthropicMessagesBody,
} from './anthropic-translate.js';
import { extractPromptFingerprint, type ChatDispatchPort } from './chat-dispatch.js';

/**
 * `POST /v1/messages` Anthropic Messages 兼容面（add-anthropic-messages-api）。
 *
 * 文件分工（design D1/D2）：
 * - anthropicCredentialNormalizer：双头凭据归一 preHandler（tasks 2.1）——挂在既有
 *   admission 之前，把 `x-api-key` 合成为 `Authorization: Bearer`，之后全部校验
 *   （sk-seat 形态、哈希点查、caller 状态、来源 CIDR、模型 pattern）复用
 *   `createCallerAuthHook`，不为 Anthropic 复制任何密钥逻辑。
 * - createAnthropicMessagesHandler：处理器工厂（tasks 2.4/3.1/3.2/4.x）——守卫、
 *   转换、会话键、断连信号、DispatchService 派发与终态映射，复用 chat-dispatch 的
 *   同一套端口与语义；纯转换在 anthropic-translate.ts，错误信封在
 *   anthropic-errors.ts，回程 sink 在 anthropic-sink.ts。
 *
 * 处理链与 chat completions 同构（design D3/D9）：准入链（caller auth → model auth →
 * RPM → 并发租约）已由 preHandler 完成；处理器内做版本裁决、messages/max_tokens/
 * 采样参数守卫与块类型转换（400 与 chat 同口径消耗 RPM）；`model` 缺失/非字符串由
 * 准入层 modelAuthGuard 403 拒绝，处理器只留防御断言。租约由实例级生命周期钩子释放，
 * 处理器不碰租约。
 */

/**
 * 双头凭据归一 preHandler（D2）。极简：只改写头，不做任何校验与密钥查询。
 */
export async function anthropicCredentialNormalizer(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  if (typeof request.headers.authorization === 'string') return;
  const apiKey = request.headers['x-api-key'];
  // 空白头视同缺失（D2「x-api-key 为空时不构造」）：合成 `Bearer ` 加纯空白没有意义，
  // 让缺头路径统一走 caller_api_key_required。
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    request.headers.authorization = `Bearer ${apiKey}`;
  }
}

/** messages 处理器依赖：调度端口与本地回合超时（与 chat 同款最小结构面）。 */
export interface AnthropicMessagesDeps {
  dispatch: ChatDispatchPort;
  /** 本地回合超时（毫秒）；超时路径 cancel agent 并按 504 收尾。 */
  roundTimeoutMs: number;
}

/** Anthropic 惯例关联响应头名（D9：成功与错误都写，不覆盖 correlationHook 既有值）。 */
const ANTHROPIC_REQUEST_ID_HEADER = 'request-id';

/**
 * 创建 `/v1/messages` 处理器（真实分发版）。
 *
 * 终态映射（tasks 4.1，与 chat-dispatch 同构，全部经 Anthropic 信封渲染）：
 * - completed：非流式解析上游 JSON 渲染 Message 信封；流式由 sink 直出（已 hijack）。
 * - 无可用身份（SchedulingUnavailableError）：503 `model_dispatch_unavailable` + Retry-After。
 * - cancelled：客户端已断开；sink 已开始则截断（不补 message_stop），否则静默收尾。
 * - timeout：504 `model_dispatch_timeout`；sink 已开始则截断。
 * - upstream_error：502 `model_dispatch_upstream_error`；seat-agent 400 透传 400；
 *   流中 error 帧在头未发出时转结构化 JSON 错误，已发出时由 sink 发 event:error。
 */
export function createAnthropicMessagesHandler(
  deps: AnthropicMessagesDeps,
): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void> {
  return async function handleAnthropicMessages(request, reply) {
    const correlationId = request.correlationId;
    // 防御性身份守卫（chat 同款）：准入链保证 caller 存在，缺失即装配被破坏。
    const caller = request.caller;
    if (caller === undefined) {
      throw new AppError('caller identity missing in route handler', { code: 'internal_error' });
    }

    const body = (request.body ?? {}) as AnthropicMessagesBody;
    // 处理器守卫顺序（D3）：版本 → messages → max_tokens → 采样参数 → 转换（块类型）。
    guardAnthropicVersion(request.headers['anthropic-version']);
    guardMaxTokens(body);
    guardSamplingParams(body);
    const model = assertModelString(body);
    const conversion = toCanonicalMessages(body);
    const stream = body.stream === true;

    // D5 日志红线：只允许记录块类型计数，不落块原文。
    if (conversion.toolBlocksDegraded > 0 || conversion.thinkingBlocksDropped > 0) {
      request.log.info(
        {
          correlation_id: correlationId,
          tool_blocks_degraded: conversion.toolBlocksDegraded,
          thinking_blocks_dropped: conversion.thinkingBlocksDropped,
        },
        'anthropic content blocks degraded',
      );
    }

    // 会话键归一（D9）：system 已提升为首条 system 消息，指纹提取无需修改即可工作；
    // Anthropic 多轮请求与同内容 chat 请求得到相同 sessionKey 口径。
    const session = resolveSessionKey({
      callerId: caller.callerId,
      promptFingerprint: extractPromptFingerprint(conversion.messages),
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

    const sink = stream
      ? new AnthropicTranslateSink(reply, model, correlationId, (resolved) => {
          // 上游错误帧原文只进服务端日志（脱敏纪律：响应体/事件帧出固定文案，评审修复）。
          request.log.warn(
            {
              correlation_id: correlationId,
              model,
              upstream_error_type: resolved.type,
              ...(resolved.upstreamMessage !== undefined ? { upstream_message: resolved.upstreamMessage } : {}),
            },
            'anthropic upstream error frame in stream',
          );
        })
      : new AnthropicJsonSink();
    let outcome: DispatchOutcome;
    try {
      outcome = await deps.dispatch.dispatchRound({
        callerId: caller.callerId,
        model,
        correlationId,
        session,
        attemptId: `att_${randomUUID()}`,
        signal: controller.signal,
        timeoutMs: deps.roundTimeoutMs,
        messages: conversion.messages,
        stream,
        sink,
        // tasks 3.4：流式固定注入 include_usage（chat 路径不传，请求体不变）。
        ...(stream ? { streamOptions: { includeUsage: true } } : {}),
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
      // 流中 error 帧（头未发出）：转结构化 JSON 错误信封（tasks 4.4）。
      if (stream && sink instanceof AnthropicTranslateSink && sink.pendingError !== null) {
        const pending = sink.pendingError;
        throw pending.type === 'overloaded_error'
          ? new AppError(pending.message, { code: 'model_dispatch_unavailable' })
          : new AppError(pending.message, { code: 'model_dispatch_upstream_error' });
      }
      if (stream) {
        if (!(sink instanceof AnthropicTranslateSink) || !sink.upstreamHeadersSeen) {
          // completed 必然经过上游 sink 头（端口语义）；未到达属上游实现异常。
          throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
        }
        sink.end(); // 幂等兜底：agent 自然结束时已 finalize
        return reply;
      }
      // 非流式：解析上游 OpenAI JSON → Anthropic Message 信封（tasks 3.1）。
      if (!(sink instanceof AnthropicJsonSink) || !sink.upstreamSeen) {
        throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
      }
      // 缓冲超上限（评审修复）：拒绝解析、按上游错误收尾，内存不随慢/大上游无界。
      if (sink.bufferExceeded) {
        request.log.warn(
          { correlation_id: correlationId, model },
          'anthropic non-stream upstream body exceeded buffered cap',
        );
        throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
      }
      const parsed = parseUpstreamCompletion(sink.bodyText());
      if (parsed === null) {
        throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
      }
      // 上游完全没有 usage 时信封仍含诚实零值（D6），并按 correlationId 记 warn 排障。
      const usageProvided =
        typeof parsed.usage === 'object' &&
        parsed.usage !== null &&
        Object.keys(parsed.usage as object).length > 0;
      if (!usageProvided) {
        request.log.warn(
          { correlation_id: correlationId, model },
          'anthropic round completed without upstream usage; reporting honest zeros',
        );
      }
      reply.header(ANTHROPIC_REQUEST_ID_HEADER, correlationId);
      return reply.code(200).send(
        buildMessageEnvelope({
          id: `msg_${randomUUID()}`,
          model, // 回显请求 model（D6：不被上游 chunk 的 model 覆盖）
          text: parsed.text,
          finishReason: parsed.finishReason,
          usage: mapOpenAiUsage(parsed.usage),
        }),
      );
    }

    if (outcome.status === 'cancelled') {
      // 客户端已断开：已发头由 sink 截断（不补 message_stop，tasks 4.3）；未发头静默收尾。
      if (stream && sink instanceof AnthropicTranslateSink && sink.headersSent) {
        sink.abortStream();
        return reply;
      }
      reply.hijack();
      reply.raw.end();
      return reply;
    }
    if (outcome.status === 'timeout') {
      // 已发头只能截断（流已开无法改状态码）；未发头走结构化 504（非流式 sink 不写客户端，
      // Fastify 响应未被劫持，错误信封可正常渲染）。
      if (stream && sink instanceof AnthropicTranslateSink && sink.headersSent) {
        sink.abortStream();
        return reply;
      }
      throw new AppError('model dispatch round timed out', { code: 'model_dispatch_timeout' });
    }
    if (outcome.status === 'upstream_error') {
      // 上游错误原文（outcome.upstreamMessage）只进服务端日志，对外一律固定文案
      //（与 chat/responses 面脱敏纪律对齐，评审修复）。
      if (outcome.upstreamMessage !== undefined) {
        request.log.warn(
          {
            correlation_id: correlationId,
            model,
            http_status: outcome.httpStatus,
            upstream_message: outcome.upstreamMessage,
          },
          'anthropic round ended with upstream error',
        );
      }
      if (stream && sink instanceof AnthropicTranslateSink) {
        if (sink.headersSent) {
          // 已发头：event:error + Anthropic error data 后终止，不补 message_stop（4.4）。
          sink.failStream(
            classifyStreamError({
              type: outcome.httpStatus === 429 ? 'overloaded_error' : 'api_error',
              message: outcome.upstreamMessage ?? 'upstream stream failed',
            }),
          );
          return reply;
        }
        if (sink.pendingError !== null) {
          const pending = sink.pendingError;
          throw pending.type === 'overloaded_error'
            ? new AppError(pending.message, { code: 'model_dispatch_unavailable' })
            : new AppError(pending.message, { code: 'model_dispatch_upstream_error' });
        }
      }
      // seat-agent 400 是调用方输入问题（校验在 seat-agent 侧），透传 400 语义（chat 同款）。
      if (outcome.httpStatus === 400) {
        throw new AppError('upstream rejected the request payload', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
    }
    // 'unavailable' 只在类型面存在（DispatchService 一律以异常表达），防御性收尾（chat 同款）。
    if (!(stream && sink instanceof AnthropicTranslateSink && sink.headersSent)) {
      reply.hijack();
    }
    reply.raw.end();
    return reply;
  };
}

/** DispatchRoundRequest 类型面收口：转换产物直接作为 messages 下发。 */
export type { DispatchRoundRequest };

