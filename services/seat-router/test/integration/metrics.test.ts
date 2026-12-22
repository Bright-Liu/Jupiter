import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import type { Logger } from 'pino';
import { Pool } from 'pg';

import { ConcurrencyLimiter } from '../../src/admission/concurrency-limiter.js';
import { attachLeaseReleaseHooks, createAdmissionHook } from '../../src/admission/pipeline.js';
import { RpmLimiter } from '../../src/admission/rpm-limiter.js';
import { closeAdmissionRedis, createAdmissionRedis, waitForAdmissionReady } from '../../src/admission/redis.js';
import { createCallerAuthHook } from '../../src/auth/caller-auth.js';
import { registerInferenceRoutes, buildApp } from '../../src/app.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import { CallerService } from '../../src/callers/service.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { ANONYMOUS_CALLER_ID, ServiceMetrics } from '../../src/observability/metrics.js';
import { createPinoLogger } from '../../src/observability/redact.js';
import { registerModelsRoutes } from '../../src/routes/models.js';
import {
  createAdminClient,
  deleteConcurrencyKeys,
  deleteRpmKeys,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  integrationRedisUrl,
  truncateBusinessTables,
} from './support.js';

/**
 * 指标与请求日志集成测试（specs/platform-operations「可观测与敏感信息保护」、brief Task 8 Step 2）。
 *
 * - 拒绝指标：401/403/429 按真实准入链落在 caller_id（未鉴权请求用匿名占位）× reason 序列上；
 *   specs 场景「按接入方查看拒绝指标：按 caller_id 查看 401、403、429、503 数量」。
 * - 准入通过：jupiter_model_requests_total 记录模型名与最终状态。
 * - 并发仪表：在途请求期间为 1，释放后归零（jupiter_caller_concurrent_rounds）。
 * - 请求日志：路由、状态码、延迟、caller_id、关联 ID；全文不含 Authorization 或 key 明文。
 */

const CALLER_BASE = {
  callerId: 'new-api-1',
  displayName: '指标测试接入方',
  owner: 'platform-team',
  rpmLimit: 600,
  maxConcurrency: 30,
  allowedCidrs: [] as string[],
  modelPatterns: ['agy-gemini-*'],
};

const AUTHORIZED_MODEL = 'agy-gemini-4-carbon';

/** 读取某指标在指定标签组合下的当前值；不存在该序列时按 0 处理。 */
async function seriesValue(
  metrics: ServiceMetrics,
  name: string,
  labels: Record<string, string>
): Promise<number> {
  const metric = metrics.registry.getSingleMetric(name);
  if (!metric) return 0;
  const values = (await metric.get()).values;
  const hit = values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

describe('指标埋点与请求日志（真实 PG + Redis 完整准入链）', () => {
  let admin: Awaited<ReturnType<typeof createAdminClient>>;
  let pool: Pool;
  let service: CallerService;
  let redis: ReturnType<typeof createAdmissionRedis>;
  let metrics: ServiceMetrics;
  let logChunks: string[];
  let app: FastifyInstance;
  let baseUrl = '';
  let secret = '';

  /** 等待条件成立（轮询），超时抛错。 */
  async function waitFor(
    condition: () => Promise<boolean> | boolean,
    { timeoutMs = 2_000, stepMs = 20 }: { timeoutMs?: number; stepMs?: number } = {}
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
    throw new Error(`condition not met within ${timeoutMs}ms`);
  }

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    const keys = new ApiKeyRepository(pool);
    const callers = new CallerRepository(pool);
    service = new CallerService({ pool, callers, keys, audit: new AuditRepository(pool) });

    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);

    const concurrency = new ConcurrencyLimiter({ redis });
    metrics = new ServiceMetrics();
    logChunks = [];
    const stream = {
      write(chunk: string): void {
        logChunks.push(chunk);
      },
    };
    const logger: Logger = createPinoLogger({ level: 'info' }, stream);

    app = buildApp({ logger, metrics });
    attachLeaseReleaseHooks(app, concurrency, metrics);
    registerModelsRoutes(app, {
      callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }),
      rpmLimiter: new RpmLimiter({ redis }),
    });
    const admission = createAdmissionHook({
      callerAuth: createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] }),
      rpmLimiter: new RpmLimiter({ redis }),
      concurrency,
      metrics,
    });
    // 可悬挂下游（独立路径，避免与 501 占位路由冲突）：观察并发仪表在在途期间的读数。
    let releaseHeld: (() => void) | null = null;
    let entered = 0;
    app.post('/held/chat', { preHandler: admission }, async () => {
      entered += 1;
      await new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
      return { ok: true };
    });
    registerInferenceRoutes(app, { admission });
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    // 用例通过这两个出口操控悬挂下游。
    (app as unknown as { __releaseHeld: () => void }).__releaseHeld = () => {
      releaseHeld?.();
      releaseHeld = null;
    };
    (app as unknown as { __heldEntered: () => number }).__heldEntered = () => entered;
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
    await deleteRpmKeys(redis);
    await deleteConcurrencyKeys(redis);
    logChunks.length = 0;
    // 计数器是进程内累积的：每个用例从零开始，避免跨用例串数。
    metrics.reset();
  });

  afterEach(() => {
    (app as unknown as { __releaseHeld: () => void }).__releaseHeld();
  });

  afterAll(async () => {
    await app.close();
    await closeAdmissionRedis(redis);
    await closeDb(pool);
    await admin.end();
  });

  async function seedKey(overrides: Record<string, unknown> = {}): Promise<string> {
    const caller = await service.createCaller(
      { actor: 'seed', actorRole: 'admin' },
      { ...CALLER_BASE, ...overrides }
    );
    const key = await service.createKey({ actor: 'seed', actorRole: 'admin' }, caller.callerId);
    return key.secret;
  }

  const inference = (bearerSecret: string | null, model: string = AUTHORIZED_MODEL) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      ...(bearerSecret === null ? {} : { headers: { authorization: `Bearer ${bearerSecret}` } }),
      payload: { model, messages: [{ role: 'user', content: 'ping' }] },
    });

  it('无凭证 401：拒绝计数落在匿名占位 × reason=401；请求日志含关联 ID 且无 Authorization', async () => {
    const response = await inference(null);
    expect(response.statusCode).toBe(401);

    await expect(
      seriesValue(metrics, 'jupiter_request_rejections_total', { caller_id: ANONYMOUS_CALLER_ID, reason: '401' })
    ).resolves.toBe(1);

    const completed = logChunks
      .map((chunk) => JSON.parse(chunk) as Record<string, unknown>)
      .filter((line) => line.msg === 'request completed');
    const line = completed.at(-1) as Record<string, unknown>;
    expect(line.status_code).toBe(401);
    expect(line.caller_id).toBe(ANONYMOUS_CALLER_ID);
    expect(line.route).toBe('/v1/chat/completions');
    expect(typeof line.correlation_id).toBe('string');
    expect(typeof line.duration_ms).toBe('number');
    // 鉴权失败日志场景：记录关联 ID、来源 IP、失败原因与时间，不记录 Authorization 头或完整 key。
    expect(line.source_ip).toBe('127.0.0.1');
    expect(line.error_code).toBe('caller_api_key_required');
    const raw = logChunks.join('');
    expect(raw).not.toContain('Bearer');
    expect(raw).not.toContain('sk-seat-');
  });

  it('停用接入方 403：拒绝计数带真实 caller_id × reason=403', async () => {
    const callerSecret = await seedKey({ status: 'disabled' });
    const response = await inference(callerSecret);
    expect(response.statusCode).toBe(403);
    await expect(
      seriesValue(metrics, 'jupiter_request_rejections_total', { caller_id: CALLER_BASE.callerId, reason: '403' })
    ).resolves.toBe(1);
  });

  it('RPM 超限 429：拒绝计数带 caller_id × reason=429（admissionRpmRejectedTotal 对应切片）', async () => {
    const callerSecret = await seedKey({ rpmLimit: 1 });
    expect((await inference(callerSecret)).statusCode).toBe(501);
    const rejected = await inference(callerSecret);
    expect(rejected.statusCode).toBe(429);
    await expect(
      seriesValue(metrics, 'jupiter_request_rejections_total', { caller_id: CALLER_BASE.callerId, reason: '429' })
    ).resolves.toBe(1);
  });

  it('准入通过 501：模型请求计数按 caller/model/channel/status 记录（model 标签为授权 pattern，评审 I1）', async () => {
    const callerSecret = await seedKey();
    const response = await inference(callerSecret);
    expect(response.statusCode).toBe(501);
    await expect(
      seriesValue(metrics, 'jupiter_model_requests_total', {
        caller_id: CALLER_BASE.callerId,
        model: 'agy-gemini-*',
        channel: 'unrouted',
        status: '501',
      })
    ).resolves.toBe(1);
  });

  it('model 标签归一化为授权 pattern：glob 下 50 个互异模型名只产生 pattern 集合内的标签值（Task 8 评审 I1）', async () => {
    const callerSecret = await seedKey();
    // 已注册接入方在 RPM 配额内蓄意用互异模型名打爆基数：全部命中 agy-gemini-* 授权。
    for (let i = 0; i < 50; i += 1) {
      const response = await inference(callerSecret, `agy-gemini-variant-${i}`);
      expect(response.statusCode).toBe(501);
    }
    const metric = metrics.registry.getSingleMetric('jupiter_model_requests_total');
    const values = metric ? (await metric.get()).values : [];
    const callerSeries = values.filter((v) => v.labels.caller_id === CALLER_BASE.callerId);
    const modelValues = callerSeries.map((v) => v.labels.model);
    // 标签值集合必须恒等于授权 pattern 集合（基数上界 = pattern 数 × caller 数），
    // 而不是客户端可控的 50 个互异原始模型串。
    expect(new Set(modelValues)).toEqual(new Set(['agy-gemini-*']));
    // 50 次准入全部计数到同一条序列：序列数 1，计数值 50，一个不丢。
    expect(callerSeries).toHaveLength(1);
    expect(callerSeries[0]?.value).toBe(50);
  });

  it('并发仪表：在途请求期间为 1，释放后归零（真实服务端 + 真实悬挂）', async () => {
    const callerSecret = await seedKey({ maxConcurrency: 1 });
    const held = fetch(`${baseUrl}/held/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${callerSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: AUTHORIZED_MODEL, messages: [{ role: 'user', content: 'ping' }] }),
    });
    await waitFor(() => (app as unknown as { __heldEntered: () => number }).__heldEntered() === 1);
    await expect(
      seriesValue(metrics, 'jupiter_caller_concurrent_rounds', { caller_id: CALLER_BASE.callerId })
    ).resolves.toBe(1);

    (app as unknown as { __releaseHeld: () => void }).__releaseHeld();
    expect((await held).status).toBe(200);
    await waitFor(async () =>
      (await seriesValue(metrics, 'jupiter_caller_concurrent_rounds', { caller_id: CALLER_BASE.callerId })) === 0
    );
  }, 10_000);

  it('/metrics 输出包含计数结果且无密钥形态内容', async () => {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('jupiter_request_rejections_total');
    expect(response.body).not.toContain('sk-seat-');
    expect(response.body).not.toContain('Bearer');
  });
});
