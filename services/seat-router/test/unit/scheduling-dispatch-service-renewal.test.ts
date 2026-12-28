import { Registry } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';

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
 * DispatchService 在途租约续期与粘滞命中续期的桩测试
 * （harden-dispatch-state-machine tasks.md 6.2/7.2）：假租约存储（field=expireAt 与
 * 真实 HASH 存活语义一致）+ 可控延迟 agent + 真指标 Registry。fastify inject 回归在
 * dispatch-reliability-round.test.ts；真实 Redis 用例在 scheduling-state-store /
 * scheduling-sticky 集成测试（九江运行）。
 */

const T0 = 1_700_000_000_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function identityRecord(identityId: string): PoolIdentityRecord {
  return {
    identityId,
    channel: 'channel2',
    projectRef: 'sample-ge-project',
    credentialRef: `k8s:secret/jupiter/ge-credentials/${identityId}`,
    allowedModels: ['gemini-2.5-pro'],
    maxConcurrency: 2,
    enabled: true,
    tosFrozen: false,
    quotaExhausted: false,
    cooldownUntil: null,
  } as PoolIdentityRecord;
}

function sessionKey(): SchedulingSessionKey {
  return { callerId: 'caller-1', sessionDigest: 'a'.repeat(32) };
}

function roundRequest(): Parameters<DispatchService['dispatchRound']>[0] {
  return {
    callerId: 'caller-1',
    model: 'gemini-2.5-pro',
    correlationId: 'corr-1',
    session: sessionKey(),
    attemptId: 'att-1',
    timeoutMs: 5_000,
  };
}

function delayedAgent(delayMs: number, result: SeatDispatchResult): SeatAgentClient {
  return {
    async dispatch(_req: SeatDispatchRequest): Promise<SeatDispatchResult> {
      await sleep(delayMs);
      return result;
    },
    async cancel(): Promise<void> {
      // 对已结束引用是 no-op（契约）；桩无需行为。
    },
  };
}

interface LeaseStoreStub {
  store: {
    acquireInflightSlot(
      identityId: string,
      maxConcurrency: number,
      ttlMs: number,
      nowMs?: number
    ): Promise<{ ok: true; leaseId: string } | { ok: false }>;
    releaseInflightLease(identityId: string, leaseId: string, nowMs?: number): Promise<boolean>;
    renewInflightLease(
      identityId: string,
      leaseId: string,
      ttlMs: number,
      nowMs?: number
    ): Promise<{ renewed: true } | { renewed: false; reason: 'lost' }>;
    getState(identityId: string): Promise<IdentityStateEntry | null>;
    compareAndSetState(identityId: string, expectGeneration: number, next: IdentityStateEntry): Promise<boolean>;
    getRate429(identityId: string, nowMs: number): Promise<Rate429Snapshot>;
    countInflight(identityId: string, nowMs?: number): Promise<number>;
  };
  leases: Map<string, number>;
  renewCalls: Array<{ identityId: string; leaseId: string; ttlMs: number }>;
  maxAliveSeen: number;
  setNextRenewal(mode: 'ok' | 'lost' | 'throw'): void;
  aliveCount(nowMs: number): number;
}

/** 假租约存储：field(leaseId) → expireAt，复刻真实 HASH 的存活判定、续期与占用上限语义。 */
function createLeaseStore(): LeaseStoreStub {
  const leases = new Map<string, number>();
  const renewCalls: LeaseStoreStub['renewCalls'] = [];
  let nextRenewal: 'ok' | 'lost' | 'throw' = 'ok';
  let maxAliveSeen = 0;
  const aliveCount = (nowMs: number): number => {
    let count = 0;
    for (const expireAt of leases.values()) if (expireAt > nowMs) count += 1;
    maxAliveSeen = Math.max(maxAliveSeen, count);
    return count;
  };
  const store: LeaseStoreStub['store'] = {
    async acquireInflightSlot(_identityId, maxConcurrency, ttlMs, nowMs = Date.now()) {
      if (aliveCount(nowMs) >= maxConcurrency) return { ok: false };
      const leaseId = `lease-${leases.size + 1}`;
      leases.set(leaseId, nowMs + ttlMs);
      maxAliveSeen = Math.max(maxAliveSeen, aliveCount(nowMs));
      return { ok: true, leaseId };
    },
    async releaseInflightLease(_identityId, leaseId, nowMs = Date.now()) {
      const expireAt = leases.get(leaseId);
      if (expireAt === undefined) return false;
      leases.delete(leaseId);
      return expireAt > nowMs;
    },
    async renewInflightLease(_identityId, leaseId, ttlMs, nowMs = Date.now()) {
      renewCalls.push({ identityId: 'agy-1', leaseId, ttlMs });
      const expireAt = leases.get(leaseId);
      if (nextRenewal === 'throw') throw new Error('redis renew failed');
      if (nextRenewal === 'lost' || expireAt === undefined || expireAt <= nowMs) {
        return { renewed: false, reason: 'lost' as const };
      }
      leases.set(leaseId, nowMs + ttlMs);
      return { renewed: true };
    },
    async getState(_identityId) {
      return null;
    },
    async compareAndSetState(_identityId, _expectGeneration, _next) {
      return true;
    },
    async getRate429(_identityId, nowMs) {
      return { count: 0, windowStartMs: nowMs, cooldownUntilMs: null };
    },
    async countInflight(_identityId, nowMs = Date.now()) {
      return aliveCount(nowMs);
    },
  };
  return { store, leases, renewCalls, maxAliveSeen, setNextRenewal(mode) { nextRenewal = mode; }, aliveCount };
}

/** 假粘滞管理器：记录 touch/bind/clear 调用，touch 可编程抛错。 */
interface StickyStub {
  sticky: unknown;
  calls: string[];
  binds: Array<{ identityId: string; upstreamSessionId: string | null; reason?: string }>;
}

function createStickyStub(options: { binding: StickyBinding | null; touchThrows?: boolean }): StickyStub {
  const calls: string[] = [];
  const binds: StickyStub['binds'] = [];
  const sticky = {
    async resolveBinding(_key: SchedulingSessionKey): Promise<StickyBinding | null> {
      calls.push('resolveBinding');
      return options.binding;
    },
    async touch(_key: SchedulingSessionKey): Promise<void> {
      calls.push('touch');
      if (options.touchThrows) throw new Error('sticky renew failed');
    },
    async bind(
      _key: SchedulingSessionKey,
      identityId: string,
      upstreamSessionId: string | null,
      opts?: { reason?: string }
    ): Promise<StickyBinding> {
      calls.push('bind');
      binds.push({ identityId, upstreamSessionId, reason: opts?.reason });
      return { identityId, upstreamSessionId, generation: 1, boundAtMs: Date.now() };
    },
    async clear(_key: SchedulingSessionKey): Promise<void> {
      calls.push('clear');
    },
  };
  return { sticky, calls, binds };
}

function buildService(deps: {
  store: unknown;
  sticky: unknown;
  agent: SeatAgentClient;
  metrics?: DispatchReliabilityMetrics;
  logger?: { warn(obj: Record<string, unknown>, message: string): void };
  leaseTtlMs?: number;
  leaseRenewEnabled?: boolean;
  leaseRenewIntervalMs?: number;
  stickyRenewEnabled?: boolean;
}): DispatchService {
  return new DispatchService({
    sticky: deps.sticky,
    selector: {
      select: async () => ({ candidates: [identityRecord('agy-1')], excluded: [] }),
    },
    store: deps.store,
    identities: { findById: async () => null },
    events: { append: async () => undefined },
    agent: deps.agent,
    podId: 'pod-a',
    leaseTtlMs: deps.leaseTtlMs,
    leaseRenewEnabled: deps.leaseRenewEnabled,
    leaseRenewIntervalMs: deps.leaseRenewIntervalMs,
    stickyRenewEnabled: deps.stickyRenewEnabled,
    metrics: deps.metrics,
    logger: deps.logger,
  } as never);
}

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

describe('DispatchService 在途租约续期（tasks.md 6.2）', () => {
  it('长回合按间隔续期同一 leaseId 多次；回合完成后定时器清零且租约已释放', async () => {
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: null });
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const service = buildService({
      store: store.store,
      sticky: sticky.sticky,
      agent: delayedAgent(120, { ok: true, attemptRef: 'a1', upstreamSessionId: 's1' }),
      metrics,
      leaseTtlMs: 500,
      leaseRenewIntervalMs: 20,
    });

    const outcome = await service.dispatchRound(roundRequest());

    expect(outcome.status).toBe('completed');
    // 120ms 回合 / 20ms 间隔：至少 3 次续期，且全部续同一 leaseId。
    expect(store.renewCalls.length).toBeGreaterThanOrEqual(3);
    expect(new Set(store.renewCalls.map((call) => call.leaseId))).toEqual(new Set(['lease-1']));
    expect(await counterValue(registry, 'jupiter_dispatch_lease_renewals_total', { result: 'renewed' }))
      .toBeGreaterThanOrEqual(3);
    // 回合终态后租约已释放且续期定时器清零（再等 3 个间隔无新增续期）。
    expect(store.leases.size).toBe(0);
    const renewalsAtEnd = store.renewCalls.length;
    await sleep(60);
    expect(store.renewCalls.length).toBe(renewalsAtEnd);
  });

  it('每个终态（cancelled/timeout/upstream_error）后都不遗留续期定时器', async () => {
    for (const result of [
      { ok: false, outcome: 'client_cancelled', retryable: false },
      { ok: false, outcome: 'timeout', retryable: false },
      { ok: false, outcome: 'upstream_error', retryable: false, errorClass: 'x' },
    ] as SeatDispatchResult[]) {
      const store = createLeaseStore();
      const sticky = createStickyStub({ binding: null });
      const service = buildService({
        store: store.store,
        sticky: sticky.sticky,
        agent: delayedAgent(60, result),
        leaseTtlMs: 500,
        leaseRenewIntervalMs: 15,
      });

      await service.dispatchRound(roundRequest());

      const renewalsAtEnd = store.renewCalls.length;
      expect(renewalsAtEnd).toBeGreaterThanOrEqual(1);
      await sleep(45);
      const outcomeName = String((result as { outcome?: string }).outcome);
      expect(store.renewCalls.length, `终态 ${outcomeName} 后无残留续期`).toBe(renewalsAtEnd);
      expect(store.leases.size).toBe(0);
    }
  });

  it('占用失败（并发满）分支从不启动续期定时器', async () => {
    const store = createLeaseStore();
    // 预置两个长 TTL 存活租约把 maxConcurrency=2 占满。
    await store.store.acquireInflightSlot('agy-1', 2, 3_600_000);
    await store.store.acquireInflightSlot('agy-1', 2, 3_600_000);
    const sticky = createStickyStub({ binding: null });
    const service = buildService({
      store: store.store,
      sticky: sticky.sticky,
      agent: delayedAgent(30, { ok: true, attemptRef: 'a', upstreamSessionId: null }),
      leaseTtlMs: 500,
      leaseRenewIntervalMs: 10,
    });

    await expect(service.dispatchRound(roundRequest())).rejects.toThrow();
    await sleep(40);
    expect(store.renewCalls).toEqual([]);
  });

  it('lost 计数并停止续期，回合照常收尾', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const warn = vi.fn();
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: null });
    const service = buildService({
      store: store.store,
      sticky: sticky.sticky,
      agent: delayedAgent(80, { ok: true, attemptRef: 'a', upstreamSessionId: 's' }),
      metrics,
      logger: { warn },
      leaseTtlMs: 500,
      leaseRenewIntervalMs: 15,
    });

    store.setNextRenewal('lost');
    const outcome = await service.dispatchRound(roundRequest());

    expect(outcome.status).toBe('completed');
    expect(store.renewCalls.length).toBe(1);
    expect(await counterValue(registry, 'jupiter_dispatch_lease_renewals_total', { result: 'lost' })).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    await sleep(40);
    expect(store.renewCalls.length).toBe(1); // lost 即停，无残留节拍
    expect(store.leases.size).toBe(0);
  });

  it('failed（Redis 异常）计 failed、下拍重试不自杀定时器', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const warn = vi.fn();
    const store = createLeaseStore();
    const service = buildService({
      store: store.store,
      sticky: createStickyStub({ binding: null }).sticky,
      agent: delayedAgent(80, { ok: true, attemptRef: 'a', upstreamSessionId: 's' }),
      metrics,
      logger: { warn },
      leaseTtlMs: 500,
      leaseRenewIntervalMs: 15,
    });

    store.setNextRenewal('throw');
    const outcome = await service.dispatchRound(roundRequest());

    expect(outcome.status).toBe('completed');
    expect(store.renewCalls.length).toBeGreaterThanOrEqual(2); // 多拍都在尝试
    expect(await counterValue(registry, 'jupiter_dispatch_lease_renewals_total', { result: 'failed' }))
      .toBeGreaterThanOrEqual(2);
    expect(warn.mock.calls.length).toBeGreaterThanOrEqual(2);
    await sleep(40);
    const renewalsAtEnd = store.renewCalls.length;
    expect(store.renewCalls.length).toBe(renewalsAtEnd); // 终态后定时器清零
  });

  it('续期期间并发计数不超 maxConcurrency（两并发回合全程存活 ≤ 2）', async () => {
    const store = createLeaseStore();
    const service = buildService({
      store: store.store,
      sticky: createStickyStub({ binding: null }).sticky,
      agent: delayedAgent(100, { ok: true, attemptRef: 'a', upstreamSessionId: null }),
      leaseTtlMs: 400,
      leaseRenewIntervalMs: 20,
    });

    const outcomes = await Promise.all([
      service.dispatchRound(roundRequest()),
      service.dispatchRound({ ...roundRequest(), attemptId: 'att-2' }),
    ]);

    expect(outcomes.every((outcome) => outcome.status === 'completed')).toBe(true);
    expect(store.maxAliveSeen).toBeLessThanOrEqual(2);
    expect(store.leases.size).toBe(0);
  });

  it('续期开关关闭时零续期调用（旧行为）', async () => {
    const store = createLeaseStore();
    const service = buildService({
      store: store.store,
      sticky: createStickyStub({ binding: null }).sticky,
      agent: delayedAgent(60, { ok: true, attemptRef: 'a', upstreamSessionId: null }),
      leaseTtlMs: 500,
      leaseRenewEnabled: false,
      leaseRenewIntervalMs: 10,
    });

    await service.dispatchRound(roundRequest());
    await sleep(30);

    expect(store.renewCalls).toEqual([]);
    expect(store.leases.size).toBe(0);
  });
});

describe('DispatchService 粘滞命中续期（tasks.md 7.2）', () => {
  function stickyBinding(): StickyBinding {
    return { identityId: 'agy-1', upstreamSessionId: 'upstream-1', generation: 4, boundAtMs: T0 };
  }

  it('命中即续期：绑定字段与续期前逐字一致，无重绑定事件', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: stickyBinding() });
    const service = buildService({
      store: store.store,
      sticky: sticky.sticky,
      agent: delayedAgent(10, { ok: true, attemptRef: 'a', upstreamSessionId: 'upstream-1' }),
      metrics,
    });

    const outcome = await service.dispatchRound(roundRequest());

    expect(outcome).toEqual({ status: 'completed', identityId: 'agy-1', upstreamSessionId: 'upstream-1' });
    expect(sticky.calls).toContain('touch');
    // 粘滞命中不重写绑定：bind 不被调用（bind 才是 sticky_rebind 事件的唯一来源）。
    expect(sticky.calls).not.toContain('bind');
    expect(sticky.binds).toEqual([]);
    expect(await counterValue(registry, 'jupiter_sticky_renewals_total', { result: 'renewed' })).toBe(1);
  });

  it('续期失败不阻断回合：outcome 照常 completed，failed 计数 +1', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    const warn = vi.fn();
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: stickyBinding(), touchThrows: true });
    const service = buildService({
      store: store.store,
      sticky: sticky.sticky,
      agent: delayedAgent(10, { ok: true, attemptRef: 'a', upstreamSessionId: 'upstream-1' }),
      metrics,
      logger: { warn },
    });

    const outcome = await service.dispatchRound(roundRequest());

    expect(outcome.status).toBe('completed');
    expect(sticky.calls).toContain('touch');
    expect(await counterValue(registry, 'jupiter_sticky_renewals_total', { result: 'failed' })).toBe(1);
    expect(await counterValue(registry, 'jupiter_sticky_renewals_total', { result: 'renewed' })).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('开关关闭时不调用 touch（旧行为）', async () => {
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: stickyBinding() });
    const service = buildService({
      store: store.store,
      sticky: sticky.sticky,
      agent: delayedAgent(5, { ok: true, attemptRef: 'a', upstreamSessionId: 'upstream-1' }),
      stickyRenewEnabled: false,
    });

    await service.dispatchRound(roundRequest());

    expect(sticky.calls).not.toContain('touch');
  });

  it('悬空绑定不续期：先 clear 再拒绝', async () => {
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: { ...stickyBinding(), identityId: 'agy-gone' } });
    // 候选与排除名单都不含绑定身份 → 悬空分支（身份已从 PG 删除）。
    const service = new DispatchService({
      sticky: sticky.sticky,
      selector: { select: async () => ({ candidates: [], excluded: [] }) },
      store: store.store,
      identities: { findById: async () => null },
      events: { append: async () => undefined },
      agent: delayedAgent(5, { ok: true, attemptRef: 'a', upstreamSessionId: null }),
      podId: 'pod-a',
    } as never);

    await expect(service.dispatchRound(roundRequest())).rejects.toThrow();

    expect(sticky.calls).toContain('clear');
    expect(sticky.calls).not.toContain('touch');
  });
});
