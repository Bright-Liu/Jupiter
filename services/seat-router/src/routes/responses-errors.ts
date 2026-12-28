import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError } from '../errors.js';
import { ResponsesInvalidRequestError } from '../protocol/responses-normalize.js';

/**
 * Responses 错误信封与路由级 errorHandler（add-openai-responses-api tasks.md 4.2/4.3，design D8）。
 *
 * `/v1/responses` 的全部错误响应（含本路由作用域内接住的 preHandler 与 Fastify 框架错误）
 * 都渲染为 OpenAI 信封 `{error:{message,type,code,param,request_id}}`：param 为违规字段
 * 路径（Responses 归一校验错误携带）或 null，request_id 为平台关联扩展。
 *
 * 作用域纪律（design D8 评审裁定）：本处理器在 `/v1/responses` 的 Fastify 封装插件作用域
 * 内注册，shared/admission 全局信封零改动——chat 路径与 assistant-adapter 既有信封断言
 * 零影响（proposal Non-goals 的明确承诺）。correlation 响应头、rejectionCode 归因与
 * cause 排障日志逻辑与全局处理器同口径（复用共享 AppError，不复制准入链）。
 *
 * type 表（D8）：401 → authentication_error、429 → rate_limit_error、其余 4xx →
 * invalid_request_error、5xx → service_error；AppError 构造时显式给的非默认 type 仍最高
 * 优先（以「显式 type ≠ 按状态默认 type」识别）。draft 码 identity_unavailable MUST NOT
 * 出现：无身份语义由处理器抛已注册的 model_dispatch_unavailable（503）承载。
 */

/** Responses error type 全集（D8 表右列）。 */
export type ResponsesErrorType =
  | 'authentication_error'
  | 'invalid_request_error'
  | 'rate_limit_error'
  | 'service_error';

/** 按状态推导的默认 type（AppError 构造器同款口径，用于识别显式覆盖）。 */
function statusDefaultType(statusCode: number): ResponsesErrorType {
  return statusCode < 500 ? 'invalid_request_error' : 'service_error';
}

/**
 * Responses 面 type 解析（D8）：
 * 1. AppError 显式给出的非默认 type 最高优先（如上游 429 处理器显式构造 rate_limit_error）；
 * 2. 否则 401 → authentication_error、429 → rate_limit_error（准入层构造的 401/429 错误
 *    携带状态默认 type，在此统一细化）；
 * 3. 其余按状态默认（4xx invalid_request_error / 5xx service_error）。
 */
function resolveResponsesType(statusCode: number, appError: AppError | undefined): ResponsesErrorType {
  if (appError !== undefined && appError.type !== statusDefaultType(appError.statusCode)) {
    return appError.type as ResponsesErrorType;
  }
  if (statusCode === 401) return 'authentication_error';
  if (statusCode === 429) return 'rate_limit_error';
  return statusDefaultType(statusCode);
}

/** param 提取：归一校验错误携带字段路径；其余（含框架错误）一律 null。 */
function resolveParam(error: unknown): string | null {
  return error instanceof ResponsesInvalidRequestError ? error.param : null;
}

/** 未分类错误的通用文案：internal_error 与非 AppError 5xx 共用，绝不透出内部细节。 */
const GENERIC_INTERNAL_MESSAGE = 'internal server error';

/** 解析结果：错误处理器的渲染载荷（错误体五字段 + Retry-After）。 */
export interface ResolvedResponsesError {
  statusCode: number;
  type: ResponsesErrorType;
  code: string;
  message: string;
  param: string | null;
  retryAfter?: number;
}

/**
 * 平台错误 → OpenAI 信封载荷（D8 映射表）。
 * 非 AppError 的框架 4xx（404/415/JSON 解析）沿用框架状态与通用文案；其余一律 500。
 */
export function resolveResponsesError(error: unknown): ResolvedResponsesError {
  if (error instanceof AppError) {
    return {
      statusCode: error.statusCode,
      type: resolveResponsesType(error.statusCode, error),
      code: error.code,
      // internal_error 统一通用文案；其余注册内/带外码的消息是面向调用方的稳定文案，直透。
      message: error.code === 'internal_error' ? GENERIC_INTERNAL_MESSAGE : error.message,
      param: resolveParam(error),
      ...(error.retryAfter !== undefined ? { retryAfter: error.retryAfter } : {}),
    };
  }
  const frameworkStatus = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof frameworkStatus === 'number' && frameworkStatus >= 400 && frameworkStatus < 500) {
    return {
      statusCode: frameworkStatus,
      type: 'invalid_request_error',
      code: 'invalid_request',
      message: frameworkStatus === 404 ? 'route not found' : 'invalid request',
      param: null,
    };
  }
  return {
    statusCode: 500,
    type: 'service_error',
    code: 'internal_error',
    message: GENERIC_INTERNAL_MESSAGE,
    param: null,
  };
}

/**
 * `/v1/responses` 封装作用域的错误处理器（design D8：只在 Fastify 子作用域注册，
 * 覆盖该路由含 preHandler 抛出的错误；全局 OpenAI 信封与 chat 路径零影响）。
 */
export function responsesErrorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const resolved = resolveResponsesError(error);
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
    request.log.error({ err: error, correlation_id: correlationId }, 'responses request failed');
  }

  if (resolved.retryAfter !== undefined) {
    reply.header('retry-after', String(Math.trunc(resolved.retryAfter)));
  }
  // 错误路径保证两个关联 ID 响应头存在（correlationHook 已写，此处兜底）。
  reply.header('x-request-id', correlationId);
  reply.header('x-oneapi-request-id', correlationId);

  void reply.code(resolved.statusCode).send({
    error: {
      message: resolved.message,
      type: resolved.type,
      code: resolved.code,
      param: resolved.param,
      request_id: correlationId,
    },
  });
}
