import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError } from '../errors.js';

/**
 * Anthropic 错误信封与平台错误码映射（add-anthropic-messages-api tasks.md 1.3，design D8）。
 *
 * `/v1/messages` 的全部错误响应（含本路由作用域内接住的 Fastify 框架错误）都渲染为
 * Anthropic 信封 `{type:'error',error:{type,message}}`；平台稳定码、request_id、堆栈与
 * cause MUST NOT 进入响应体，关联一律走响应头（correlationHook 已写 x-request-id 与
 * x-oneapi-request-id，本处理器只补 Anthropic 惯例头 `request-id`，不覆盖既有值）。
 * 映射表是 design D8 表的直接实现：每个内部码固定一个 Anthropic error type，
 * 表外码按 HTTP 状态兜底（4xx → invalid_request_error，5xx → api_error）。
 *
 * `invalid_request` 是 AppErrorInit 允许的注册表外带外码（chat-dispatch 先例），
 * 按构造时显式给的 statusCode 400 走 invalid_request_error。未分类 internal_error
 * 与非 AppError 的 5xx 回通用文案，堆栈与 cause 只进服务端日志（request.log.error）。
 */

/** Anthropic error type 的全集（D8 表右列）。 */
export type AnthropicErrorType =
  | 'authentication_error'
  | 'permission_error'
  | 'invalid_request_error'
  | 'rate_limit_error'
  | 'overloaded_error'
  | 'api_error';

/** 平台内部码 → Anthropic error type（D8 表逐行；表外码由 resolveAnthropicError 按状态兜底）。 */
const ANTHROPIC_TYPE_BY_CODE: Readonly<Record<string, AnthropicErrorType>> = {
  caller_api_key_required: 'authentication_error',
  caller_api_key_invalid: 'authentication_error',
  caller_disabled: 'permission_error',
  model_not_allowed: 'permission_error',
  source_ip_not_allowed: 'permission_error',
  invalid_request: 'invalid_request_error',
  unsupported_content: 'invalid_request_error',
  caller_rpm_limit_exceeded: 'rate_limit_error',
  caller_concurrency_limit_exceeded: 'rate_limit_error',
  admission_store_unavailable: 'overloaded_error',
  model_dispatch_unavailable: 'overloaded_error',
  model_dispatch_not_implemented: 'api_error',
  model_dispatch_upstream_error: 'api_error',
  model_dispatch_timeout: 'api_error',
  internal_error: 'api_error',
};

/** 未分类错误的通用文案：internal_error 与非 AppError 5xx 共用，绝不透出内部细节。 */
const GENERIC_INTERNAL_MESSAGE = 'internal server error';

/** 解析结果：错误处理器与流中 error 帧共用的渲染载荷。 */
export interface ResolvedAnthropicError {
  /** HTTP 状态码（AppError 注册表状态 / 框架错误自带状态 / 兜底 500）。 */
  statusCode: number;
  /** Anthropic error type（映射表或按状态兜底）。 */
  type: AnthropicErrorType;
  /** 安全消息：内部码直透 AppError 消息，未分类 5xx 回通用文案。 */
  message: string;
  /** 秒级 Retry-After（AppError 自带时透传，错误处理器写响应头）。 */
  retryAfter?: number;
}

/**
 * 平台错误 → Anthropic 信封载荷（D8 表 + 状态兜底）。
 * 非 AppError 的框架 4xx（404/415/JSON 解析）沿用框架状态与通用文案；其余一律 500。
 */
export function resolveAnthropicError(error: unknown): ResolvedAnthropicError {
  if (error instanceof AppError) {
    const type =
      ANTHROPIC_TYPE_BY_CODE[error.code] ??
      (error.statusCode < 500 ? 'invalid_request_error' : 'api_error');
    return {
      statusCode: error.statusCode,
      type,
      // internal_error 统一通用文案（表内映射到 api_error 的未分类分支）；
      // 其余注册内/带外码的消息是面向调用方的稳定文案，直透。
      message: error.code === 'internal_error' ? GENERIC_INTERNAL_MESSAGE : error.message,
      ...(error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {}),
    };
  }
  const frameworkStatus = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof frameworkStatus === 'number' && frameworkStatus >= 400 && frameworkStatus < 500) {
    return {
      statusCode: frameworkStatus,
      type: 'invalid_request_error',
      message: frameworkStatus === 404 ? 'route not found' : 'invalid request',
    };
  }
  return { statusCode: 500, type: 'api_error', message: GENERIC_INTERNAL_MESSAGE };
}

/**
 * `/v1/messages` 封装作用域的错误处理器（design D1：只在 Fastify 子作用域注册，
 * 全局 OpenAI 信封与 chat 路径零影响）。渲染 Anthropic 信封并保证三个关联头齐备。
 */
export function anthropicErrorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const resolved = resolveAnthropicError(error);
  const correlationId = request.correlationId;
  const appError = error instanceof AppError ? error : undefined;

  // 拒绝归因与全局处理器同口径：请求可观测钩子据 rejectionCode 记录失败原因（不含请求内容）。
  if (appError !== undefined) {
    request.rejectionCode = appError.code;
  }

  // 服务端排障日志与全局处理器同口径：带 cause 的 AppError 与非 AppError 5xx 落 error 级
  // 结构化日志（cause/堆栈只进日志）；无 cause 的 4xx 业务拒绝不重复落日志。
  const causeToLog = appError !== undefined ? appError.cause : error;
  if (appError?.cause != null || (appError === undefined && resolved.statusCode >= 500)) {
    request.log.error({ err: error, correlation_id: correlationId }, 'anthropic messages request failed');
  }

  if (resolved.retryAfter !== undefined) {
    reply.header('retry-after', String(Math.trunc(resolved.retryAfter)));
  }
  // 错误路径保证三关联头齐备；request-id 为 Anthropic 惯例名，不覆盖 correlationHook 既有值。
  reply.header('x-request-id', correlationId);
  reply.header('x-oneapi-request-id', correlationId);
  reply.header('request-id', correlationId);

  void reply.code(resolved.statusCode).send({
    type: 'error',
    error: { type: resolved.type, message: resolved.message },
  });
}
