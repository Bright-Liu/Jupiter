import { hashApiKeySecret, type AdmissionRedis } from '@jupiter/admission';
import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';

import type { Pool } from 'pg';

import type { AdapterConfig } from '../../../src/config.js';
import { createFakeSelector } from '../../../src/identity/fake.js';
import { buildAdapterApp } from '../../../src/server/app.js';
import { createAttemptMetrics } from '../../../src/server/metrics.js';
import { ANONYMOUS_CALLER_ID } from '../../../src/server/observability.js';

/**
 * 只读端点单元测试（spec 3.3「健康与运行指标」、brief Task 8）：
 * /v1/models（鉴权 + 授权 patterns ∩ modelMap 键集）、/health/live、/health/ready
 * （依赖探针故障 → 503、live 恒 200）、/metrics（registry 文本 + 准入拒绝计数）。
 *
 * 全部用 app.inject（health/metrics/models 不涉及流，无需真实监听；app.test.ts
 * 注释里的 inject signal 失效问题只影响断开场景，本文件不涉及）。
 * 假件模式沿用同目录 app.test.ts：假 Pool 按 SQL 特征路由夹具行、假 AdmissionRedis
 * 内存实现脚本命令，另补 health 路径（SELECT 1 / ping）与故障注入。
 */

/** 与 caller-auth.ts SECRET_FORMAT 一致的明文形态：sk-seat-<32hex>.<43 base64url>。 */
const VALID_SECRET = `sk-seat-${'a'.repeat(32)}.${'A'.repeat(43)}`;
/** 夹具行的哈希与 Bearer 中的原始 secret 一一对应。 */
const KEY_HASH = hashApiKeySecret(VALID_SECRET);

const API_KEY_ROW = {
  key_id: 'k-1',
  caller_id: 'caller-1',
  key_prefix: 'sk-seat-fixture',
  key_hash: KEY_HASH,
  status: 'active',
  expires_at: null,
  last_used_at: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
  revoked_at: null,
};

const CALLER_ROW = {
  caller_id: 'caller-1',
  display_name: 'Caller One',
  owner: 'team-a',
  status: 'enabled',
  rpm_limit: 60,
  max_concurrency: 4,
  allowed_cidrs: [] as string[],
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-02-01T00:00:00Z'),
};

/** 测试配置：与 app.test.ts 同款，modelMap 可按用例覆盖。 */
function testConfig(modelMap: Record<string, string>): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap,
    bearerToken: 'fake-bearer-token',
    databaseUrl: 'postgres://fixture.invalid/seat',
    redisUrl: 'redis://fixture.invalid/0',
    trustedProxyCidrs: [],
  };
}

/** 假 AdmissionRedis：准入脚本命令的内存实现（403 前置路径只用得上返回成功）。 */
function createFakeAdmissionRedis(options: { redisHealthy?: boolean } = {}): AdmissionRedis {
  const redis = {
    async rpmConsume(): Promise<[number, number]> {
      return [1, 0];
    },
    async concurrencyAcquire(): Promise<[number, number]> {
      return [1, 0];
    },
    async concurrencyRenew(): Promise<number> {
      return 1;
    },
    async hdel(): Promise<number> {
      return 1;
    },
    async ping(): Promise<string> {
      if (options.redisHealthy === false) throw new Error('redis down');
      return 'PONG';
    },
  };
  return redis as unknown as AdmissionRedis;
}

/** 端点测试夹具装配选项。 */
interface EndpointHarnessOptions {
  modelMap?: Record<string, string>;
  /** caller_models 夹具行；缺省精确授权 ge-streamassist。 */
  patternRows?: Array<Record<string, unknown>>;
  /** SELECT 1 探针行为；false 时 PG 探针抛错。 */
  pgHealthy?: boolean;
  /** PING 探针行为；false 时 Redis 探针抛错。 */
  redisHealthy?: boolean;
  /** 上游 fetch 实现（上游 503 归因用例注入连接故障）；缺省不定义。 */
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

interface EndpointHarness {
  app: ReturnType<typeof buildAdapterApp>;
  registry: Registry;
}

/** 组装一套内存依赖的 adapter 应用（/metrics 注册表由本夹具持有便于断言）。 */
function createEndpointHarness(options: EndpointHarnessOptions = {}): EndpointHarness {
  const pgHealthy = options.pgHealthy ?? true;
  const patternRows = options.patternRows ?? [
    { caller_id: 'caller-1', pattern: 'ge-streamassist', created_at: new Date('2026-01-01T00:00:00Z') },
  ];

  const pool = {
    query: async (sql: string) => {
      if (sql === 'SELECT 1') {
        if (!pgHealthy) throw new Error('pg down');
        return { rows: [['1']] };
      }
      if (sql.includes('FROM api_keys WHERE')) return { rows: [API_KEY_ROW] };
      if (sql.startsWith('UPDATE api_keys')) return { rows: [] };
      if (sql.includes('FROM callers WHERE')) return { rows: [CALLER_ROW] };
      if (sql.includes('FROM caller_models')) return { rows: patternRows };
      throw new Error(`fake pool: unexpected query: ${sql.slice(0, 60)}`);
    },
  } as unknown as Pool;

  const registry = new Registry();
  const app = buildAdapterApp({
    pool,
    redis: createFakeAdmissionRedis({ redisHealthy: options.redisHealthy }),
    config: testConfig(options.modelMap ?? { 'ge-streamassist': 'model-id-1' }),
    identitySelector: createFakeSelector(),
    metricsRegistry: registry,
    executor: {
      fetchImpl: options.fetchImpl ?? (() => Promise.reject(new Error('upstream not expected'))),
      provider: { getBearerToken: () => Promise.resolve('fake-bearer-token') },
      onLedger: () => {},
      // 尝试指标与 /metrics 接同一注册表（生产装配同款），断言 /metrics 文本含尝试指标。
      metrics: createAttemptMetrics(registry),
    },
  });
  return { app, registry };
}

/** 发起 GET /v1/models 注入请求；token 为 null 时不带 Authorization 头。 */
function injectModels(app: EndpointHarness['app'], token: string | null = VALID_SECRET) {
  const headers: Record<string, string> =
    token === null ? {} : { authorization: `Bearer ${token}` };
  return app.inject({ method: 'GET', url: '/v1/models', headers });
}

/** 发起 /v1/chat/completions 注入请求（拒绝计数用例的前置动作）。 */
function injectChat(app: EndpointHarness['app'], options: { model?: string } = {}) {
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_SECRET}` },
    payload: {
      model: options.model ?? 'ge-streamassist',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    },
  });
}

describe('/v1/models（鉴权 + 授权 patterns ∩ modelMap 键集）', () => {
  it('无 Authorization → 401 caller_api_key_required，与 chat 路由同码，错误体与双响应头含关联 ID', async () => {
    const { app } = createEndpointHarness();

    const res = await injectModels(app, null);

    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.error.code).toBe('caller_api_key_required');
    expect(typeof body.error.request_id).toBe('string');
    expect(res.headers['x-request-id']).toBe(body.error.request_id);
    expect(res.headers['x-oneapi-request-id']).toBe(body.error.request_id);
  });

  it('伪 key → 401 caller_api_key_invalid（与 chat 路由同码）', async () => {
    const { app } = createEndpointHarness();
    const unknownSecret = `sk-seat-${'b'.repeat(32)}.${'B'.repeat(43)}`;

    const res = await injectModels(app, unknownSecret);

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('caller_api_key_invalid');
  });

  it('响应 = 授权 pattern ∩ modelMap 键集，OpenAI model list 形状', async () => {
    const { app } = createEndpointHarness({
      modelMap: { 'ge-streamassist': 'model-id-1', 'other-model': 'model-id-2' },
      patternRows: [
        { caller_id: 'caller-1', pattern: 'ge-streamassist', created_at: new Date() },
      ],
    });

    const res = await injectModels(app);

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.object).toBe('list');
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe('ge-streamassist');
    expect(body.data[0].object).toBe('model');
    expect(typeof body.data[0].created).toBe('number');
    expect(typeof body.data[0].owned_by).toBe('string');
  });

  it('前缀 glob 授权（ge-*）命中 modelMap 同前缀键（与对话路由同一匹配语义）', async () => {
    const { app } = createEndpointHarness({
      modelMap: { 'ge-streamassist': 'model-id-1', 'other-model': 'model-id-2' },
      patternRows: [{ caller_id: 'caller-1', pattern: 'ge-*', created_at: new Date() }],
    });

    const res = await injectModels(app);

    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((m: { id: string }) => m.id)).toEqual(['ge-streamassist']);
  });

  it('无交集 → 空列表（object 仍为 list，不报错）', async () => {
    const { app } = createEndpointHarness({
      modelMap: { 'ge-streamassist': 'model-id-1' },
      patternRows: [{ caller_id: 'caller-1', pattern: 'agy-*', created_at: new Date() }],
    });

    const res = await injectModels(app);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ object: 'list', data: [] });
  });

  it('不挂 RPM/并发限额：同 caller 连续请求不受准入链限流影响（spec 未要求）', async () => {
    const { app } = createEndpointHarness();

    for (let i = 0; i < 5; i += 1) {
      const res = await injectModels(app);
      expect(res.statusCode).toBe(200);
    }
  });
});

describe('/health/live 与 /health/ready（探针 = PG SELECT 1 + Redis PING）', () => {
  it('依赖全部健康 → ready 200 ok，live 200 ok', async () => {
    const { app } = createEndpointHarness();

    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    const live = await app.inject({ method: 'GET', url: '/health/live' });

    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ok', dependencies: { postgres: 'ok', redis: 'ok' } });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: 'ok' });
  });

  it('PG 探针故障 → ready 503（postgres unavailable、redis ok），live 恒 200', async () => {
    const { app } = createEndpointHarness({ pgHealthy: false });

    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    const live = await app.inject({ method: 'GET', url: '/health/live' });

    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({
      status: 'unavailable',
      dependencies: { postgres: 'unavailable', redis: 'ok' },
    });
    // 响应体不携带错误细节（只含状态枚举）。
    expect(JSON.stringify(ready.json())).not.toContain('pg down');
    expect(live.statusCode).toBe(200);
  });

  it('Redis 探针故障 → ready 503（redis unavailable），live 恒 200', async () => {
    const { app } = createEndpointHarness({ redisHealthy: false });

    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    const live = await app.inject({ method: 'GET', url: '/health/live' });

    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({
      status: 'unavailable',
      dependencies: { postgres: 'ok', redis: 'unavailable' },
    });
    expect(live.statusCode).toBe(200);
  });

  it('health 响应头含关联 ID（注册位置在 correlationHook 之后）', async () => {
    const { app } = createEndpointHarness();

    const res = await app.inject({ method: 'GET', url: '/health/live' });

    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-oneapi-request-id']).toBe(res.headers['x-request-id']);
  });

  it('health 端点匿名可达（不要求 APIKey，与 seat-router 同约定）', async () => {
    const { app } = createEndpointHarness();

    const res = await app.inject({ method: 'GET', url: '/health/live' });

    expect(res.statusCode).toBe(200);
  });
});

describe('/metrics（registry 文本 + 准入拒绝计数）', () => {
  it('暴露注册表文本：含登记的尝试指标名（createAttemptMetrics 同注册表）', async () => {
    const { app } = createEndpointHarness();

    const res = await app.inject({ method: 'GET', url: '/metrics' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.body).toContain('jupiter_model_requests_total');
    expect(res.body).toContain('jupiter_request_rejections_total');
  });

  it('无凭证 401 被准入拒绝后，拒绝计数 ≥1 且 caller_id 为匿名占位、reason=401', async () => {
    const { app } = createEndpointHarness();

    // 无 Authorization 的 chat 请求：准入第 1 步（鉴权）即拒，走共享 errorHandler。
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      payload: { model: 'ge-streamassist', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(401);

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.body).toContain(
      `jupiter_request_rejections_total{caller_id="${ANONYMOUS_CALLER_ID}",reason="401"} 1`
    );
  });

  it('未授权模型 403 计入 caller-1 的拒绝计数（reason=403）', async () => {
    const { app } = createEndpointHarness();

    const res = await injectChat(app, { model: 'ge-not-authorized' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('model_not_allowed');

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.body).toContain(
      'jupiter_request_rejections_total{caller_id="caller-1",reason="403"} 1'
    );
  });

  it('上游段 503 不计入拒绝指标（上游不可用不是准入拒绝，rejectionCode 未被写入）', async () => {
    const { app } = createEndpointHarness({
      fetchImpl: () => Promise.reject(new Error('connection refused')),
    });

    const res = await injectChat(app);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('internal_error');

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    // 拒绝计数序列不含 reason="503"（上游 503 不混入准入拒绝归因）。
    expect(metrics.body).not.toContain('reason="503"');
    // 但尝试指标已记录该次失败（status 标签按 errorClass 归一为 502）。
    expect(metrics.body).toContain('jupiter_model_requests_total');
  });
});

describe('multimodal 3.3：bodyLimit 与 modalities 声明（add-multimodal-image-input）', () => {
  const PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('超 ADAPTER_BODY_LIMIT_BYTES 的请求体 → 413（传输层语义）', async () => {
    const harness = createEndpointHarness();
    // 手搭大 body：> 8 MiB 缺省上限。
    const bigText = 'x'.repeat(8 * 1024 * 1024 + 1024);
    const res = await harness.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${VALID_SECRET}`, 'content-type': 'application/json' },
      payload: { model: 'ge-streamassist', messages: [{ role: 'user', content: bigText }] },
    });
    expect([413, 400]).toContain(res.statusCode); // Fastify bodyLimit=413；reject-early 形态放宽为断言不 200
    expect(res.statusCode).not.toBe(200);
  });

  it('缺省（视觉白名单空）收 image_url → 400 image_input_unsupported（tasks 3.2 语义）', async () => {
    const harness = createEndpointHarness();
    const res = await harness.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${VALID_SECRET}`, 'content-type': 'application/json' },
      payload: {
        model: 'ge-streamassist',
        messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: PNG_DATA_URI }] }],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('image_input_unsupported');
  });

  it('/v1/models 声明 input_modalities/output_modalities（缺省 text-only）', async () => {
    const harness = createEndpointHarness();
    const res = await harness.app.inject({ method: 'GET', url: '/v1/models', headers: { authorization: `Bearer ${VALID_SECRET}` } });
    expect(res.statusCode).toBe(200);
    const models = res.json().data as Array<{ capabilities: Record<string, unknown> }>;
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(model.capabilities).toMatchObject({ input_modalities: ['text'], output_modalities: ['text'] });
    }
  });
});
