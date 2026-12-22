/**
 * 健康与指标端点（task 10）。
 *
 * - GET /health/live：进程存活探测，恒 200（不触库）。
 * - GET /health/ready：SELECT 1 失败或迁移 pending 非空 → 503 { status:
 *   'unavailable' }；恢复后自然回 200。数据库停机时连接池报错被 checkReady
 *   吞掉并判不就绪，探针只看状态码，不回显任何错误细节。
 * - GET /metrics：admin+ops 同级可读（与台账读端点同一守卫），输出 Prometheus
 *   文本格式。渲染前调用 syncMetrics 回调把 LedgerClient 计数同步进指标集。
 */

import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

import { requireAnyAdmin } from '../auth.js';
import type { LedgerConfig } from '../config.js';
import { checkReady } from '../db/client.js';
import { METRICS_CONTENT_TYPE, type LedgerMetrics } from '../metrics.js';

export interface HealthRouteDeps {
  config: LedgerConfig;
  pool: Pool;
  metrics: LedgerMetrics;
  /** /metrics 渲染前的计数同步回调；server 接线，缺省不同步。 */
  syncMetrics?: () => void;
}

/** 注册健康与指标路由。 */
export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  app.get('/health/live', async () => ({ status: 'ok' }));

  app.get('/health/ready', async (_request, reply) => {
    const ready = await checkReady(deps.pool);
    if (!ready) {
      await reply.status(503).send({ status: 'unavailable' });
      return;
    }
    return { status: 'ok' };
  });

  const preHandler = requireAnyAdmin(deps.config);
  app.get('/metrics', { preHandler }, async (_request, reply) => {
    deps.syncMetrics?.();
    const exposition = await deps.metrics.render();
    await reply.type(METRICS_CONTENT_TYPE).send(exposition);
  });
}
