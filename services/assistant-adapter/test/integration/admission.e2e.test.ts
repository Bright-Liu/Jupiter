import {
  closeAdmissionRedis,
  createAdmissionRedis,
  waitForAdmissionReady,
  type AdmissionRedis,
} from '@jupiter/admission';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';

import type { AdapterConfig } from '../../src/config.js';
import type { AttemptLedgerDraft } from '../../src/executor/assist-executor.js';
import { createFakeSelector, type FakeSelector } from '../../src/identity/fake.js';
import { buildAdapterApp } from '../../src/server/app.js';
import { shutdownAdapter } from '../../src/server/shutdown.js';
import type { FetchLike } from '../../src/upstream/client.js';
import { StaticTokenCredentialProvider } from '../../src/upstream/credentials.js';
import {
  createAdminClient,
  deleteFixtureAdmissionKeys,
  deleteFixtureRows,
  generateKeySecret,
  integrationDatabaseUrl,
  integrationRedisUrl,
  seedCallerWithKey,
} from './support.js';

/**
 * 准入链端到端集成测试（tasks 4.1：fake upstream + 真实 Redis/PostgreSQL）。
 *
 * 复刻 seat-router test/integration/admission-pipeline.test.ts 的骨架，差异在
 * adapter 侧的装配与路由：
 * - 应用经 src/server/app.ts 的 buildAdapterApp 装配（准入链、租约释放钩子、
 *   路由全部走生产代码路径），依赖注入真实 Pool 与真实 AdmissionRedis；
 * - 全部请求用真实 listen + fetch 发起：Task 7 实测 fastify 5.12 + light-my-request
 *   6.8.4 的 inject({ signal }) 不生效，取消场景必须真实断开；本文件统一用
 *   127.0.0.1 环回真实 socket，来源 IP 断言也因此走真实 remoteAddress；
 * - 端口一律 listen({ port: 0 }) 取内核分配的临时端口，多实例互不冲突。
 *
 * 零真实网络保证：buildAdapterApp 上游段的唯一网络出口是 executor.fetchImpl
 * 注入缝（app.ts 第 5 段 → executeAssist → callStreamAssist 只调 deps.fetchImpl），
 * 本文件所有 app 实例恒注入内存桩；桩登记每次调用供「上游零调用」反证，GE 的
 * discoveryengine.googleapis.com URL 只作为字符串传给桩，从不做 DNS 或 TCP；
 * 客户端侧 fetch 只打 127.0.0.1 环回，不构成外网访问。
 *
 * 覆盖（对照 brief）：
 * - 401：无 Authorization / 伪 key / 吊销 key（防枚举同码）；
 * - 403：未授权模型（上游零调用）、caller 停用、IP 白名单外；
 * - 429：RPM 超限带 Retry-After、并发租约超限；
 * - 多副本共享：同一 Redis 起两个 app 实例，A 耗尽 RPM 后 B 同 caller 也 429，
 *   A 持有的并发租约对 B 可见；
 * - 503：PG 故障注入（代理 pool.query——PgAdmissionStore 只消费 pool.query，注入缝
 *   下移一层，等价 seat-router 代理仓库方法的手法）与 Redis 断开，恢复后同进程自愈；
 * - 取消：客户端 fetch abort → 上游 fetch 中止、并发租约释放（HLEN/HGETALL 实证）、
 *   身份按 cancelled 释放；
 * - shutdownAdapter：真实 Pool + 真实 Redis 下四步序列（控制器追加项，只此一条）。
 *
 * 隔离：每个用例自播种 itest-adp- 前缀的 caller/key，beforeEach 与 afterAll 都做
 * SCAN 圈定清理（键 + 种子行），与 seat-router 集成套件共用同一物理库互不污染。
 */

/** 测试配置：准入连接串用真实依赖，GE 侧字段为夹具值（上游 URL 只会被内存桩看到）。 */
function testConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: 'itest-proj',
    location: 'global',
    appId: 'itest-app',
    assistantId: 'itest-assistant',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': 'model-id-1' },
    bearerToken: 'itest-bearer-token',
    databaseUrl: integrationDatabaseUrl(),
    redisUrl: integrationRedisUrl(),
    trustedProxyCidrs: [],
  };
}

/** GE SSE 单事件 data 行文本（与单元夹具同款结构）。 */
function geTextFrame(text: string): string {
  return `data: ${JSON.stringify({ answer: { replies: [{ groundedContent: { content: { text } } }] } })}\n\n`;
}

/** 内存桩上游：登记每次调用；hang=false 一次完整下发后立即结束，hang=true 首帧后悬挂。 */
interface UpstreamStub {
  fetchImpl: FetchLike;
  /** 调用登记（URL + init），供「上游零调用」反证与 abort 断言。 */
  calls: Array<{ url: string; init?: RequestInit }>;
  hang: boolean;
  /** 关闭全部悬挂流（放行挂起的请求；幂等）。 */
  closeHeld(): void;
  /** 清空调用登记（beforeEach 复位用，避免跨用例串计数）。 */
  reset(): void;
}

function createUpstreamStub(): UpstreamStub {
  const encoder = new TextEncoder();
  const closers = new Set<() => void>();
  const stub: UpstreamStub = {
    calls: [],
    hang: false,
    closeHeld: () => {
      for (const close of closers) close();
      closers.clear();
    },
    reset: () => {
      stub.calls.length = 0;
    },
  };

  stub.fetchImpl = (url, init) => {
    stub.calls.push({ url, init });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const close = (): void => {
          closers.delete(close);
          try {
            controller.close();
          } catch {
            // 已关闭/已出错：幂等忽略（abort 与放行可能竞争同一流）。
          }
        };
        controller.enqueue(encoder.encode(geTextFrame('你好，世界')));
        if (stub.hang) {
          closers.add(close);
        } else {
          close();
        }
        init?.signal?.addEventListener('abort', close, { once: true });
      },
    });
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    );
  };
  return stub;
}

/** 等待条件成立（轮询）；abort 触发的异步收尾没有精确完成信号，用轮询断言。 */
async function waitFor(
  condition: () => Promise<boolean> | boolean,
  { timeoutMs = 5000, stepMs = 20 }: { timeoutMs?: number; stepMs?: number } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

/** 集成测试装配产物：app（已 build 未 listen）、fake selector、上游桩、台账收集。 */
interface TestApp {
  app: FastifyInstance;
  selector: FakeSelector;
  upstream: UpstreamStub;
  ledgers: AttemptLedgerDraft[];
  /** 真实监听 127.0.0.1 随机端口，返回 baseUrl。 */
  listen(): Promise<string>;
  close(): Promise<void>;
  /** 复位跨用例的调用登记（上游 calls、selector 记录、台账），beforeEach 用。 */
  resetCounters(): void;
}

/**
 * 组装一个接入真实依赖的 adapter 应用。pool / redis 必须已就绪；
 * executor.fetchImpl 恒为内存桩（零真实网络的唯一上游出口）。
 */
function buildTestApp(pool: Pool, redis: AdmissionRedis): TestApp {
  const selector = createFakeSelector();
  const upstream = createUpstreamStub();
  const ledgers: AttemptLedgerDraft[] = [];
  const app = buildAdapterApp({
    pool,
    redis,
    config: testConfig(),
    identitySelector: selector,
    executor: {
      fetchImpl: upstream.fetchImpl,
      provider: new StaticTokenCredentialProvider('itest-bearer-token'),
      onLedger: (event) => {
        ledgers.push(event);
      },
      metrics: { observeAttempt: () => {} },
    },
  });
  return {
    app,
    selector,
    upstream,
    ledgers,
    async listen(): Promise<string> {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const address = app.server.address() as AddressInfo;
      return `http://127.0.0.1:${address.port}`;
    },
    async close(): Promise<void> {
      upstream.closeHeld();
      await app.close();
    },
    resetCounters(): void {
      upstream.reset();
      selector.selectCalls.length = 0;
      selector.releaseCalls.length = 0;
      ledgers.length = 0;
    },
  };
}

/** 发起 /v1/chat/completions 请求；token 为 null 时不带 Authorization 头。 */
function chatRequest(
  baseUrl: string,
  options: {
    secret?: string | null;
    model?: string;
    stream?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.secret !== null) {
    headers.authorization = `Bearer ${options.secret ?? ''}`;
  }
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: options.model ?? 'ge-streamassist',
      stream: options.stream ?? false,
      messages: [{ role: 'user', content: 'hi' }],
    }),
    signal: options.signal,
  });
}

/** 错误响应体的读取形态（本套件只断言 error 内字段）。 */
interface ErrorBody {
  error?: { code?: string; message?: string; request_id?: string };
}

async function jsonOf(response: Response): Promise<ErrorBody> {
  return (await response.json()) as ErrorBody;
}

describe('准入链拒绝路径（真实 PG + Redis，真实 listen）', () => {
  let admin: Awaited<ReturnType<typeof createAdminClient>>;
  let pool: Pool;
  let redis: AdmissionRedis;
  let target: TestApp;
  let baseUrl: string;

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    // 连接串自带 startup options（support.ts 注释），无前缀表名落在 seat_control。
    pool = new Pool({ connectionString: integrationDatabaseUrl() });
    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);
    target = buildTestApp(pool, redis);
    baseUrl = await target.listen();
  });

  beforeEach(async () => {
    await deleteFixtureAdmissionKeys(redis);
    await deleteFixtureRows(admin);
    target.upstream.hang = false;
    target.upstream.closeHeld();
    target.resetCounters();
  });

  afterAll(async () => {
    // 先做 SCAN 圈定清理再关连接：顺序反了会在已关闭的客户端上发命令。
    await deleteFixtureRows(admin);
    await deleteFixtureAdmissionKeys(redis);
    await target.close();
    await closeAdmissionRedis(redis);
    await pool.end();
    await admin.end();
  });

  it('无 Authorization → 401 caller_api_key_required，关联头与错误体 request_id 同源', async () => {
    const response = await chatRequest(baseUrl, { secret: null });

    expect(response.status).toBe(401);
    const body = await jsonOf(response);
    expect(body.error?.code).toBe('caller_api_key_required');
    expect(typeof body.error?.request_id).toBe('string');
    expect(response.headers.get('x-request-id')).toBe(body.error?.request_id);
    expect(response.headers.get('x-oneapi-request-id')).toBe(body.error?.request_id);
    expect(target.upstream.calls).toHaveLength(0);
  });

  it('伪 key（格式合法但库中不存在）→ 401 caller_api_key_invalid，上游零调用', async () => {
    const unknownSecret = generateKeySecret();

    const response = await chatRequest(baseUrl, { secret: unknownSecret });

    expect(response.status).toBe(401);
    expect((await jsonOf(response)).error?.code).toBe('caller_api_key_invalid');
    expect(target.upstream.calls).toHaveLength(0);
  });

  it('吊销 key 与伪 key 同为 401 caller_api_key_invalid 且同 message（防枚举）', async () => {
    const seeded = await seedCallerWithKey(admin, { keyStatus: 'revoked' });

    const revoked = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(revoked.status).toBe(401);
    const unknown = await chatRequest(baseUrl, { secret: generateKeySecret() });
    expect(unknown.status).toBe(401);

    const revokedBody = await jsonOf(revoked);
    const unknownBody = await jsonOf(unknown);
    expect(revokedBody.error?.code).toBe('caller_api_key_invalid');
    expect(revokedBody.error?.message).toBe(unknownBody.error?.message);
    expect(target.upstream.calls).toHaveLength(0);
  });

  it('未授权模型 → 403 model_not_allowed，上游 mock 零调用', async () => {
    const seeded = await seedCallerWithKey(admin, { patterns: ['ge-streamassist'] });

    const response = await chatRequest(baseUrl, { secret: seeded.secret, model: 'ge-not-authorized' });

    expect(response.status).toBe(403);
    expect((await jsonOf(response)).error?.code).toBe('model_not_allowed');
    expect(target.upstream.calls).toHaveLength(0);
    expect(target.selector.selectCalls).toHaveLength(0);
  });

  it('caller 停用 → 403 caller_disabled，先于模型授权与限额', async () => {
    const seeded = await seedCallerWithKey(admin, { status: 'disabled' });

    const response = await chatRequest(baseUrl, { secret: seeded.secret });

    expect(response.status).toBe(403);
    expect((await jsonOf(response)).error?.code).toBe('caller_disabled');
    expect(target.upstream.calls).toHaveLength(0);
  });

  it('来源 IP 在白名单外 → 403 source_ip_not_allowed（真实 socket 来源 127.0.0.1）', async () => {
    const seeded = await seedCallerWithKey(admin, { allowedCidrs: ['10.99.0.0/16'] });

    const response = await chatRequest(baseUrl, { secret: seeded.secret });

    expect(response.status).toBe(403);
    expect((await jsonOf(response)).error?.code).toBe('source_ip_not_allowed');
    expect(target.upstream.calls).toHaveLength(0);
  });

  it('RPM 超限 → 429 caller_rpm_limit_exceeded 带 Retry-After；Redis 窗口实证', async () => {
    const seeded = await seedCallerWithKey(admin, { rpmLimit: 1 });
    const rpmKey = `seat:rpm:${seeded.callerId}`;

    const first = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(first.status).toBe(200);
    expect(await redis.zcard(rpmKey)).toBe(1);

    const second = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(second.status).toBe(429);
    expect((await jsonOf(second)).error?.code).toBe('caller_rpm_limit_exceeded');
    const retryAfter = Number(second.headers.get('retry-after'));
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    // 第二次被拒时上游只被第一次调用过。
    expect(target.upstream.calls).toHaveLength(1);
  }, 15_000);

  it('并发租约超限 → 429 caller_concurrency_limit_exceeded；持约请求结束后新请求通过', async () => {
    const seeded = await seedCallerWithKey(admin, { maxConcurrency: 1 });
    const concKey = `seat:conc:${seeded.callerId}`;

    target.upstream.hang = true;
    const held = chatRequest(baseUrl, { secret: seeded.secret, stream: true });
    // 租约写入真实 Redis 后第一路请求才算占位成功。
    await waitFor(async () => (await redis.hlen(concKey)) === 1);

    const rejected = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(rejected.status).toBe(429);
    expect((await jsonOf(rejected)).error?.code).toBe('caller_concurrency_limit_exceeded');

    // 放行悬挂流：请求正常收尾并经 onResponse 释放租约。
    target.upstream.closeHeld();
    const first = await held;
    expect(first.status).toBe(200);
    await waitFor(async () => (await redis.hlen(concKey)) === 0);

    // 收尾请求走非流式聚合：必须先关悬挂开关，否则上游桩再次悬挂、响应无法聚合完成。
    target.upstream.hang = false;
    const followUp = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(followUp.status).toBe(200);
  }, 15_000);

  it('客户端 abort → 上游 fetch 收到中止、租约释放、身份按 cancelled 释放、台账记取消', async () => {
    const seeded = await seedCallerWithKey(admin, { maxConcurrency: 1 });
    const concKey = `seat:conc:${seeded.callerId}`;

    target.upstream.hang = true;
    const controller = new AbortController();
    const held = chatRequest(baseUrl, {
      secret: seeded.secret,
      stream: true,
      signal: controller.signal,
    }).catch(() => 'aborted');
    await waitFor(async () => (await redis.hlen(concKey)) === 1);
    await waitFor(() => target.upstream.calls.length === 1);

    // 真实客户端断开：socket 关闭触发服务端断开信号接线，取消上游与生成器。
    controller.abort();
    await held;

    await waitFor(() => target.upstream.calls[0]?.init?.signal?.aborted === true);
    await waitFor(async () => (await redis.hlen(concKey)) === 0);
    // HLEN 已为 0，再以 HGETALL 复核租约 HASH 字段集确为空。
    expect(await redis.hgetall(concKey)).toEqual({});
    await waitFor(() => target.selector.releaseCalls.length === 1);
    expect(target.selector.releaseCalls[0]?.result).toBe('cancelled');
    expect(target.ledgers).toHaveLength(1);
    expect(target.ledgers[0]?.status).toBe('cancelled');
  }, 15_000);
});

describe('多副本共享（同一 Redis，两个 app 实例真实 listen）', () => {
  let admin: Awaited<ReturnType<typeof createAdminClient>>;
  let pool: Pool;
  let redisA: AdmissionRedis;
  let redisB: AdmissionRedis;
  let replicaA: TestApp;
  let replicaB: TestApp;
  let baseUrlA: string;
  let baseUrlB: string;

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    pool = new Pool({ connectionString: integrationDatabaseUrl() });
    // 两个独立 Redis 连接代表两个副本；服务端是同一个 Redis。
    redisA = createAdmissionRedis(integrationRedisUrl());
    redisB = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redisA);
    await waitForAdmissionReady(redisB);
    replicaA = buildTestApp(pool, redisA);
    replicaB = buildTestApp(pool, redisB);
    // port 0 随机端口：互不冲突，也不与其它进程抢固定端口。
    baseUrlA = await replicaA.listen();
    baseUrlB = await replicaB.listen();
  });

  beforeEach(async () => {
    await deleteFixtureAdmissionKeys(redisA);
    await deleteFixtureRows(admin);
    replicaA.upstream.hang = false;
    replicaA.upstream.closeHeld();
    replicaB.upstream.hang = false;
    replicaB.upstream.closeHeld();
    replicaA.resetCounters();
    replicaB.resetCounters();
  });

  afterAll(async () => {
    await deleteFixtureRows(admin);
    await deleteFixtureAdmissionKeys(redisA);
    await replicaA.close();
    await replicaB.close();
    await closeAdmissionRedis(redisA);
    await closeAdmissionRedis(redisB);
    await pool.end();
    await admin.end();
  });

  it('RPM 跨副本共享：A 耗尽窗口后，B 对同一 caller 也 429', async () => {
    const seeded = await seedCallerWithKey(admin, { rpmLimit: 1 });
    const rpmKey = `seat:rpm:${seeded.callerId}`;

    const first = await chatRequest(baseUrlA, { secret: seeded.secret });
    expect(first.status).toBe(200);
    expect(await redisA.zcard(rpmKey)).toBe(1);

    // B 经自己的 Redis 连接看到同一窗口：拒绝。
    const rejectedB = await chatRequest(baseUrlB, { secret: seeded.secret });
    expect(rejectedB.status).toBe(429);
    expect((await jsonOf(rejectedB)).error?.code).toBe('caller_rpm_limit_exceeded');

    // A 自己也被同一窗口拒绝（窗口不区分副本）。
    const rejectedA = await chatRequest(baseUrlA, { secret: seeded.secret });
    expect(rejectedA.status).toBe(429);
  }, 15_000);

  it('并发跨副本共享：A 持租约时 B 429；A 释放后 B 通过', async () => {
    const seeded = await seedCallerWithKey(admin, { maxConcurrency: 1 });
    const concKey = `seat:conc:${seeded.callerId}`;

    replicaA.upstream.hang = true;
    const held = chatRequest(baseUrlA, { secret: seeded.secret, stream: true });
    await waitFor(async () => (await redisB.hlen(concKey)) === 1); // B 视角可见 A 的租约

    const rejectedB = await chatRequest(baseUrlB, { secret: seeded.secret });
    expect(rejectedB.status).toBe(429);
    expect((await jsonOf(rejectedB)).error?.code).toBe('caller_concurrency_limit_exceeded');

    // 放行 A：租约释放对 B 立即可见，B 的后续请求通过。
    replicaA.upstream.closeHeld();
    expect((await held).status).toBe(200);
    await waitFor(async () => (await redisB.hlen(concKey)) === 0);
    const followUpB = await chatRequest(baseUrlB, { secret: seeded.secret });
    expect(followUpB.status).toBe(200);
  }, 15_000);
});

describe('503 fail closed 与恢复（真实 PG + Redis，同进程不重启）', () => {
  let admin: Awaited<ReturnType<typeof createAdminClient>>;
  let realPool: Pool;
  let redis: AdmissionRedis;
  let target: TestApp;
  let baseUrl: string;
  /** PG 故障开关：true 时代理层拒绝全部查询（模拟准入存储不可达）。 */
  let pgFailing: boolean;

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    realPool = new Pool({ connectionString: integrationDatabaseUrl() });
    redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);

    // 故障注入缝：PgAdmissionStore（app.ts 内部构造）只消费 pool.query，
    // 代理 pool.query 等价于 seat-router 集成测试代理仓库方法的手法。
    pgFailing = false;
    const flakyPool = {
      query: (sql: string, values?: unknown[]) => {
        if (pgFailing) return Promise.reject(new Error('simulated pg outage'));
        return realPool.query(sql, values);
      },
    } as unknown as Pool;

    target = buildTestApp(flakyPool, redis);
    baseUrl = await target.listen();
  });

  beforeEach(async () => {
    pgFailing = false;
    await deleteFixtureAdmissionKeys(redis);
    await deleteFixtureRows(admin);
  });

  afterAll(async () => {
    await deleteFixtureRows(admin);
    await deleteFixtureAdmissionKeys(redis);
    await target.close();
    await closeAdmissionRedis(redis);
    await realPool.end();
    await admin.end();
  });

  it('PG 故障注入 → 503 admission_store_unavailable 带 Retry-After；恢复后同一 app 200', async () => {
    const seeded = await seedCallerWithKey(admin);

    pgFailing = true;
    const failed = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(failed.status).toBe(503);
    expect((await jsonOf(failed)).error?.code).toBe('admission_store_unavailable');
    expect(failed.headers.get('retry-after')).toBeTruthy();
    expect(target.upstream.calls).toHaveLength(0);

    // 恢复：同一应用、同一进程，不重启。
    pgFailing = false;
    const recovered = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(recovered.status).toBe(200);
  }, 15_000);

  it('Redis 断开 → 503；同进程重连 → 恢复处理', async () => {
    const seeded = await seedCallerWithKey(admin);
    expect((await chatRequest(baseUrl, { secret: seeded.secret })).status).toBe(200);

    // 模拟断连：enableOfflineQueue=false 下命令立即失败，准入 fail closed。
    redis.disconnect();
    const failed = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(failed.status).toBe(503);
    expect((await jsonOf(failed)).error?.code).toBe('admission_store_unavailable');

    // 同一客户端重连，同一 app 无需重建。
    redis.connect();
    await waitForAdmissionReady(redis);
    const recovered = await chatRequest(baseUrl, { secret: seeded.secret });
    expect(recovered.status).toBe(200);
  }, 15_000);
});

describe('shutdownAdapter 四步序列（真实 Pool + 真实 Redis，控制器追加项）', () => {
  it('真实资源上按 server.close → app.close → redis.close → pool.end 顺序全部成功；pool 关闭、redis 关闭后命令报错', async () => {
    const pool = new Pool({ connectionString: integrationDatabaseUrl() });
    const redis = createAdmissionRedis(integrationRedisUrl());
    await waitForAdmissionReady(redis);
    const target = buildTestApp(pool, redis);
    const baseUrl = await target.listen();

    try {
      // 关闭前 pool 与 redis 均可用（SELECT 1 / PING 实证）。
      await pool.query('SELECT 1');
      expect(await redis.ping()).toBe('PONG');

      const results = await shutdownAdapter({ server: target.app.server, app: target.app, redis, pool });

      // 四步按序执行且全部成功（toEqual 同时钉住顺序与每步 ok）。
      expect(results).toEqual([
        { step: 'server.close', ok: true },
        { step: 'app.close', ok: true },
        { step: 'redis.close', ok: true },
        { step: 'pool.end', ok: true },
      ]);

      // pool.end 后连接池关闭：再发查询立即拒绝。
      await expect(pool.query('SELECT 1')).rejects.toThrow();
      // redis 关闭后再 PING 报错。
      await expect(redis.ping()).rejects.toThrow();
      // server 已不再监听：原端口不接受新连接（fetch 连接被拒）。
      await expect(chatRequest(baseUrl)).rejects.toThrow();
    } catch (err) {
      // 失败路径兜底：重复关闭是幂等或拒绝，都吞掉，避免泄漏连接挂起 worker。
      await pool.end().catch(() => {});
      await closeAdmissionRedis(redis).catch(() => {});
      throw err;
    }
  }, 15_000);
});
