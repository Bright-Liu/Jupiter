import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { Pool } from 'pg';

import { buildApp } from '../../src/app.js';
import type { HealthCheckers } from '../../src/health/routes.js';
import { ServiceMetrics } from '../../src/observability/metrics.js';
import { closeAdmissionRedis, createAdmissionRedis, waitForAdmissionReady } from '../../src/admission/redis.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { integrationDatabaseUrl, integrationRedisUrl } from './support.js';

/**
 * 健康检查集成测试（specs/platform-operations「健康检查与就绪状态」、brief Task 8 Step 1/2）。
 *
 * - 存活检查只表示进程可响应：live 不检查依赖，依赖故障时仍 200。
 * - 就绪检查验证 PostgreSQL（SELECT 1）与 Redis（PING），任一不可用即 503；
 *   故障恢复后同一进程内 ready 回到 200，无需重启。
 * - 检查各有 1 秒超时：依赖悬挂时按不可用处理，不拖死探针。
 * - 响应体不含连接串、密码或内部堆栈。
 * - /metrics 不要求接入方 APIKey，按部署网络限制约束（代码注释登记，brief Step 2）。
 */

describe('健康检查（真实 PG + Redis）', () => {
  let app: FastifyInstance;
  let pool: Pool;
  let redis: Redis;
  let pgFailing: { value: boolean };
  let redisFailing: { value: boolean };

  const getLive = () => app.inject({ method: 'GET', url: '/health/live' });
  const getReady = () => app.inject({ method: 'GET', url: '/health/ready' });

  beforeAll(async () => {
    pool = await createDb({ databaseUrl: integrationDatabaseUrl() });
    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);
  });

  beforeEach(async () => {
    // 每个用例重建应用与故障开关：保证「注入 → 恢复」从干净状态开始。
    pgFailing = { value: false };
    redisFailing = { value: false };
    const pgOutage = new Error('simulated pg outage');
    const redisOutage = new Error('simulated redis outage');
    const checkers: HealthCheckers = {
      checkPostgres: async () => {
        if (pgFailing.value) throw pgOutage;
        await pool.query('SELECT 1');
      },
      checkRedis: async () => {
        if (redisFailing.value) throw redisOutage;
        await redis.ping();
      },
    };
    app = buildApp({ health: checkers, metrics: new ServiceMetrics() });
    await app.ready();
  });

  afterAll(async () => {
    await closeAdmissionRedis(redis);
    await closeDb(pool);
  });

  it('依赖正常：live=200、ready=200，响应体只报状态', async () => {
    const [live, ready] = await Promise.all([getLive(), getReady()]);
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: 'ok' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ok', dependencies: { postgres: 'ok', redis: 'ok' } });
  });

  it('Redis 故障注入：live 仍 200、ready 503；恢复后同一进程 ready 回 200，无需重启', async () => {
    redisFailing.value = true;
    const failed = await getReady();
    expect(failed.statusCode).toBe(503);
    expect(failed.json().status).toBe('unavailable');
    expect(failed.json().dependencies).toEqual({ postgres: 'ok', redis: 'unavailable' });

    redisFailing.value = false;
    const recovered = await getReady();
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().dependencies.redis).toBe('ok');
  });

  it('PG 故障注入：live 仍 200、ready 503；恢复后 ready 回 200', async () => {
    pgFailing.value = true;
    const failed = await getReady();
    expect(failed.statusCode).toBe(503);
    expect(failed.json().dependencies).toEqual({ postgres: 'unavailable', redis: 'ok' });

    pgFailing.value = false;
    expect((await getReady()).statusCode).toBe(200);
  });

  it('PG 与 Redis 同时故障：ready 503，live 不受影响仍 200', async () => {
    pgFailing.value = true;
    redisFailing.value = true;
    const live = await getLive();
    const ready = await getReady();
    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(503);
    expect(ready.json().dependencies).toEqual({ postgres: 'unavailable', redis: 'unavailable' });
  });

  it('就绪检查 503 响应体不含连接串、密码、错误消息或堆栈', async () => {
    pgFailing.value = true;
    redisFailing.value = true;
    const failed = await getReady();
    const raw = failed.body;
    expect(raw).not.toContain('postgres://');
    expect(raw).not.toContain('redis://');
    expect(raw).not.toContain('outage');
    expect(raw).not.toContain('Error');
    expect(raw).not.toContain('    at ');
  });

  it('依赖探针悬挂超过 1 秒：ready 在超时内返回 503，不无限等待', async () => {
    const hanging = buildApp({
      health: {
        checkPostgres: () => new Promise(() => undefined),
        checkRedis: () => new Promise(() => undefined),
      },
    });
    await hanging.ready();
    try {
      const started = performance.now();
      const ready = await hanging.inject({ method: 'GET', url: '/health/ready' });
      expect(ready.statusCode).toBe(503);
      expect(performance.now() - started).toBeLessThan(3_000);
    } finally {
      await hanging.close();
    }
  });

  it('未配置依赖探针（裸 buildApp）：ready 恒 503（fail closed），live 仍 200', async () => {
    const bare = buildApp();
    await bare.ready();
    try {
      expect((await bare.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
      const ready = await bare.inject({ method: 'GET', url: '/health/ready' });
      expect(ready.statusCode).toBe(503);
      expect(ready.json().status).toBe('unavailable');
    } finally {
      await bare.close();
    }
  });

  it('/metrics 不要求接入方 APIKey 即可访问，返回 Prometheus 文本格式', async () => {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('jupiter_request_rejections_total');
    expect(response.body).toContain('jupiter_caller_concurrent_rounds');
    expect(response.body).toContain('jupiter_model_requests_total');
  });
});
