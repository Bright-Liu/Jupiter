import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError } from './errors.js';
import { generateCorrelationId } from './correlation.js';

/**
 * 统一错误响应体：OpenAI 兼容的 error 对象，含稳定错误码、可读消息与关联 ID。
 * 非计划内错误统一按 500 `internal_error` 返回，绝不透出堆栈或内部细节。
 * 服务端框架自身错误（如 404）的一期处理同样走这里；细分留给后续任务。
 * 稳定错误码同时写入请求上下文（rejectionCode），供请求可观测钩子在日志中记录失败原因
 * （specs/platform-operations「鉴权失败日志」场景：关联 ID、来源 IP、失败原因与时间）。
 * 依赖故障（AppError 带 cause）与非计划内 500 还会经 request.log.error 落一条结构化
 * 排障日志：AppError.cause 只在服务端日志侧出现，绝不进响应体（见下方日志块注释）。
 *
 * 本文件是运行时正本（自 services/seat-router/src/app.ts 的 errorHandler 函数体逐字迁入，
 * AppError/generateCorrelationId 改从本包内部导入）；app.ts 改为 re-export，行为零变化。
 */
declare module 'fastify' {
  interface FastifyRequest {
    /** 本次请求被拒的稳定错误码；仅在错误处理器接管过时存在。 */
    rejectionCode?: string;
  }
}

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
  // 拒绝归因：请求可观测钩子据此在请求日志中记录失败原因（错误码不含任何请求内容）。
  request.rejectionCode = code;

  if (appError?.retryAfter !== undefined) {
    reply.header('retry-after', String(Math.trunc(appError.retryAfter)));
  }
  // 错误路径也保证两个关联 ID 响应头存在（正常路径已由 correlationHook 写入）。
  reply.header('x-request-id', requestId);
  reply.header('x-oneapi-request-id', requestId);

  // 服务端排障日志：fail-closed 事故的根因落点。buildApp 注入 logger 时关闭了 Fastify
  // 自带的逐请求与错误日志（services/seat-router/src/app.ts 的 disableRequestLogging: true），
  // 错误处理器若只写 rejectionCode，AppError.cause 里的底层异常（PG/Redis 故障）会被整体丢弃。
  // 因此发送响应前，对两类错误用 request.log.error 落一条结构化记录：
  // - 带 cause 的 AppError：依赖故障，无论状态码（429/503 限流器与鉴权存储故障都要能查根因）；
  // - 非 AppError 的 500 internal_error：计划外异常本体（框架类 4xx 不属于此类）。
  // 无 cause 的 4xx 业务拒绝（鉴权失败、限额拒绝、404/非法 JSON）不落 error 级日志：
  // 请求可观测钩子已记录 rejectionCode，再记一份只是噪音。
  // request.log 在 Fastify 里总是存在：即使 app 以 logger: false 启动，Fastify 也会给每个
  // 请求挂一个走 stdout 的默认 pino 实例，这里调用不会因「未注入 logger」而炸。
  // err 是 pino 约定的错误字段键（err 序列化器产出 stack），绝不同步进响应体。
  const causeToLog = appError ? appError.cause : error;
  // 「非空」按 != null 判定：undefined（未传 cause）与 null（无根因可看）都不落日志。
  if (appError ? causeToLog != null : statusCode === 500) {
    request.log.error(
      {
        event: 'admission_error',
        err: causeToLog,
        code,
        correlation_id: requestId,
      },
      'admission error',
    );
  }

  void reply.status(statusCode).send(body);
}
