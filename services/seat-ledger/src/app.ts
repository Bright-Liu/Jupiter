import Fastify from 'fastify';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { registerAggregateRoutes } from './routes/aggregate.js';
import { registerAttemptRoutes } from './routes/attempts.js';
import type { LedgerConfig } from './config.js';
import { AppError } from './errors.js';

/** buildApp 的依赖注入集合：配置与台账连接池由调用方（入口或测试）提供。 */
export interface BuildAppDeps {
  config: LedgerConfig;
  pool: Pool;
}

/**
 * 组装 Fastify 应用：挂台账查询路由（鉴权 + 分页上限），数据库依赖经
 * buildApp({ config, pool }) 注入，测试用 fastify.inject 即可覆盖，无需监听端口。
 * prom-client 指标与 /metrics 端点由 Task 10 补充。
 *
 * 错误响应统一为 `{ error: { message, code, request_id } }`；AppError 按其
 * statusCode 渲染，其余一律 500 internal_error 且不回显原始错误内容。
 */
export function buildApp(deps: BuildAppDeps): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get('/health/live', async () => ({ status: 'ok' }));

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

  registerAttemptRoutes(app, deps);
  registerAggregateRoutes(app, deps);

  return app;
}
