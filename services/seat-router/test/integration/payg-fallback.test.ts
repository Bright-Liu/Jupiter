import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Registry } from 'prom-client';
import { Redis } from 'ioredis';
import { type Client, Client as PgClient, type Pool } from 'pg';

import type { Channel3LedgerEvent } from '@jupiter/contracts';

import { buildApp, registerInferenceRoutes } from '../../src/app.js';
import { createAdmissionRedis } from '../../src/admission/redis.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createChatCompletionsHandler } from '../../src/routes/chat-dispatch.js';
import { SchedulingUnavailableError } from '../../src/scheduling/scheduling-errors.js';
import { SchedulingEventRepository } from '../../src/scheduling/scheduling-event-repository.js';
import type { DispatchOutcome, DispatchRoundRequest } from '../../src/scheduling/dispatch-service.js';
import { BudgetStore, PAYG_KEY_PREFIX } from '../../src/payg/budget-store.js';
import { PaygConfigSnapshot } from '../../src/payg/config-snapshot.js';
import { FallbackOrchestrator } from '../../src/payg/fallback-orchestrator.js';
import { PaygLedgerSink } from '../../src/payg/payg-ledger-sink.js';
import { PaygMetrics } from '../../src/payg/payg-metrics.js';
import { PaygPolicyRepository } from '../../src/payg/policy-repository.js';
import { PaygSettingsRepository } from '../../src/payg/settings-repository.js';
import {
  PAYG_CREDENTIAL_REF,
  PAYG_PROJECT_REF_PLACEHOLDER,
} from '../../src/payg/payg-assembly.js';
import { PaygProviderError } from '../../src/payg/provider-types.js';
import type {
  CanonicalPaygRequest,
  CanonicalPaygResponse,
  OfficialApiProvider,
  PaygStreamChunk,
  ProviderCallContext,
} from '../../src/payg/provider-types.js';
import { DEFAULT_DATABASE_URL, DEFAULT_REDIS_URL, dropSeatControlSchema } from './support.js';

/**
 * PAYG 兜底全链路集成测试（add-payg-fallback-guard tasks 4.3/4.4 判定面，design 6 组 6.1–6.4）。
 *
 * 链路形态：fastify inject 打 chat completions 路由（admission 桩预置 caller 授权三字段与
 * admittedModel）→ 桩 dispatch 驱动失败现场 → 真 FallbackOrchestrator → 真 PaygConfigSnapshot
 * （真 PG settings/policies 仓库 + 真 Redis 订阅失效）→ 真 BudgetStore（真 Redis Lua 预留/结算/
 * kill 强读）→ 桩 provider（计数、不触网）。台账 sink 用记录型 writer（seat_ledger.attempts 表
 * 结构归 complete-ledger-pipeline，本文件不建表，落库语义由单测与该 change 覆盖）。
 *
 * 执行惯例（照 payg-budget-dual-replica.test.ts 口径）：模块加载时探活 PG 与 Redis，任一不可达
 * 时整组用例 skip（用例名保留，不删除），CI/本地 compose 环境自动执行。
 *
 * 覆盖（验收红线 #26「默认零付费流量」为纲）：
 * - 默认一票否决：settings 无行且 caller 无授权字段，失败现场不进编排器业务面，provider 零调用；
 * - 显式授权成功：三重授权链全过，provider 恰一次，预算按真实 usage 结算，台账一条 success；
 * - 预算硬停：day 上限低于单请求预估，reserve 拒绝，provider 零调用；
 * - kill 传播：强读命中，503 model_dispatch_unavailable，provider 零调用；
 * - 流式已开始（headersSent）后超时：授权齐备也不切换，响应为截断 SSE，provider 零调用；
 * - 官方上游失败：映射 502，provider 恰好一次（无重试），台账一条 failed。
 *
 * 安全红线：provider 是进程内桩，绝不触网；credentialRef 只用 Secret 引用名常量，
 * 全文件无 GEMINI_API_KEY 真值；台账断言不含提示词正文。
 */

/** PG 探活：连接成功即判定可用（connect 后立即 end，不留连接）。 */
async function probePg(databaseUrl: string): Promise<boolean> {
  const client = new PgClient({ connectionString: databaseUrl });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    client.end().catch(() => undefined);
  }
}

/** Redis 探活：与 payg-budget-dual-replica.test.ts 同法（lazyConnect + ping）。 */
async function probeRedis(url: string): Promise<boolean> {
  const client = new Redis(url, { lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 1 });
  client.on('error', () => undefined); // 探活失败是预期分支，静默（close 后客户端即丢弃）。
  try {
    await client.connect();
    await client.ping();
    return true;
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

const DATABASE_URL = process.env.DATABASE_URL?.trim() ?? DEFAULT_DATABASE_URL;
const REDIS_URL = process.env.REDIS_URL?.trim() ?? DEFAULT_REDIS_URL;

const pgAvailable = await probePg(DATABASE_URL);
const redisAvailable = await probeRedis(REDIS_URL);
const describeFull = pgAvailable && redisAvailable ? describe : describe.skip;

const CHAT_BODY = { model: 'agy-gemini-4-carbon', messages: [{ role: 'user', content: '你好' }] };
const POLICY_ID = 'pol-it-fallback';

/** 预算键空间清理（SCAN payg:* 全删，与 dual-replica 同法），让每个用例从空预算与无 kill 开始。 */
async function deletePaygKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${PAYG_KEY_PREFIX}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/** 官方 API provider 桩：计数 generate/stream 调用次数，可编程失败；绝不触网。 */
class StubOfficialProvider implements OfficialApiProvider {
  generateCalls = 0;
  streamCalls = 0;
  failure: PaygProviderError | undefined;

  reset(): void {
    this.generateCalls = 0;
    this.streamCalls = 0;
    this.failure = undefined;
  }

  async generate(_req: CanonicalPaygRequest, _ctx: ProviderCallContext): Promise<CanonicalPaygResponse> {
    this.generateCalls += 1;
    if (this.failure !== undefined) throw this.failure;
    return {
      content: 'fallback-answer',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 11, candidatesTokens: 7, thoughtsTokens: 0, cachedTokens: 0, totalTokens: 18 },
      usageMissing: false,
    };
  }

  async *stream(_req: CanonicalPaygRequest, _ctx: ProviderCallContext): AsyncGenerator<PaygStreamChunk> {
    this.streamCalls += 1;
    // 本文件的用例都不该走到流式 provider；真流式帧序由 fallback-orchestrator 单测覆盖。
    throw new Error('stub provider stream not expected in this suite');
  }
}

describeFull('PAYG 兜底全链路（真 PG/Redis，桩 provider 不触网）', () => {
  let admin: Client;
  let pool: Pool;
  let paygRedis: Redis;
  let subscriberRedis: Redis;
  let budget: BudgetStore;
  let snapshot: PaygConfigSnapshot;
  let provider: StubOfficialProvider;
  let orchestrator: FallbackOrchestrator;
  let settingsRepo: PaygSettingsRepository;
  let policyRepo: PaygPolicyRepository;
  /** 记录型台账 writer 的捕获数组；beforeEach 清空。 */
  const ledgerEvents: Channel3LedgerEvent[] = [];
  const createdApps: FastifyInstance[] = [];

  beforeAll(async () => {
    admin = new PgClient({ connectionString: DATABASE_URL });
    await admin.connect();
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl: DATABASE_URL });
    pool = await createDb({ databaseUrl: DATABASE_URL });
    settingsRepo = new PaygSettingsRepository(pool);
    policyRepo = new PaygPolicyRepository(pool);

    // 两条专用 Redis 连接（一 store 一连接，照 payg-assembly 生产装配同法）。
    paygRedis = createAdmissionRedis(REDIS_URL);
    subscriberRedis = createAdmissionRedis(REDIS_URL);
    budget = new BudgetStore({ redis: paygRedis });
    snapshot = new PaygConfigSnapshot({ settings: settingsRepo, policies: policyRepo, redis: subscriberRedis, ttlMs: 2_000 });

    provider = new StubOfficialProvider();
    const metrics = new PaygMetrics({ registry: new Registry() });
    const ledger = new PaygLedgerSink(async (event) => {
      ledgerEvents.push(event as Channel3LedgerEvent);
    });
    // 告警事件（tasks 4.4）：照生产装配 payg-assembly 同法接 SchedulingEventRepository。
    const schedulingEvents = new SchedulingEventRepository(pool);
    orchestrator = new FallbackOrchestrator({
      envEnabled: true,
      provider,
      snapshot,
      budget,
      metrics,
      ledger,
      alertEvents: (input) =>
        schedulingEvents.append({
          kind: input.kind,
          ...(input.callerId !== undefined ? { callerId: input.callerId } : {}),
          ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
          ...(input.details !== undefined ? { details: input.details } : {}),
        }),
      timeoutMs: 5_000,
      projectRef: PAYG_PROJECT_REF_PLACEHOLDER,
      credentialRef: PAYG_CREDENTIAL_REF,
    });
  });

  beforeEach(async () => {
    await admin.query(
      'TRUNCATE seat_control.payg_settings, seat_control.payg_fallback_policies, seat_control.scheduling_events'
    );
    await deletePaygKeys(paygRedis);
    snapshot.invalidate(); // 快照有 TTL 缓存，直连 TRUNCATE 不发 pub/sub，必须手动失效。
    provider.reset();
    ledgerEvents.length = 0;
  });

  afterAll(async () => {
    for (const app of createdApps) await app.close().catch(() => undefined);
    await paygRedis?.quit().catch(() => undefined);
    await subscriberRedis?.quit().catch(() => undefined);
    if (pool) await closeDb(pool);
    await admin?.end().catch(() => undefined);
  });

  /** 显式授权夹具：settings 单行 enabled + 命中模型的启用 policy。 */
  async function seedAuthorizedConfig(policyPatch: Partial<Parameters<PaygPolicyRepository['create']>[0]> = {}): Promise<void> {
    await policyRepo.create({
      policyId: POLICY_ID,
      displayName: '集成测试兜底策略',
      enabled: true,
      provider: 'gemini-dev',
      allowedModels: ['agy-gemini-*'],
      triggerClasses: ['pool_exhausted', 'upstream_429', 'upstream_timeout', 'upstream_403'],
      dayTokenLimit: 100_000,
      monthTokenLimit: 1_000_000,
      dayRequestLimit: 100,
      alertThresholdPct: 80,
      modelMap: { 'agy-gemini-*': 'gemini-3-pro' },
      ...policyPatch,
    });
    await settingsRepo.create({ enabled: true, activePolicyId: POLICY_ID }, 'it-fallback');
  }

  /** 构建注入真编排器的 chat 应用；admission 桩按需预置 caller 三字段与 admittedModel。 */
  function buildItApp(
    dispatchBehavior: (req: DispatchRoundRequest) => Promise<DispatchOutcome>,
    options: { withCallerGrant?: boolean } = {}
  ): FastifyInstance {
    const app = buildApp();
    registerInferenceRoutes(app, {
      admission: async (request) => {
        const caller: Record<string, unknown> = { callerId: 'caller-it-1' };
        if (options.withCallerGrant === true) {
          caller.fallbackEnabled = true;
          caller.allowedFallbackFamilies = ['official-api'];
          caller.fallbackPolicyId = POLICY_ID;
          (request as unknown as { admittedModel?: string }).admittedModel = 'agy-gemini-*';
        }
        (request as unknown as { caller?: unknown }).caller = caller;
      },
      dispatch: createChatCompletionsHandler({
        dispatch: { dispatchRound: dispatchBehavior },
        roundTimeoutMs: 5_000,
        fallback: orchestrator,
      }),
    });
    createdApps.push(app);
    return app;
  }

  it('默认一票否决：settings 无行且 caller 无授权字段，池耗尽现场不进编排器业务面，provider 零调用', async () => {
    const poolAttemptIds: string[] = [];
    const app = buildItApp(async (req) => {
      poolAttemptIds.push(req.attemptId);
      throw new SchedulingUnavailableError('no available identity', 42);
    });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: CHAT_BODY });

    // 原失败终态逐字保留：503 model_dispatch_unavailable + Retry-After。
    expect(response.statusCode).toBe(503);
    const body = response.json();
    expect(body.error.code).toBe('model_dispatch_unavailable');
    expect(response.headers['retry-after']).toBe('42');
    // 验收红线 #26：零付费流量——provider 未被调用、台账无事件、预算无预留。
    expect(provider.generateCalls).toBe(0);
    expect(provider.streamCalls).toBe(0);
    expect(ledgerEvents).toHaveLength(0);
    const snap = await budget.getSnapshot(POLICY_ID);
    expect(snap.day.requests).toBe(0);
    expect(snap.day.usedTokens).toBe(0);
  });

  it('显式授权成功路径：三重授权链全过，provider 恰一次，预算按真实 usage 结算，台账一条 success', async () => {
    await seedAuthorizedConfig();
    const poolAttemptIds: string[] = [];
    const app = buildItApp(async (req) => {
      poolAttemptIds.push(req.attemptId);
      throw new SchedulingUnavailableError('no available identity', 42);
    }, { withCallerGrant: true });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: CHAT_BODY });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.choices[0].message.content).toBe('fallback-answer');
    expect(body.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
    expect(String(body.id)).toMatch(/^chatcmpl-att_[0-9a-f-]{36}$/);
    expect(provider.generateCalls).toBe(1);

    // 台账：恰一条 success，attemptId 新生成（不等于原池 attemptId），凭据只出现引用名。
    // 竞态说明：sink.end() 已提交响应，settle/台账 I/O 在 handler 续段里完成后才落数组，
    // inject 返回时未必可见，用 vi.waitFor 等记账落定（design 5.2 g 的异步结算语义）。
    await vi.waitFor(() => expect(ledgerEvents).toHaveLength(1));
    const event = ledgerEvents[0]!;
    expect(event.result.status).toBe('success');
    expect(event.correlation.attempt_id).toMatch(/^att_[0-9a-f-]{36}$/);
    expect(event.correlation.attempt_id).not.toBe(poolAttemptIds[0]);
    expect(event.origin.credential_ref).toBe('secret:seat-router-secret/GEMINI_API_KEY');
    expect(event.fallback).toBe(true);

    // 预算：预留-结算闭环，used 等于真实 usage total，预留清零（结算在响应后续段完成，waitFor）。
    await vi.waitFor(async () => {
      const snap = await budget.getSnapshot(POLICY_ID);
      expect(snap.day.requests).toBe(1);
      expect(snap.day.usedTokens).toBe(18);
      expect(snap.day.reservedTokens).toBe(0);
    });
  });

  it('预算硬停：day 上限低于单请求预估——reserve 拒绝 503 payg_budget_exceeded，provider 零调用，hard_stop 告警事件落 scheduling_events（tasks 4.4）', async () => {
    await seedAuthorizedConfig({ dayTokenLimit: 10 });
    const app = buildItApp(async () => {
      throw new SchedulingUnavailableError('no available identity', 42);
    }, { withCallerGrant: true });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: CHAT_BODY });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('payg_budget_exceeded');
    expect(provider.generateCalls).toBe(0);
    expect(ledgerEvents).toHaveLength(0);
    // 告警事件（tasks 4.4）：编排器经 SchedulingEventRepository 异步写 payg_hard_stop
    // 一条（fire-and-forget，转交不阻塞响应回程，断言用 waitFor 轮询落库）。
    await vi.waitFor(async () => {
      const events = await admin.query(
        "SELECT kind, caller_id, details FROM seat_control.scheduling_events WHERE kind LIKE 'payg_%'"
      );
      expect(events.rows).toHaveLength(1);
      expect(events.rows[0]!.kind).toBe('payg_hard_stop');
      expect(events.rows[0]!.details).toMatchObject({ policy_id: POLICY_ID, period: 'day' });
    });
  });

  it('kill 传播：强读命中置位开关——503 model_dispatch_unavailable，provider 零调用', async () => {
    await seedAuthorizedConfig();
    await budget.setKill('it-fallback-kill');
    const app = buildItApp(async () => {
      throw new SchedulingUnavailableError('no available identity', 42);
    }, { withCallerGrant: true });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: CHAT_BODY });

    // 评审 P2-3 定案：kill 复用 503 model_dispatch_unavailable，不新增错误码。
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('model_dispatch_unavailable');
    expect(provider.generateCalls).toBe(0);
    expect(ledgerEvents).toHaveLength(0);
  });

  it('流式已开始（headersSent）后 dispatch 超时：授权齐备也不切换，响应为截断 SSE，provider 零调用', async () => {
    await seedAuthorizedConfig();
    const app = buildItApp(async (req) => {
      // 桩 dispatch 先驱动 sink 发出头与一帧（模拟上游已开始回程），再回 timeout 终态。
      req.sink?.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
      req.sink?.write(new TextEncoder().encode('data: {"delta":"he"}\n\n'));
      return { status: 'timeout', identityId: 'agy-aaa' };
    }, { withCallerGrant: true });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: { ...CHAT_BODY, stream: true } });

    // 响应已劫持，只能截断收尾（200 SSE），绝不在中途改道官方 API。
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.payload).toContain('data: {"delta":"he"}');
    expect(provider.generateCalls).toBe(0);
    expect(provider.streamCalls).toBe(0);
    expect(ledgerEvents).toHaveLength(0);
  });

  it('官方上游失败：映射 502 model_dispatch_upstream_error，provider 恰好一次（无重试），台账一条 failed', async () => {
    await seedAuthorizedConfig();
    // resultClass 用词表值（真实 provider 429→provider_rate_limited，见 gemini-dev-provider）。
    provider.failure = new PaygProviderError('provider_rate_limited', 'upstream rate limited', 429);
    const app = buildItApp(async () => {
      throw new SchedulingUnavailableError('no available identity', 42);
    }, { withCallerGrant: true });

    const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: CHAT_BODY });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe('model_dispatch_upstream_error');
    // 单次保证（design 5.3）：恰好一次 provider 调用，无跨 key/跨尝试重试。
    expect(provider.generateCalls).toBe(1);
    // 台账 failed 事件同样在响应后续段落定（waitFor）。
    await vi.waitFor(() => expect(ledgerEvents).toHaveLength(1));
    expect(ledgerEvents[0]!.result.status).toBe('failed');
  });
});
