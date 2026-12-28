import { Registry } from 'prom-client';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { buildApp, registerInferenceRoutes } from '../../src/app.js';
import { createChatCompletionsHandler } from '../../src/routes/chat-dispatch.js';
import { CandidateSelector } from '../../src/scheduling/candidate-selector.js';
import { DispatchService } from '../../src/scheduling/dispatch-service.js';
import { DispatchReliabilityMetrics } from '../../src/scheduling/reliability-metrics.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';
import type { IdentityStateEntry, Rate429Snapshot, StickyBinding } from '../../src/scheduling/identity-state-store.js';
import type { SchedulingSessionKey } from '../../src/scheduling/session-resolver.js';
import type {
  SeatAgentClient,
  SeatDispatchRequest,
  SeatDispatchResult,
} from '../../src/scheduling/seat-agent.js';

/**
 * 派发可靠性的 buildApp+inject 回归（harden-dispatch-state-machine tasks.md 3.3/6.4/7.2）：
 * 真实 CandidateSelector + 真实 DispatchService 驱动完整处理链（stub 存储与 agent），
 * 不依赖 PG/Redis/docker。真实 Redis/PG 用例统一后移九江集成运行。
 */

const T0 = 1_700_000_000_000;
const MODEL = 'gemini-2.5-pro';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function identityRecord(identityId: string, overrides: Partial<PoolIdentityRecord> = {}): PoolIdentityRecord {
  return {
    identityId,
    channel: 'channel2',
    projectRef: 'sample-ge-project',
    credentialRef: `k8s:secret/jupiter/ge-credentials/${identityId}`,
    allowedModels: [MODEL],
    maxConcurrency: 2,
    enabled: true,
    tosFrozen: false,
    quotaExhausted: false,
    cooldownUntil: null,
    ...overrides,
  } as PoolIdentityRecord;
}

function stateEntry(overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return { state: 'warm_idle', pod: null, generation: 1, updatedAtMs: T0, ...overrides };
}

function sessionKey(): SchedulingSessionKey {
  return { callerId: 'caller-1', sessionDigest: 'a'.repeat(32) };
}

interface FakeStateOptions {
  state?: IdentityStateEntry | null;
  rate429?: Rate429Snapshot;
  inflight?: number;
}

/** 可编程状态源桩：选择器读状态/冷却/并发，身份清单只有 agy-1。 */
function createStateSource(options: FakeStateOptions = {}) {
  return {
    async getState(_identityId: string): Promise<IdentityStateEntry | null> {
      return options.state ?? null;
    },
    async countInflight(_identityId: string, _nowMs: number): Promise<number> {
      return options.inflight ?? 0;
    },
    async getRate429(_identityId: string, nowMs: number): Promise<Rate429Snapshot> {
      return options.rate429 ?? { count: 0, windowStartMs: nowMs, cooldownUntilMs: null };
    },
  };
}

/** 假租约存储（field=expireAt，与真实 HASH 存活语义一致），记录续期与释放。 */
function createLeaseStore() {
  const leases = new Map<string, number>();
  const renewCalls: string[] = [];
  const releases: Array<{ leaseId: string; released: boolean }> = [];
  return {
    leases,
    renewCalls,
    releases,
    store: {
      async acquireInflightSlot(
        _identityId: string,
        maxConcurrency: number,
        ttlMs: number,
        nowMs: number = Date.now()
      ): Promise<{ ok: true; leaseId: string } | { ok: false }> {
        let alive = 0;
        for (const expireAt of leases.values()) if (expireAt > nowMs) alive += 1;
        if (alive >= maxConcurrency) return { ok: false };
        const leaseId = `lease-${leases.size + 1}`;
        leases.set(leaseId, nowMs + ttlMs);
        return { ok: true, leaseId };
      },
      async releaseInflightLease(
        _identityId: string,
        leaseId: string,
        nowMs: number = Date.now()
      ): Promise<boolean> {
        const expireAt = leases.get(leaseId);
        if (expireAt === undefined) {
          releases.push({ leaseId, released: false });
          return false;
        }
        leases.delete(leaseId);
        const released = expireAt > nowMs;
        releases.push({ leaseId, released });
        return released;
      },
      async renewInflightLease(
        _identityId: string,
        leaseId: string,
        ttlMs: number,
        nowMs: number = Date.now()
      ): Promise<{ renewed: true } | { renewed: false; reason: 'lost' }> {
        const expireAt = leases.get(leaseId);
        if (expireAt === undefined || expireAt <= nowMs) {
          return { renewed: false, reason: 'lost' as const };
        }
        leases.set(leaseId, nowMs + ttlMs);
        renewCalls.push(leaseId);
        return { renewed: true };
      },
      async getState(_identityId: string): Promise<IdentityStateEntry | null> {
        return null;
      },
      async compareAndSetState(_identityId: string, _expect: number, _next: IdentityStateEntry): Promise<boolean> {
        return true;
      },
      async getRate429(_identityId: string, nowMs: number): Promise<Rate429Snapshot> {
        return { count: 0, windowStartMs: nowMs, cooldownUntilMs: null };
      },
      async countInflight(_identityId: string, nowMs: number = Date.now()): Promise<number> {
        let count = 0;
        for (const expireAt of leases.values()) if (expireAt > nowMs) count += 1;
        return count;
      },
    },
  };
}

/** 假粘滞管理器：命中记录 touch 调用；值断言由 stub 内绑定对象完成。 */
function createStickyStub(options: { binding: StickyBinding | null; touchThrows?: boolean } = { binding: null }) {
  const calls: string[] = [];
  return {
    calls,
    sticky: {
      async resolveBinding(_key: SchedulingSessionKey): Promise<StickyBinding | null> {
        return options.binding;
      },
      async touch(_key: SchedulingSessionKey): Promise<void> {
        calls.push('touch');
        if (options.touchThrows) throw new Error('sticky renew failed');
      },
      async bind(
        _key: SchedulingSessionKey,
        identityId: string,
        upstreamSessionId: string | null
      ): Promise<StickyBinding> {
        calls.push('bind');
        return { identityId, upstreamSessionId, generation: 1, boundAtMs: Date.now() };
      },
      async clear(_key: SchedulingSessionKey): Promise<void> {
        calls.push('clear');
      },
    },
  };
}

/** sink 直通的成功 agent：onHeaders → write → end 后返回 completed 结果。 */
function sinkDrivenAgent(result: SeatDispatchResult, delayMs = 0): SeatAgentClient {
  return {
    async dispatch(req: SeatDispatchRequest): Promise<SeatDispatchResult> {
      if (delayMs > 0) await sleep(delayMs);
      req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
      req.sink?.write(new TextEncoder().encode('{"ok":true}'));
      req.sink?.end();
      return result;
    },
    async cancel(): Promise<void> {},
  };
}

interface HarnessOptions {
  stateSource: ReturnType<typeof createStateSource>;
  healthyPods: ReadonlySet<string> | null;
  leaseStore: ReturnType<typeof createLeaseStore>['store'];
  sticky: unknown;
  agent: SeatAgentClient;
  metrics: DispatchReliabilityMetrics;
  leaseTtlMs?: number;
  leaseRenewIntervalMs?: number;
  stickyRenewEnabled?: boolean;
}

function buildHarness(options: HarnessOptions): FastifyInstance {
  const app = buildApp();
  const selector = new CandidateSelector({
    identities: { list: async () => [identityRecord('agy-1')] } as never,
    store: options.stateSource as never,
    breakers: { isBreaked: async () => false },
    modelBlocks: { hasActiveBlock: async () => false },
    healthyPods: async () => options.healthyPods,
  });
  const dispatchService = new DispatchService({
    sticky: options.sticky as never,
    selector: selector as never,
    store: options.leaseStore as never,
    identities: { findById: async () => null } as never,
    events: { append: async () => undefined } as never,
    agent: options.agent,
    podId: 'pod-a',
    leaseTtlMs: options.leaseTtlMs ?? 500,
    leaseRenewIntervalMs: options.leaseRenewIntervalMs,
    stickyRenewEnabled: options.stickyRenewEnabled,
    metrics: options.metrics,
  } as never);
  registerInferenceRoutes(app, {
    admission: async (request) => {
      (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
    },
    dispatch: createChatCompletionsHandler({
      dispatch: dispatchService as never,
      roundTimeoutMs: 5_000,
    }),
  });
  return app;
}

const MESSAGES = [{ role: 'user', content: '你好' }];

describe('inject：rate_limited 冷却到期恢复（tasks.md 3.3）', () => {
  it('rate_limited 状态 + 已过期冷却截止 → HTTP 200 且选中该身份完成回合', async () => {
    const app = buildHarness({
      stateSource: createStateSource({
        state: stateEntry({ state: 'rate_limited' }),
        rate429: { count: 2, windowStartMs: T0, cooldownUntilMs: T0 - 1 },
      }),
      healthyPods: new Set(),
      leaseStore: createLeaseStore().store,
      sticky: createStickyStub().sticky,
      agent: sinkDrivenAgent({ ok: true, attemptRef: 'a1', upstreamSessionId: 's1' }),
      metrics: new DispatchReliabilityMetrics({ registry: new Registry() }),
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: MESSAGES },
    });

    expect(response.statusCode).toBe(200);
    expect(response.payload).toBe('{"ok":true}');
  });

  it('rate_limited 状态 + 无冷却字段 → 同样放行（状态位不单独锁死）', async () => {
    const app = buildHarness({
      stateSource: createStateSource({
        state: stateEntry({ state: 'rate_limited' }),
        rate429: { count: 0, windowStartMs: T0, cooldownUntilMs: null },
      }),
      healthyPods: new Set(),
      leaseStore: createLeaseStore().store,
      sticky: createStickyStub().sticky,
      agent: sinkDrivenAgent({ ok: true, attemptRef: 'a1', upstreamSessionId: null }),
      metrics: new DispatchReliabilityMetrics({ registry: new Registry() }),
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: MESSAGES },
    });

    expect(response.statusCode).toBe(200);
  });

  it('未来冷却截止 → 503 model_dispatch_unavailable 且带 Retry-After', async () => {
    const app = buildHarness({
      stateSource: createStateSource({
        state: stateEntry({ state: 'rate_limited' }),
        rate429: { count: 2, windowStartMs: T0, cooldownUntilMs: Date.now() + 60_000 },
      }),
      healthyPods: new Set(),
      leaseStore: createLeaseStore().store,
      sticky: createStickyStub().sticky,
      agent: sinkDrivenAgent({ ok: true, attemptRef: 'a1', upstreamSessionId: null }),
      metrics: new DispatchReliabilityMetrics({ registry: new Registry() }),
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: MESSAGES },
    });

    expect(response.statusCode).toBe(503);
    expect(JSON.parse(response.payload).error.code).toBe('model_dispatch_unavailable');
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(response.headers['retry-after'])).toBeLessThanOrEqual(60);
  });
});

describe('inject：长回合租约续期（tasks.md 6.4）', () => {
  it('同一 leaseId 多次 renew，回合 200 后 release 返回 true 且无残留心跳', async () => {
    const leaseStore = createLeaseStore();
    const app = buildHarness({
      stateSource: createStateSource(),
      healthyPods: new Set(),
      leaseStore: leaseStore.store,
      sticky: createStickyStub().sticky,
      agent: sinkDrivenAgent({ ok: true, attemptRef: 'a1', upstreamSessionId: 's1' }, 100),
      metrics: new DispatchReliabilityMetrics({ registry: new Registry() }),
      leaseTtlMs: 400,
      leaseRenewIntervalMs: 20,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: MESSAGES },
    });

    expect(response.statusCode).toBe(200);
    // 100ms 回合 / 20ms 间隔：观察到同一 leaseId 的多次续期。
    expect(leaseStore.renewCalls.length).toBeGreaterThanOrEqual(2);
    expect(new Set(leaseStore.renewCalls)).toEqual(new Set(['lease-1']));
    // 回合完成后租约释放：release 被调用且返回 true（释放了存活租约）。
    expect(leaseStore.releases).toEqual([{ leaseId: 'lease-1', released: true }]);
    expect(leaseStore.leases.size).toBe(0);
    // 无残留心跳：再等 3 个间隔无新增续期。
    const renewalsAtEnd = leaseStore.renewCalls.length;
    await sleep(60);
    expect(leaseStore.renewCalls.length).toBe(renewalsAtEnd);
  });
});

describe('inject：粘滞命中续期（tasks.md 7.2）', () => {
  it('命中绑定续期后回合 200，绑定身份与会话标识不变，无重绑定事件', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const binding: StickyBinding = {
      identityId: 'agy-1',
      upstreamSessionId: 'upstream-1',
      generation: 4,
      boundAtMs: T0,
    };
    const sticky = createStickyStub({ binding });
    const app = buildHarness({
      stateSource: createStateSource(),
      healthyPods: new Set(),
      leaseStore: createLeaseStore().store,
      sticky: sticky.sticky,
      agent: sinkDrivenAgent({ ok: true, attemptRef: 'a1', upstreamSessionId: 'upstream-1' }),
      metrics,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: MESSAGES },
    });

    expect(response.statusCode).toBe(200);
    expect(sticky.calls).toContain('touch');
    expect(sticky.calls).not.toContain('bind'); // 无 sticky_rebind 事件来源
    expect(await counterValue(registry, 'jupiter_sticky_renewals_total', { result: 'renewed' })).toBe(1);
  });

  it('Redis 抛错时回合仍正常返回 200 且 failed 计数 +1', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const sticky = createStickyStub({
      binding: { identityId: 'agy-1', upstreamSessionId: 'upstream-1', generation: 2, boundAtMs: T0 },
      touchThrows: true,
    });
    const app = buildHarness({
      stateSource: createStateSource(),
      healthyPods: new Set(),
      leaseStore: createLeaseStore().store,
      sticky: sticky.sticky,
      agent: sinkDrivenAgent({ ok: true, attemptRef: 'a1', upstreamSessionId: 'upstream-1' }),
      metrics,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: MESSAGES },
    });

    expect(response.statusCode).toBe(200);
    expect(await counterValue(registry, 'jupiter_sticky_renewals_total', { result: 'failed' })).toBe(1);
  });

  it('开关关闭时不触发任何 TTL 续期命令（旧行为）', async () => {
    const sticky = createStickyStub({
      binding: { identityId: 'agy-1', upstreamSessionId: 'upstream-1', generation: 2, boundAtMs: T0 },
    });
    const app = buildHarness({
      stateSource: createStateSource(),
      healthyPods: new Set(),
      leaseStore: createLeaseStore().store,
      sticky: sticky.sticky,
      agent: sinkDrivenAgent({ ok: true, attemptRef: 'a1', upstreamSessionId: 'upstream-1' }),
      metrics: new DispatchReliabilityMetrics({ registry: new Registry() }),
      stickyRenewEnabled: false,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: MESSAGES },
    });

    expect(response.statusCode).toBe(200);
    expect(sticky.calls).not.toContain('touch');
  });
});

async function counterValue(registry: Registry, name: string, labels: Record<string, string>): Promise<number> {
  const metric = registry.getSingleMetric(name);
  if (metric === undefined) return 0;
  const { values } = await metric.get();
  for (const value of values) {
    if (Object.entries(labels).every(([key, expected]) => value.labels?.[key] === expected)) {
      return value.value;
    }
  }
  return 0;
}
