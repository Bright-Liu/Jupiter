import Fastify from 'fastify';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { registerAggregateRoutes } from './routes/aggregate.js';
import { registerAttemptRoutes } from './routes/attempts.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerReconciliationRoutes } from './routes/reconciliation.js';
import { registerSnapshotRoutes } from './routes/snapshots.js';
import type { LedgerConfig } from './config.js';
import { AppError } from './errors.js';
import { createLedgerMetrics, type LedgerMetrics } from './metrics.js';

/** buildApp 的依赖注入集合：配置与台账连接池由调用方（入口或测试）提供。 */
export interface BuildAppDeps {
  config: LedgerConfig;
  pool: Pool;
  /** Prometheus 指标集；缺省现场创建。server 传入自己的实例以接 LedgerClient。 */
  metrics?: LedgerMetrics;
  /** /metrics 渲染前回调：把 LedgerClient 计数快照同步进指标（server 接线）。 */
  syncMetrics?: () => void;
}

/**
 * 组装 Fastify 应用：挂健康/指标端点与台账查询路由（鉴权 + 分页上限），数据库
 * 依赖经 buildApp({ config, pool }) 注入，测试用 fastify.inject 即可覆盖，无需
 * 监听端口。
 *
 * 日志脱敏边界（task 10）：logger 保持关闭（T1 骨架姿态），请求体、查询串与
 * Authorization 头不进任何日志；错误响应体只含 message/code/request_id，
 * 不回显原始错误内容，自然不含 token 值。
 *
 * 错误响应统一为 `{ error: { message, code, request_id } }`；AppError 按其
 * statusCode 渲染，其余一律 500 internal_error 且不回显原始错误内容。
 */
export function buildApp(deps: BuildAppDeps): FastifyInstance {
  const app = Fastify({ logger: false });
  const metrics = deps.metrics ?? createLedgerMetrics();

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
    // 非受控错误：不回显细节（可能含连接串等敏感内容），只给局部码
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
  registerAttemptRoutes(app, deps);
  registerAggregateRoutes(app, deps);
  registerSnapshotRoutes(app, deps);
  registerReconciliationRoutes(app, { config: deps.config, pool: deps.pool, metrics });

  return app;
}
