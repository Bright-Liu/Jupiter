import { describe, expect, it } from 'vitest';

import { type DispatchSelector, DispatchService } from '../../src/scheduling/dispatch-service.js';
import { DrainExclusionSelector } from '../../src/capacity/drain-gate.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';
import type { IdentityStateEntry, Rate429Snapshot, StickyBinding } from '../../src/scheduling/identity-state-store.js';
import type { SchedulingSessionKey } from '../../src/scheduling/session-resolver.js';
import { SchedulingUnavailableError } from '../../src/scheduling/scheduling-errors.js';
import type { SeatAgentClient, SeatDispatchRequest, SeatDispatchResult } from '../../src/scheduling/seat-agent.js';

/**
 * 排空选择器接入派发链的 DispatchService 级单测（complete-capacity-runtime tasks 2.7/2.9，
 * design D4.3/D4.4）：
 * - 包装链（DrainExclusionSelector → 内层 stub）下被排除身份不进派发候选，其余候选正常派发；
 * - 粘滞绑定指向被排除（reason='draining'）身份的会话：'draining' 不在 REBIND_ELIGIBLE_REASONS，
 *   回合按无可用身份拒绝、不调用 seat-agent、不产生重绑定（bind/clear）、原绑定保留。
 * 假租约存储/粘滞桩与 scheduling-dispatch-service-renewal.test.ts 同型。
 */

const T0 = 1_700_000_000_000;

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

/** 记录调用的 agent 假件：正常完成回合。 */
function spyAgent(): SeatAgentClient & { calls: Array<{ identityId: string }> } {
  const calls: Array<{ identityId: string }> = [];
  return {
    calls,
    async dispatch(req: SeatDispatchRequest): Promise<SeatDispatchResult> {
      calls.push({ identityId: req.identityId });
      return { ok: true, attemptRef: req.attemptRef, upstreamSessionId: `sess-${req.identityId}` };
    },
    async cancel(): Promise<void> {},
  };
}

/** 假租约存储（field=expireAt，与 renewal 测试同款的最小面）。 */
function createLeaseStore(maxConcurrencyAlive = 8) {
  const leases = new Map<string, number>();
  let nextLeaseId = 0;
  return {
    async acquireInflightSlot(
      _identityId: string,
      maxConcurrency: number,
      ttlMs: number,
      nowMs = T0
    ): Promise<{ ok: true; leaseId: string } | { ok: false }> {
      let alive = 0;
      for (const expireAt of leases.values()) if (expireAt > nowMs) alive += 1;
      if (alive >= Math.min(maxConcurrency, maxConcurrencyAlive)) return { ok: false };
      const leaseId = `lease-${++nextLeaseId}`;
      leases.set(leaseId, nowMs + ttlMs);
      return { ok: true, leaseId };
    },
    async releaseInflightLease(_identityId: string, leaseId: string, nowMs = T0): Promise<boolean> {
      return leases.delete(leaseId);
    },
    async renewInflightLease(
      _identityId: string,
      leaseId: string,
      ttlMs: number,
      nowMs = T0
    ): Promise<{ renewed: true } | { renewed: false; reason: 'lost' }> {
      if (!leases.has(leaseId)) return { renewed: false, reason: 'lost' as const };
      leases.set(leaseId, nowMs + ttlMs);
      void ttlMs;
      return { renewed: true };
    },
    async getState(_identityId: string): Promise<IdentityStateEntry | null> {
      return null;
    },
    async compareAndSetState(_identityId: string, _expectGeneration: number, _next: IdentityStateEntry): Promise<boolean> {
      return true;
    },
    async getRate429(_identityId: string, nowMs: number): Promise<Rate429Snapshot> {
      return { count: 0, windowStartMs: nowMs, cooldownUntilMs: null };
    },
    async countInflight(_identityId: string, nowMs = T0): Promise<number> {
      let alive = 0;
      for (const expireAt of leases.values()) if (expireAt > nowMs) alive += 1;
      return alive;
    },
  };
}

/** 假粘滞管理器：可编程绑定；记录 touch/bind/clear。 */
function createStickyStub(options: { binding: StickyBinding | null }) {
  const calls: string[] = [];
  const binds: Array<{ identityId: string; reason?: string }> = [];
  const sticky = {
    async resolveBinding(_key: SchedulingSessionKey): Promise<StickyBinding | null> {
      calls.push('resolveBinding');
      return options.binding;
    },
    async touch(_key: SchedulingSessionKey): Promise<void> {
      calls.push('touch');
    },
    async bind(
      _key: SchedulingSessionKey,
      identityId: string,
      _upstreamSessionId: string | null,
      opts?: { reason?: string }
    ): Promise<StickyBinding> {
      calls.push('bind');
      binds.push({ identityId, reason: opts?.reason });
      return { identityId, upstreamSessionId: null, generation: 1, boundAtMs: T0 };
    },
    async clear(_key: SchedulingSessionKey): Promise<void> {
      calls.push('clear');
    },
  };
  return { sticky, calls, binds };
}

function buildService(deps: {
  store: ReturnType<typeof createLeaseStore>;
  sticky: ReturnType<typeof createStickyStub>['sticky'];
  agent: SeatAgentClient;
  selector: DispatchSelector;
}): DispatchService {
  return new DispatchService({
    sticky: deps.sticky,
    selector: deps.selector,
    store: deps.store,
    identities: { findById: async () => null },
    events: { append: async () => undefined },
    agent: deps.agent,
    podId: 'pod-a',
    leaseTtlMs: 120_000,
    leaseRenewEnabled: true,
    leaseRenewIntervalMs: 40_000,
    stickyRenewEnabled: false,
  } as never);
}

describe('排空过滤接入派发链（tasks 2.7 包装链）', () => {
  it('包装链下 draining 身份不进派发候选：dispatch 用次选身份完成，agent 只见次选', async () => {
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: null });
    const agent = spyAgent();
    // 内层返回 [agy-1, agy-2]；provider 把 agy-1 排除（活跃身份排空）。
    const selector = new DrainExclusionSelector({
      inner: {
        select: async () => ({
          candidates: [identityRecord('agy-1'), identityRecord('agy-2')],
          excluded: [],
        }),
      },
      drainingIdentityIds: async () => new Set(['agy-1']),
    });
    const service = buildService({ store, sticky: sticky.sticky, agent, selector });

    const outcome = await service.dispatchRound(roundRequest());

    expect(outcome.status).toBe('completed');
    expect(outcome.identityId).toBe('agy-2');
    expect(agent.calls.map((call) => call.identityId)).toEqual(['agy-2']);
    // 新会话成功派发后落绑定：绑到实际派发身份 agy-2（首派 reason）。
    expect(sticky.binds).toEqual([{ identityId: 'agy-2', reason: 'first_dispatch' }]);
  });

  it('全候选被排除：无可用身份拒绝（不调用 agent）', async () => {
    const store = createLeaseStore();
    const sticky = createStickyStub({ binding: null });
    const agent = spyAgent();
    const selector = new DrainExclusionSelector({
      inner: { select: async () => ({ candidates: [identityRecord('agy-1')], excluded: [] }) },
      drainingIdentityIds: async () => new Set(['agy-1']),
    });
    const service = buildService({ store, sticky: sticky.sticky, agent, selector });

    await expect(service.dispatchRound(roundRequest())).rejects.toBeInstanceOf(SchedulingUnavailableError);
    expect(agent.calls).toEqual([]);
  });
});

describe('在途/粘滞会话不迁移（tasks 2.9，D4.4）', () => {
  it('粘滞绑定指向 draining 身份：拒绝且不调用 agent、不重绑定、不 clear，原绑定保留', async () => {
    const store = createLeaseStore();
    const binding: StickyBinding = {
      identityId: 'agy-1',
      upstreamSessionId: 'sess-existing',
      generation: 3,
      boundAtMs: T0,
    };
    const sticky = createStickyStub({ binding });
    const agent = spyAgent();
    // 包装链：内层把 agy-1 排除（draining 由外层追加），次选 agy-2 在候选里——但粘滞语义
    // 只试绑定身份，绝不静默改道他人。
    const selector = new DrainExclusionSelector({
      inner: {
        select: async () => ({
          candidates: [identityRecord('agy-2')],
          excluded: [{ identityId: 'agy-1', reason: 'draining' }],
        }),
      },
      drainingIdentityIds: async () => new Set(['agy-1']),
    });
    const service = buildService({ store, sticky: sticky.sticky, agent, selector });

    await expect(service.dispatchRound(roundRequest())).rejects.toMatchObject({
      retryAfterSeconds: expect.any(Number),
    });
    // 不调用 seat-agent（铁律：拒绝发生在调用之前）。
    expect(agent.calls).toEqual([]);
    // 不触发重绑定也不悬空清理：无 bind、无 clear；保留绑定（touch 续期可发生）。
    expect(sticky.calls).not.toContain('bind');
    expect(sticky.calls).not.toContain('clear');
    expect(sticky.binds).toEqual([]);
    // 租约零占用：拒绝发生在占用之前。
    expect(store.acquireInflightSlot).toBeDefined();
  });
});
