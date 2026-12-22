import Fastify from 'fastify';

import type { FastifyInstance } from 'fastify';

/**
 * 组装 Fastify 应用：骨架阶段只挂存活探针，不带数据库依赖。
 * 台账查询路由、指标端点与迁移装配由后续任务补充。
 */
export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  app.get('/health/live', async () => ({ status: 'ok' }));
  return app;
}
