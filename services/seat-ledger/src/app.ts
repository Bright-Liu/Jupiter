import Fastify from 'fastify';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { registerAggregateRoutes } from './routes/aggregate.js';
import { registerAttemptRoutes } from './routes/attempts.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerIngestRoutes } from './routes/ingest.js';
import { registerReconciliationRoutes } from './routes/reconciliation.js';
import { registerSnapshotRoutes } from './routes/snapshots.js';
import type { LedgerConfig } from './config.js';
import { AppError } from './errors.js';
import { buildLoggerOptions } from './logging.js';
import { createLedgerMetrics, type LedgerMetrics } from './metrics.js';

/** buildApp 的依赖注入集合：配置与台账连接池由调用方（入口或测试）提供。 */
export interface BuildAppDeps {
  config: LedgerConfig;
  pool: Pool;
  /** Prometheus 指标集；缺省现场创建。server 传入自己的实例以接 LedgerClient。 */
  metrics?: LedgerMetrics;
  /** /metrics 渲染前回调：把 LedgerClient 计数快照同步进指标（server 接线）。 */
  syncMetrics?: () => void;
  /** 结构化日志写出流（tasks 4.1 测试注入捕获）；缺省 stdout。 */
  loggerStream?: { write(chunk: string): void };
}

/**
 * 组装 Fastify 应用：挂健康/指标端点与台账查询路由（鉴权 + 分页上限），数据库
 * 依赖经 buildApp({ config, pool }) 注入，测试用 fastify.inject 即可覆盖，无需
 * 监听端口。
 *
 * 日志脱敏边界（task 10 + tasks 4.1）：logger 开启结构化 JSON（src/logging.ts），
 * redact authorization/cookie/req.body/req.query，req 序列化剥查询串，err 序列化
 * 过 redactText；request id 从 x-request-id 读入并回写响应头。错误响应体只含
 * message/code/request_id，不回显原始错误内容。
 *
 * 错误响应统一为 `{ error: { message, code, request_id } }`；AppError 按其
 * statusCode 渲染，其余一律 500 internal_error 且不回显原始错误内容。
 */
export function buildApp(deps: BuildAppDeps): FastifyInstance {
  // bodyLimit 来自 LEDGER_BODY_LIMIT_BYTES（tasks 1.4/1.7）：超限的 413 保留
  // 框架响应语义，错误处理器对框架层 4xx 原样透传（见下方注释）。
  const app = Fastify({
    logger: buildLoggerOptions(deps.config.logLevel ?? 'info', deps.loggerStream),
    requestIdHeader: 'x-request-id',
    bodyLimit: deps.config.bodyLimitBytes,
  });
  const metrics = deps.metrics ?? createLedgerMetrics();

  // request id 回写响应头（design.md D12）：调用方带的 x-request-id 与响应体
  // request_id、日志 reqId 三者同值，排障双向可关联。
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // 台账查询路由的处理时长观测（label route = 路由模式，如 /ledger/v1/attempts）。
  // 未匹配路由的 url 为 undefined，跳过观测避免把 404 记到空 label。
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url;
    if (route !== undefined && route.startsWith('/ledger/')) {
      metrics.observeQueryDuration(route, reply.elapsedTime);
    }
  });

  app.setErrorHandler(async (error, request: FastifyRequest, reply) => {
    if (error instanceof AppError) {
      await reply.status(error.statusCode).send({
        error: {
          message: error.message,
          code: error.code,
          request_id: request.id,
        },
      });
      return;
    }
    // 框架层 4xx（如请求体超 bodyLimit 的 413、坏 JSON 的 400）：保留框架响应
    // 语义，不改写为 invalid_parameter（design.md D1 / tasks 1.7——条数超限才是
    // 路由层 400）；补 request_id 便于关联。message 是框架固定文案，不含提交值。
    const frameworkError = error as { statusCode?: unknown; code?: unknown; message?: unknown };
    const frameworkStatus = frameworkError.statusCode;
    if (typeof frameworkStatus === 'number' && frameworkStatus >= 400 && frameworkStatus < 500) {
      const code = frameworkError.code;
      await reply.status(frameworkStatus).send({
        statusCode: frameworkStatus,
        code: typeof code === 'string' && code.length > 0 ? code : 'framework_error',
        message: typeof frameworkError.message === 'string' ? frameworkError.message : 'request rejected',
        request_id: request.id,
      });
      return;
    }
    // 非受控错误：记录含 request_id 的脱敏 error 日志（tasks 4.1；reqId 由
    // Fastify 自动注入日志行，err 序列化只留 name/message/code/stack 首行并过
    // redactText），响应体不回显细节（可能含连接串等敏感内容），只给局部码。
    request.log.error({ err: error }, 'unhandled error');
    await reply.status(500).send({
      error: {
        message: 'internal server error',
        code: 'internal_error',
        request_id: request.id,
      },
    });
  });

  registerHealthRoutes(app, {
    config: deps.config,
    pool: deps.pool,
    metrics,
    syncMetrics: deps.syncMetrics,
  });
  // ingest 写计数（tasks 2.6）：直接累加进本 metrics 实例（与 syncFromClient
  // 的 LedgerClient 差值同步并存，两者数据源不重叠——LedgerClient 现只承接
  // 悬挂扫描回填，不再有队列写入）。
  registerIngestRoutes(app, { config: deps.config, pool: deps.pool, metrics });
  registerAttemptRoutes(app, deps);
  registerAggregateRoutes(app, deps);
  registerSnapshotRoutes(app, deps);
  registerReconciliationRoutes(app, { config: deps.config, pool: deps.pool, metrics });

  return app;
}
