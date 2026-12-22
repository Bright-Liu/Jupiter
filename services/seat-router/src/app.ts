import Fastify from 'fastify';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { correlationHook, generateCorrelationId } from './correlation.js';
import { AppError } from './errors.js';

/**
 * 统一错误响应体：OpenAI 兼容的 error 对象，含稳定错误码、可读消息与关联 ID。
 * 非计划内错误统一按 500 `internal_error` 返回，绝不透出堆栈或内部细节。
 * 服务端框架自身错误（如 404）的一期处理同样走这里；细分留给后续任务。
 */
export function errorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const requestId = request.correlationId ?? generateCorrelationId();
  const appError = error instanceof AppError ? error : undefined;

  // 非 AppError：Fastify 自身错误（未知路由 404、非法 JSON 400、媒体类型 415）自带 statusCode，
  // 沿用该状态并给稳定码；消息保持通用，绝不透出内部细节。其余仍按 500 internal_error。
  let statusCode = 500;
  let code = 'internal_error';
  let message = 'internal server error';
  let type = 'service_error';
  if (appError) {
    statusCode = appError.statusCode;
    code = appError.code;
    message = appError.message;
    type = appError.type;
  } else {
    const frameworkStatus = (error as { statusCode?: unknown } | null)?.statusCode;
    if (typeof frameworkStatus === 'number' && frameworkStatus >= 400 && frameworkStatus < 500) {
      statusCode = frameworkStatus;
      code = 'invalid_request';
      type = 'invalid_request_error';
      message = frameworkStatus === 404 ? 'route not found' : 'invalid request';
    }
  }

  const body = {
    error: {
      message,
      type,
      code,
      request_id: requestId,
    },
  };

  if (appError?.retryAfter !== undefined) {
    reply.header('retry-after', String(Math.trunc(appError.retryAfter)));
  }
  // 错误路径也保证两个关联 ID 响应头存在（正常路径已由 correlationHook 写入）。
  reply.header('x-request-id', requestId);
  reply.header('x-oneapi-request-id', requestId);

  void reply.status(statusCode).send(body);
}

/** 组装 Fastify 应用：先挂关联 ID 钩子，再挂错误处理器与路由。 */
export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', correlationHook);
  app.setErrorHandler(errorHandler);
  app.get('/health/live', async () => ({ status: 'ok' }));
  return app;
}
