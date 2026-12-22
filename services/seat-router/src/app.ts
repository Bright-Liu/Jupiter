import Fastify from 'fastify';

import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { AdmissionHook } from './admission/pipeline.js';
import { correlationHook, generateCorrelationId } from './correlation.js';
import { registerHealthRoutes, type HealthCheckers } from './health/routes.js';
import { AppError } from './errors.js';
import { attachRequestObservability, registerMetricsRoute, type ServiceMetrics } from './observability/metrics.js';

/**
 * 统一错误响应体：OpenAI 兼容的 error 对象，含稳定错误码、可读消息与关联 ID。
 * 非计划内错误统一按 500 `internal_error` 返回，绝不透出堆栈或内部细节。
/**
 * 服务端框架自身错误（如 404）的一期处理同样走这里；细分留给后续任务。
 * 稳定错误码同时写入请求上下文（rejectionCode），供请求可观测钩子在日志中记录失败原因
 * （specs/platform-operations「鉴权失败日志」场景：关联 ID、来源 IP、失败原因与时间）。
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

  void reply.status(statusCode).send(body);
}

/** buildApp 装配选项：全部缺省时行为与既有单测预期一致（无日志输出、ready fail closed）。 */
export interface BuildAppOptions {
  /** pino 日志实例（redact.ts 工厂产出，脱敏管道内置）；缺省保持静默（logger:false）。 */
  logger?: FastifyBaseLogger;
  /** 健康检查依赖探针；缺省时 /health/ready 恒 503（fail closed，见 health/routes.ts）。 */
  health?: HealthCheckers;
  /** 指标注册表；提供时注册 /metrics 与请求可观测钩子（请求日志 + 指标埋点）。 */
  metrics?: ServiceMetrics;
}

/** 组装 Fastify 应用：先挂关联 ID 钩子，再挂错误处理器、健康检查与路由。 */
export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    // 一期默认静默；注入 logger 时关闭 Fastify 自带的 req/res 逐请求日志，
    // 请求日志由 attachRequestObservability 的 onResponse 钩子统一输出（带 caller_id 与关联 ID）。
    loggerInstance: options.logger,
    disableRequestLogging: options.logger !== undefined,
  });
  app.addHook('onRequest', correlationHook);
  app.setErrorHandler(errorHandler);
  registerHealthRoutes(app, options.health);
  if (options.metrics) {
    registerMetricsRoute(app, options.metrics);
    attachRequestObservability(app, { metrics: options.metrics, logger: options.logger });
  }
  return app;
}

/** 一期承接的推理路由（design §4：生产 handler 由后续 change 提供）。 */
export const INFERENCE_ROUTE_PATHS: readonly string[] = [
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
];

export interface InferenceRouteDeps {
  /** 完整准入 preHandler（pipeline.ts：caller auth → model auth → RPM → 并发租约）。 */
  admission: AdmissionHook;
}

/**
 * 注册推理路由的 501 占位 handler（brief Task 7 Step 4）。
 *
 * 通过完整准入链（含并发租约建立）后，明确返回 501 `model_dispatch_not_implemented`，
 * 绝不伪造模型成功响应；租约由生命周期钩子在响应结束时释放（onResponse/onError）。
 * 501 错误码已在 errors.ts 注册表（Task 1），非 429/503 故不携带 Retry-After。
 */
export function registerInferenceRoutes(app: FastifyInstance, deps: InferenceRouteDeps): void {
  for (const path of INFERENCE_ROUTE_PATHS) {
    app.post(path, { preHandler: deps.admission }, async () => {
      throw new AppError('model dispatch is not implemented yet', {
        code: 'model_dispatch_not_implemented',
      });
    });
  }
}
