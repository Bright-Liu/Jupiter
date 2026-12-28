import { hashApiKeySecret, type AdmissionRedis } from '@jupiter/admission';
import { describe, expect, it } from 'vitest';

import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';

import type { AdapterConfig } from '../../../src/config.js';
import type { AttemptLedgerEvent } from '../../../src/executor/assist-executor.js';
import { createFakeSelector, type FakeSelector } from '../../../src/identity/fake.js';
import { buildAdapterApp } from '../../../src/server/app.js';
import type { FetchLike } from '../../../src/upstream/client.js';
import { StaticTokenCredentialProvider } from '../../../src/upstream/credentials.js';

/**
 * buildAdapterApp 的装配与路由单元测试（spec 3.2）。
 *
 * 全部依赖为内存假件：假 Pool（按 SQL 路由返回夹具行，仿 pg-store.test.ts）、
 * 假 AdmissionRedis（内存实现 rpmConsume/concurrencyAcquire/concurrencyRenew/hdel，
 * 仿 shared/admission/test/rpm-limiter.test.ts 的打桩模式）、fake selector、
 * 假上游 fetch（注入缝来自 executeAssist 的 ExecuteDeps，不为装配改变其签名）。
 *
 * 覆盖九类场景：401 缺凭证、401 防枚举同码、403 未授权模型（上游零调用反证）、
 * 429 RPM 带 Retry-After、429 并发、503 准入存储故障、非流式 200 双关联头、
 * 流式 SSE 分片与结束标记、客户端断开的生成器收尾（加固项 b）。
 * 另有一组关联日志用例：台账行与逐请求访问日志都能按 request_id 追溯。
 * 租约在真实 Redis 上的释放生命周期由 Task 9 集成套兜底；本文件断言到
 * 「生成器 finally 走到 + selector.release 被调」的层级。
 */

/** 与 caller-auth.ts SECRET_FORMAT 一致的明文形态：sk-seat-<32hex>.<43 base64url>。 */
const VALID_SECRET = `sk-seat-${'a'.repeat(32)}.${'A'.repeat(43)}`;
/** 格式合法但库里不存在的另一把 key（防枚举用例：未知与失效必须同码）。 */
const UNKNOWN_SECRET = `sk-seat-${'b'.repeat(32)}.${'B'.repeat(43)}`;
/** 夹具行的哈希与 Bearer 中的原始 secret 一一对应（共享包 hashApiKeySecret 生成）。 */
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

const PATTERN_ROW = {
  caller_id: 'caller-1',
  pattern: 'ge-streamassist',
  created_at: new Date('2026-01-01T00:00:00Z'),
};

/** 测试配置：与执行编排单测同款，补齐准入三字段与非缺省入站超时（tasks 4.3）。 */
function testConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': 'model-id-1' },
    bearerToken: 'fake-bearer-token',
    databaseUrl: 'postgres://fixture.invalid/seat',
    redisUrl: 'redis://fixture.invalid/0',
    trustedProxyCidrs: [],
    // 非缺省值：超时装配测试断言它们逐字落到底层 server 属性上。
    httpConnectionTimeoutMs: 15_000,
    httpRequestTimeoutMs: 45_000,
  };
}

/** GE SSE 单事件 data 行文本（stream 夹具同款结构）。 */
function geEvent(json: Record<string, unknown>): string {
  return `data: ${JSON.stringify(json)}\n\n`;
}

/** GE text 事件帧。 */
function textFrame(text: string): string {
  return geEvent({ answer: { replies: [{ groundedContent: { content: { text } } }] } });
}

/** 即时完整下发的假上游 2xx SSE Response。 */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

interface HangingUpstream {
  fetchImpl: FetchLike;
  /** 请求进入挂起段时 resolve。 */
  entered: Promise<void>;
  /** 手动关闭全部挂起流（兜底清理用）。 */
  closeAll: () => void;
}

/**
 * 挂起型假上游：先下发一帧 text 再无限挂起；注入的 merged signal 被 abort 时
 * 关闭流（等价真实 fetch 的断连行为），让消费端 reader.read() 立即返回 done。
 */
function createHangingUpstream(): HangingUpstream {
  const encoder = new TextEncoder();
  let resolveEntered: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    resolveEntered = resolve;
  });
  let closer: () => void = () => {};

  const fetchImpl: FetchLike = async (_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(textFrame('partial ')));
        closer = () => {
          try {
            controller.close();
          } catch {
            // 已关闭/已出错：幂等忽略。
          }
        };
        resolveEntered();
      },
    });
    init?.signal?.addEventListener('abort', () => closer(), { once: true });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  return { fetchImpl, entered, closeAll: () => closer() };
}

/** 假 AdmissionRedis 的内部状态（断言 RPM 窗口与租约集合用）。 */
interface FakeRedisState {
  rpmWindows: Map<string, { member: string; score: number }[]>;
  leases: Map<string, Set<string>>;
}

/** 假 AdmissionRedis：内存实现四个脚本命令，语义对齐 scripts/*.lua 的核心判定。 */
function createFakeAdmissionRedis(): { redis: AdmissionRedis; state: FakeRedisState } {
  const state: FakeRedisState = { rpmWindows: new Map(), leases: new Map() };
  const redis = {
    async rpmConsume(
      key: string,
      nowMs: number,
      windowMs: number,
      limit: number,
      member: string
    ): Promise<[number, number]> {
      const entries = (state.rpmWindows.get(key) ?? []).filter((e) => e.score > nowMs - windowMs);
      if (entries.length >= limit) {
        const earliest = entries.reduce(
          (min, e) => Math.min(min, e.score),
          Number.POSITIVE_INFINITY
        );
        state.rpmWindows.set(key, entries);
        return [0, Math.max(1, Math.ceil((earliest + windowMs - nowMs) / 1000))];
      }
      entries.push({ member, score: nowMs });
      state.rpmWindows.set(key, entries);
      return [1, 0];
    },
    async concurrencyAcquire(
      key: string,
      _nowMs: number,
      _ttlMs: number,
      limit: number,
      leaseId: string
    ): Promise<[number, number]> {
      const fields = state.leases.get(key) ?? new Set<string>();
      if (fields.size >= limit) {
        state.leases.set(key, fields);
        return [0, 60];
      }
      fields.add(leaseId);
      state.leases.set(key, fields);
      return [1, 0];
    },
    async concurrencyRenew(): Promise<number> {
      return 1;
    },
    async hdel(key: string, field: string): Promise<number> {
      return state.leases.get(key)?.delete(field) === true ? 1 : 0;
    },
  };
  return { redis: redis as unknown as AdmissionRedis, state };
}

/** buildAdapterApp 测试夹具的装配选项。 */
interface HarnessOptions {
  apiKeyRow?: Record<string, unknown>;
  callerRow?: Record<string, unknown>;
  patternRows?: Array<Record<string, unknown>>;
  /** findByHash 注入故障（PG 存储不可用场景）。 */
  findByHashError?: Error;
  /** 上游 fetch 实现；缺省为一次性完整 SSE 成功流。 */
  fetchImpl?: FetchLike;
  /** 打开「丢弃不支持参数」开关（ADAPTER_DROP_UNSUPPORTED_PARAMS）；缺省关闭即严格拒绝。 */
  dropUnsupportedParams?: boolean;
}

interface Harness {
  app: ReturnType<typeof buildAdapterApp>;
  selector: FakeSelector;
  redisState: FakeRedisState;
  ledgers: AttemptLedgerEvent[];
  /** 上游调用登记（URL + init），用于「上游未被调用」的反证与取消断言。 */
  upstreamCalls: Array<{ url: string; init?: RequestInit }>;
  /** 逐请求访问日志的收集（registerRequestLog 的 info 调用，msg 在前）。 */
  logEntries: Array<{ msg: string } & Record<string, unknown>>;
}

/** 组装一套内存依赖的 adapter 应用。 */
function createHarness(options: HarnessOptions = {}): Harness {
  const { redis, state } = createFakeAdmissionRedis();
  const apiKeyRow = { ...API_KEY_ROW, ...options.apiKeyRow };
  const callerRow = { ...CALLER_ROW, ...options.callerRow };
  const patternRows = options.patternRows ?? [PATTERN_ROW];

  // 假 Pool：按 SQL 特征路由到对应夹具行（仿 pg-store.test.ts 的打桩模式）。
  const pool = {
    query: async (sql: string, _values?: unknown[]) => {
      if (sql.includes('FROM api_keys WHERE')) {
        if (options.findByHashError !== undefined) throw options.findByHashError;
        return { rows: [apiKeyRow] };
      }
      if (sql.startsWith('UPDATE api_keys')) return { rows: [] };
      if (sql.includes('FROM callers WHERE')) return { rows: [callerRow] };
      if (sql.includes('FROM caller_models')) return { rows: patternRows };
      throw new Error(`fake pool: unexpected query: ${sql.slice(0, 60)}`);
    },
  } as unknown as Pool;

  const selector = createFakeSelector();
  const upstreamCalls: Array<{ url: string; init?: RequestInit }> = [];
  const baseUpstream: FetchLike =
    options.fetchImpl ??
    ((url, init) => {
      return Promise.resolve(sseResponse([textFrame('你好，世界')]));
    });
  const upstream: FetchLike = (url, init) => {
    upstreamCalls.push({ url, init });
    return baseUpstream(url, init);
  };

  const ledgers: AttemptLedgerEvent[] = [];
  const logEntries: Array<{ msg: string } & Record<string, unknown>> = [];
  const app = buildAdapterApp({
    pool,
    redis,
    config: { ...testConfig(), dropUnsupportedParams: options.dropUnsupportedParams },
    identitySelector: selector,
    log: {
      info: (obj, msg) => {
        logEntries.push({ msg, ...(obj as Record<string, unknown>) });
      },
    },
    executor: {
      fetchImpl: upstream,
      provider: new StaticTokenCredentialProvider('fake-bearer-token'),
      onLedger: (event) => {
        ledgers.push(event);
      },
      metrics: { observeAttempt: () => {} },
    },
  });
  return { app, selector, redisState: state, ledgers, upstreamCalls, logEntries };
}

/** 发起 /v1/chat/completions 注入请求；token 为 null 时不带 Authorization 头。 */
function injectChat(
  app: Harness['app'],
  options: {
    model?: string;
    stream?: boolean;
    token?: string | null;
    signal?: AbortSignal;
    /** 追加的请求头（如调用方自带的 x-request-id）。 */
    headers?: Record<string, string>;
    /** 追加进请求体的字段（如 agent 客户端的 tools）。 */
    extraBody?: Record<string, unknown>;
  } = {}
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token !== null) {
    headers.authorization = `Bearer ${options.token ?? VALID_SECRET}`;
  }
  Object.assign(headers, options.headers);
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers,
    payload: {
      model: options.model ?? 'ge-streamassist',
      stream: options.stream ?? false,
      messages: [{ role: 'user', content: 'hi' }],
      ...options.extraBody,
    },
    signal: options.signal,
  });
}

/** 轮询等待条件成立；abort 触发的异步收尾没有精确完成信号，用轮询断言。 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met within timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('入站超时装配（tasks 4.3：config 两个毫秒值 → server 属性）', () => {
  it('connectionTimeout/requestTimeout/keepAliveTimeout 经 Fastify 选项、headersTimeout 直设，逐字落到 server 属性', () => {
    const { app } = createHarness();
    const server = app.server;

    // 非缺省夹具值（15s/45s）证明值来自 config 而非 Fastify 缺省。
    expect(server.timeout).toBe(15_000); // connectionTimeout：socket 不活动回收
    expect(server.requestTimeout).toBe(45_000); // 请求接收时限（不覆盖 SSE 响应与上游调用）
    expect(server.headersTimeout).toBe(15_000); // Fastify v5 非选项，listen 前直设
    expect(server.keepAliveTimeout).toBe(15_000); // 空闲 keep-alive 回收
  });
});

describe('准入链拒绝路径（装配顺序：关联 ID → 鉴权 → 模型授权 → RPM → 并发 → 上游）', () => {
  it('无 Authorization → 401 caller_api_key_required，OpenAI 兼容错误体含 request_id，上游零调用', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, { token: null });

    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.error.code).toBe('caller_api_key_required');
    expect(body.error.type).toBe('invalid_request_error');
    expect(typeof body.error.request_id).toBe('string');
    expect(body.error.request_id.length).toBeGreaterThan(0);
    // 关联 ID 双响应头与错误体 request_id 同源（correlationHook 在 onRequest 全局生效）。
    expect(res.headers['x-request-id']).toBe(body.error.request_id);
    expect(res.headers['x-oneapi-request-id']).toBe(body.error.request_id);
    expect(harness.upstreamCalls).toHaveLength(0);
    expect(harness.selector.selectCalls).toHaveLength(0);
  });

  it('未知 key 与已吊销 key → 同为 401 caller_api_key_invalid（防枚举：不区分原因）', async () => {
    const unknownApp = createHarness().app;
    const unknown = await injectChat(unknownApp, { token: UNKNOWN_SECRET });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.code).toBe('caller_api_key_invalid');

    const revokedApp = createHarness({ apiKeyRow: { status: 'revoked' } }).app;
    const revoked = await injectChat(revokedApp, { token: VALID_SECRET });
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json().error.code).toBe('caller_api_key_invalid');
    // 同一条防枚举消息（spec：鉴权失败响应 MUST NOT 携带可用于枚举密钥的细节）。
    expect(revoked.json().error.message).toBe(unknown.json().error.message);
  });

  it('未授权模型 → 403 model_not_allowed，且上游 fake 零调用（spec「未授权模型」反证）', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, { model: 'ge-not-authorized' });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('model_not_allowed');
    // 反证：拒绝发生在身份选择、上游调用与台账之前。
    expect(harness.upstreamCalls).toHaveLength(0);
    expect(harness.selector.selectCalls).toHaveLength(0);
    expect(harness.ledgers).toHaveLength(0);
  });

  it('RPM 超限 → 429 caller_rpm_limit_exceeded 且携带秒级 Retry-After 头', async () => {
    const harness = createHarness({ callerRow: { rpm_limit: 1 } });

    const first = await injectChat(harness.app);
    expect(first.statusCode).toBe(200);

    const second = await injectChat(harness.app);
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe('caller_rpm_limit_exceeded');
    const retryAfter = Number(second.headers['retry-after']);
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    // 第二次请求被拒时上游只被第一次调用过。
    expect(harness.upstreamCalls).toHaveLength(1);
  });

  it('并发超限 → 429 caller_concurrency_limit_exceeded（在飞请求持有租约期间拒绝新请求）', async () => {
    const hanging = createHangingUpstream();
    const harness = createHarness({
      callerRow: { max_concurrency: 1 },
      fetchImpl: hanging.fetchImpl,
    });

    // 第一路请求挂在上游段，持有并发租约。
    const held = injectChat(harness.app, { stream: true });
    await hanging.entered;
    expect(harness.redisState.leases.get('seat:conc:caller-1')?.size).toBe(1);

    const second = await injectChat(harness.app);
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe('caller_concurrency_limit_exceeded');
    expect(second.json().error.request_id).toBeTruthy();

    // 清理：关闭挂起的上游流，让第一路请求正常收尾并释放租约。
    hanging.closeAll();
    const first = await held;
    expect(first.statusCode).toBe(200);
  });

  it('PG 准入存储故障 → 503 admission_store_unavailable 且带 Retry-After（fail closed）', async () => {
    const harness = createHarness({ findByHashError: new Error('db down') });

    const res = await injectChat(harness.app);

    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('admission_store_unavailable');
    expect(res.headers['retry-after']).toBeTruthy();
    expect(harness.upstreamCalls).toHaveLength(0);
  });
});

describe('对话路由上游段（parseChatRequest → 断开接线 → 完整消费 executeAssist）', () => {
  it('有效非流式请求 → 200 JSON，响应头含 x-request-id 与 x-oneapi-request-id 双关联头', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, { stream: false });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-oneapi-request-id']).toBe(res.headers['x-request-id']);

    const completion = res.json();
    expect(completion.object).toBe('chat.completion');
    expect(completion.model).toBe('ge-streamassist');
    expect(completion.choices[0].message.content).toBe('你好，世界');
    expect(completion.choices[0].finish_reason).toBe('stop');
    expect(completion.id).toMatch(/^chatcmpl-[0-9a-f]{12}$/);

    // 完整消费的收尾证据：身份按 success 释放一次，台账一条，并发租约已释放。
    expect(harness.selector.selectCalls).toHaveLength(1);
    expect(harness.selector.releaseCalls).toHaveLength(1);
    expect(harness.selector.releaseCalls[0]?.result).toBe('success');
    expect(harness.ledgers).toHaveLength(1);
    expect(harness.ledgers[0]?.status).toBe('success');
    expect(harness.redisState.leases.get('seat:conc:caller-1')?.size ?? 0).toBe(0);
  });

  it('有效流式请求 → text/event-stream 分片（role 首帧、内容帧、stop 帧）与 [DONE] 结束标记', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, { stream: true });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    // 流式响应同样携带统一关联响应头（spec「New API 发起流式请求」场景）。
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-oneapi-request-id']).toBe(res.headers['x-request-id']);

    const payloads = res.body
      .split('\n\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice('data: '.length));
    expect(payloads.length).toBeGreaterThanOrEqual(4);
    const chunks = payloads
      .filter((payload) => payload !== '[DONE]')
      .map((payload) => JSON.parse(payload));
    expect(chunks[0]?.choices?.[0]?.delta).toEqual({ role: 'assistant' });
    expect(chunks[1]?.choices?.[0]?.delta).toEqual({ content: '你好，世界' });
    expect(chunks.some((chunk) => chunk.choices?.[0]?.finish_reason === 'stop')).toBe(true);
    expect(payloads[payloads.length - 1]).toBe('[DONE]');

    expect(harness.selector.releaseCalls).toHaveLength(1);
    expect(harness.selector.releaseCalls[0]?.result).toBe('success');
  });

  it('客户端断开 → 上游取消、生成器收尾、身份按 cancelled 释放（加固项 b 的路由层纪律）', async () => {
    // app.inject 的 signal 选项在本组合（fastify 5.12 + light-my-request 6.8.4）下
    // 不销毁 mock 请求（实测探针：abort 后 raw 无 close/error、inject 永不结算），
    // 断开场景改用真实监听 + 真实 fetch abort，触发真实的服务端断开信号。
    const hanging = createHangingUpstream();
    const harness = createHarness({ fetchImpl: hanging.fetchImpl });

    await harness.app.listen({ port: 0, host: '127.0.0.1' });
    const address = harness.app.server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const controller = new AbortController();
    const held = fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${VALID_SECRET}`,
      },
      body: JSON.stringify({
        model: 'ge-streamassist',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: controller.signal,
    })
      .then((res) => res.text())
      .catch(() => 'aborted');
    await hanging.entered;
    // 已进入流式输出：上游被调用恰一次。
    expect(harness.upstreamCalls).toHaveLength(1);

    // 真实客户端断开：abort 使底层 socket 关闭，服务端响应流随之销毁，
    // 处理器的断开信号接线（reply.raw close 且未写完 / request.raw error）触发取消。
    controller.abort();
    const clientBody = await held;

    // 生成器收尾证据（轮询）：身份租约按 cancelled 释放恰一次，台账记取消，
    // 上游 fetch 收到中止信号。
    await waitFor(() => harness.selector.releaseCalls.length === 1);
    expect(harness.selector.releaseCalls[0]?.result).toBe('cancelled');
    expect(harness.upstreamCalls[0]?.init?.signal?.aborted).toBe(true);
    expect(harness.ledgers).toHaveLength(1);
    expect(harness.ledgers[0]?.status).toBe('cancelled');
    // 并发租约也已释放：attachLeaseReleaseHooks 的 abort 路径与成功路径同样把假 Redis
    // 租约集合排空（abort 触发的异步释放没有精确完成信号，用轮询断言）。
    await waitFor(() => (harness.redisState.leases.get('seat:conc:caller-1')?.size ?? 0) === 0);
    expect(harness.redisState.leases.get('seat:conc:caller-1')?.size ?? 0).toBe(0);
    // 取消路径不产出 [DONE] 结束标记（客户端侧要么已中断读流，要么只收到部分分片）。
    expect(clientBody === 'aborted' || !clientBody.includes('data: [DONE]')).toBe(true);

    await harness.app.close();
    hanging.closeAll();
  }, 10_000);
});

describe('关联日志：按 request_id 追溯请求与尝试', () => {
  /** 过滤出逐请求访问日志行。 */
  function completedLogs(harness: Harness): Array<{ msg: string } & Record<string, unknown>> {
    return harness.logEntries.filter((entry) => entry.msg === 'request completed');
  }

  it('台账行带 correlationId，与响应头 x-request-id 同值', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app);

    expect(res.statusCode).toBe(200);
    expect(harness.ledgers).toHaveLength(1);
    expect(harness.ledgers[0]).toMatchObject({
      correlationId: res.headers['x-request-id'],
      callerId: 'caller-1',
      model: 'ge-streamassist',
    });
  });

  it('调用方传入合法 X-Request-Id 时全程沿用：响应头、台账行、访问日志三处同值', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, { headers: { 'x-request-id': 'req-log-trace-0001' } });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toBe('req-log-trace-0001');
    expect(harness.ledgers[0]?.correlationId).toBe('req-log-trace-0001');

    const completed = completedLogs(harness);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      route: '/v1/chat/completions',
      statusCode: 200,
      callerId: 'caller-1',
      correlationId: 'req-log-trace-0001',
    });
    expect(typeof completed[0]?.durationMs).toBe('number');
    expect(typeof completed[0]?.sourceIp).toBe('string');
    // 成功请求没有被拒，访问日志不带 errorCode。
    expect(completed[0]).not.toHaveProperty('errorCode');
  });

  it('鉴权被拒的请求没有台账行，访问日志记下状态码与稳定错误码', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, {
      token: null,
      headers: { 'x-request-id': 'req-log-anon-0001' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json().error.request_id).toBe('req-log-anon-0001');
    expect(harness.ledgers).toHaveLength(0);

    const completed = completedLogs(harness);
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      route: '/v1/chat/completions',
      statusCode: 401,
      callerId: '__anonymous__',
      correlationId: 'req-log-anon-0001',
      errorCode: 'caller_api_key_required',
    });
  });

  it('健康探针不记访问日志', async () => {
    const harness = createHarness();

    const res = await harness.app.inject({ method: 'GET', url: '/health/live' });

    expect(res.statusCode).toBe(200);
    expect(completedLogs(harness)).toHaveLength(0);
  });
});

describe('不支持的请求参数：缺省严格拒绝，开关打开后丢弃并明示', () => {
  /** agent 客户端（如 dsh）的典型附加字段：工具定义与工具选择。 */
  const agentFields = {
    tools: [
      { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } },
    ],
    tool_choice: 'auto',
  };

  it('缺省严格拒绝：400 且消息点名 tools，上游零调用，无丢弃响应头', async () => {
    const harness = createHarness();

    const res = await injectChat(harness.app, { extraBody: agentFields });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('unsupported parameter: tools');
    expect(harness.upstreamCalls).toHaveLength(0);
    expect(res.headers['x-jupiter-dropped-params']).toBeUndefined();
  });

  it('开关打开：照常对话返回 200，响应头与访问日志列出被丢弃的参数', async () => {
    const harness = createHarness({ dropUnsupportedParams: true });

    const res = await injectChat(harness.app, { extraBody: agentFields });

    expect(res.statusCode).toBe(200);
    expect(harness.upstreamCalls).toHaveLength(1);
    expect(res.headers['x-jupiter-dropped-params']).toBe('tools,tool_choice');
    const completed = harness.logEntries.filter((entry) => entry.msg === 'request completed');
    expect(completed[0]).toMatchObject({ statusCode: 200, droppedParams: 'tools,tool_choice' });
  });

  it('开关打开：流式响应同样带丢弃响应头', async () => {
    const harness = createHarness({ dropUnsupportedParams: true });

    const res = await injectChat(harness.app, { stream: true, extraBody: agentFields });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['x-jupiter-dropped-params']).toBe('tools,tool_choice');
  });

  it('没有丢弃任何参数时不出现该响应头', async () => {
    const harness = createHarness({ dropUnsupportedParams: true });

    const res = await injectChat(harness.app);

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-jupiter-dropped-params']).toBeUndefined();
    const completed = harness.logEntries.filter((entry) => entry.msg === 'request completed');
    expect(completed[0]).not.toHaveProperty('droppedParams');
  });
});
