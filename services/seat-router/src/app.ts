import Fastify from 'fastify';

import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { errorHandler } from '@jupiter/admission';
import type { AdmissionHook } from './admission/pipeline.js';
import { correlationHook } from './correlation.js';
import { registerHealthRoutes, type HealthCheckers } from './health/routes.js';
import { AppError } from './errors.js';
import { attachRequestObservability, registerMetricsRoute, type ServiceMetrics } from './observability/metrics.js';
import { anthropicCredentialNormalizer } from './routes/anthropic-messages.js';
import { anthropicErrorHandler } from './routes/anthropic-errors.js';
import { responsesErrorHandler } from './routes/responses-errors.js';

/**
 * 统一错误响应体：OpenAI 兼容的 error 对象，含稳定错误码、可读消息与关联 ID。
 * 非计划内错误统一按 500 `internal_error` 返回，绝不透出堆栈或内部细节。
 * 服务端框架自身错误（如 404）的一期处理同样走这里；细分留给后续任务。
 * 稳定错误码同时写入请求上下文（rejectionCode），供请求可观测钩子在日志中记录失败原因
 * （specs/platform-operations「鉴权失败日志」场景：关联 ID、来源 IP、失败原因与时间）。
 *
 * errorHandler 的运行时正本已迁至 @jupiter/admission（shared/admission/src/error-handler.ts）；
 * 此处 re-export 保持既有导入路径（./app.js）与导出面不变。
 */
declare module 'fastify' {
  interface FastifyRequest {
    /** 本次请求被拒的稳定错误码；仅在错误处理器接管过时存在。 */
    rejectionCode?: string;
  }
}

export { errorHandler };

/** buildApp 装配选项：全部缺省时行为与既有单测预期一致（无日志输出、ready fail closed）。 */
export interface BuildAppOptions {
  /** pino 日志实例（redact.ts 工厂产出，脱敏管道内置）；缺省保持静默（logger:false）。 */
  logger?: FastifyBaseLogger;
  /** 健康检查依赖探针；缺省时 /health/ready 恒 503（fail closed，见 health/routes.ts）。 */
  health?: HealthCheckers;
  /** 指标注册表；提供时注册 /metrics 与请求可观测钩子（请求日志 + 指标埋点）。 */
  metrics?: ServiceMetrics;
  /**
   * 请求体上限（字节）。缺省 32 MiB——Fastify 自身默认 1 MiB 会把长上下文请求
   * 整体 413（/v1/messages 面向 Claude Code 直连，每轮重放全量上下文，历史稍大
   * 即超 1 MiB，评审 P1）。env 接线（REQUEST_BODY_LIMIT_BYTES）由 server.ts/config.ts
   * 传入；直接调 buildApp 的测试不传即取本缺省。
   */
  bodyLimit?: number;
  /** 可信代理网段（TRUSTED_PROXY_CIDRS）：请求日志 source_ip 与鉴权/审计同口径解析。 */
  trustedProxyCidrs?: readonly string[];
}

/** 请求体缺省上限：32 MiB（buildApp 注释见 BuildAppOptions.bodyLimit）。 */
export const DEFAULT_REQUEST_BODY_LIMIT_BYTES = 32 * 1024 * 1024;

/** 组装 Fastify 应用：先挂关联 ID 钩子，再挂错误处理器、健康检查与路由。 */
export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    // 一期默认静默；注入 logger 时关闭 Fastify 自带的 req/res 逐请求日志，
    // 请求日志由 attachRequestObservability 的 onResponse 钩子统一输出（带 caller_id 与关联 ID）。
    loggerInstance: options.logger,
    disableRequestLogging: options.logger !== undefined,
    // 覆盖框架默认 1 MiB（评审 P1）：长上下文直连面按 32 MiB 起，超限走 413。
    bodyLimit: options.bodyLimit ?? DEFAULT_REQUEST_BODY_LIMIT_BYTES,
  });
  app.addHook('onRequest', correlationHook);
  app.setErrorHandler(errorHandler);
  registerHealthRoutes(app, options.health);
  if (options.metrics) {
    registerMetricsRoute(app, options.metrics);
    attachRequestObservability(app, {
      metrics: options.metrics,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      ...(options.trustedProxyCidrs !== undefined ? { trustedProxyCidrs: options.trustedProxyCidrs } : {}),
    });
  }
  return app;
}

/** 一期承接的推理路由（design §4）。chat completions 由 add-seat-dispatch 接真实分发。 */
export const INFERENCE_ROUTE_PATHS: readonly string[] = [
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
];

export interface InferenceRouteDeps {
  /** 完整准入 preHandler（pipeline.ts：caller auth → model auth → RPM → 并发租约）。 */
  admission: AdmissionHook;
  /**
   * chat completions 真实分发处理器（routes/chat-dispatch.ts 工厂产物）。
   * 缺省时该路径维持 501 占位——seat-agent 连接配置（SEAT_AGENT_URL/TOKEN）未装配的
   * 部署态按占位运行，回滚开关与灰度顺序都落在装配层（server.ts）。
   * `/v1/responses` 由可选 responses 处理器承接（add-openai-responses-api）。
   */
  dispatch?: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void>;
  /**
   * `/v1/messages` Anthropic 兼容面处理器（routes/anthropic-messages.ts 工厂产物）。
   * 缺省时与 chat 同语义占位：通过准入后在 Anthropic 作用域内渲染 501 + api_error
   * （design D1：不另造「messages 永远占位」分支）。
   */
  anthropicDispatch?: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void>;
  /**
   * `/v1/responses` OpenAI Responses 兼容面处理器（routes/responses-dispatch.ts 工厂产物，
   * add-openai-responses-api）。缺省时维持 501 占位（占位错误同样经本路由的 Responses
   * 信封渲染——param:null，design D8：全路由错误信封统一）。
   */
  responses?: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void>;
}

/** 501 占位 handler（brief Task 7 Step 4）：通过完整准入链后明确拒绝，绝不伪造成功。 */
function placeholderHandler(): () => Promise<never> {
  return async () => {
    throw new AppError('model dispatch is not implemented yet', {
      code: 'model_dispatch_not_implemented',
    });
  };
}

/**
 * 注册推理路由：chat completions 装配了分发处理器时走真实分发，否则 501 占位；
 * `/v1/messages` 在 Fastify 封装插件作用域内注册（design D1）：双头归一 + 同一准入链
 * 作 preHandler，作用域错误处理器换成 Anthropic 信封——只作用于本路由，全局 OpenAI
 * 信封与 chat 路径零影响；其余入口恒为占位。租约由生命周期钩子在响应结束时释放。
 */
export function registerInferenceRoutes(app: FastifyInstance, deps: InferenceRouteDeps): void {
  const placeholder = placeholderHandler();
  for (const path of INFERENCE_ROUTE_PATHS) {
    if (path === '/v1/messages') {
      const handler = deps.anthropicDispatch ?? placeholder;
      app.register(async function anthropicMessagesScope(scope) {
        scope.setErrorHandler(anthropicErrorHandler);
        scope.post(path, { preHandler: [anthropicCredentialNormalizer, deps.admission] }, handler);
      });
      continue;
    }
    if (path === '/v1/responses') {
      const handler = deps.responses ?? placeholder;
      app.register(async function responsesScope(scope) {
        // 路由级 errorHandler（design D8 评审裁定）：Responses OpenAI 信封
        // `{error:{message,type,code,param,request_id}}` 只作用于本路由（含 preHandler
        // 抛出的准入错误），shared/admission 全局信封与 chat 路径零影响。
        scope.setErrorHandler(responsesErrorHandler);
        scope.post(path, { preHandler: deps.admission }, handler);
      });
      continue;
    }
    const isChatCompletions = path === '/v1/chat/completions';
    const handler = isChatCompletions && deps.dispatch !== undefined ? deps.dispatch : placeholder;
    app.post(path, { preHandler: deps.admission }, handler);
  }
}
