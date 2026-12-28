import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import { buildApp, registerInferenceRoutes } from '../../src/app.js';
import { createChatCompletionsHandler } from '../../src/routes/chat-dispatch.js';
import { CandidateSelector } from '../../src/scheduling/candidate-selector.js';
import { DispatchService } from '../../src/scheduling/dispatch-service.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';
import type { IdentityStateEntry, Rate429Snapshot, StickyBinding } from '../../src/scheduling/identity-state-store.js';
import type {
  SeatAgentClient,
  SeatDispatchRequest,
  SeatDispatchResult,
} from '../../src/scheduling/seat-agent.js';
import type { SchedulingSessionKey } from '../../src/scheduling/session-resolver.js';

/**
 * add-pool-multinode tasks 2.3/2.4：定向派发的 buildApp+inject 回归。
 * 真实 DispatchService 驱动完整处理链（stub 存储与 agent），断言四件事：
 * 属主基址定向（dispatch 与 cancel 同目标）、busy/warm_idle 状态条目写执行属主 Pod 名、
 * 两态回退（owner_map_unconfigured_fallback / owner_map_missing_entry_fail_closed）、
 * 属主不可达不改派与粘滞绑定 drain 期间保留。真实 Redis/两 Pod 集成归 4.2/4.3 真机。
 */

const T0 = 1_700_000_000_000;
const MODEL = 'ge-streamassist';
const MESSAGES = [{ role: 'user', content: '你好' }];
const OWNER = {
  podName: 'seat-agent-0',
  baseUrl: 'http://seat-agent-0.seat-agent-headless.jupiter.svc.cluster.local:8790',
} as const;

function identityRecord(identityId: string): PoolIdentityRecord {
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
  } as PoolIdentityRecord;
}

/** 租约 + CAS 捕获存储桩：记录每笔 compareAndSetState 条目（断言 busy/warm_idle 的 pod 值）。 */
function createLeaseStore() {
  const leases = new Map<string, number>();
  const casLog: IdentityStateEntry[] = [];
  let lastEntry: IdentityStateEntry | null = null;
  const rate429 = (nowMs: number): Rate429Snapshot => ({ count: 0, windowStartMs: nowMs, cooldownUntilMs: null });
  return {
    casLog,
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
      async releaseInflightLease(_identityId: string, leaseId: string): Promise<boolean> {
        return leases.delete(leaseId);
      },
      async renewInflightLease(_identityId: string, leaseId: string, ttlMs: number): Promise<{ renewed: true }> {
        leases.set(leaseId, Date.now() + ttlMs);
        return { renewed: true as const };
      },
      async getState(): Promise<IdentityStateEntry | null> {
        return lastEntry;
      },
      async compareAndSetState(_identityId: string, _expect: number, next: IdentityStateEntry): Promise<boolean> {
        casLog.push(next);
        lastEntry = next;
        return true;
      },
      async getRate429(_identityId: string, nowMs: number): Promise<Rate429Snapshot> {
        return rate429(nowMs);
      },
      async countInflight(_identityId: string, nowMs: number = Date.now()): Promise<number> {
        let count = 0;
        for (const expireAt of leases.values()) if (expireAt > nowMs) count += 1;
        return count;
      },
    },
  };
}

/** 捕获型 agent 桩：记录 dispatch 请求与 cancel 实参；成功结果驱动 sink 回程。 */
function createAgent(behavior: (req: SeatDispatchRequest) => SeatDispatchResult | Promise<SeatDispatchResult>) {
  const dispatchCalls: SeatDispatchRequest[] = [];
  const cancelCalls: Array<{ attemptRef: string; targetBaseUrl?: string }> = [];
  const agent: SeatAgentClient = {
    async dispatch(req: SeatDispatchRequest): Promise<SeatDispatchResult> {
      dispatchCalls.push(req);
      const result = await behavior(req);
      if (result.ok) {
        req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
        req.sink?.write(new TextEncoder().encode('{"ok":true}'));
        req.sink?.end();
      }
      return result;
    },
    async cancel(attemptRef: string, targetBaseUrl?: string): Promise<void> {
      cancelCalls.push({ attemptRef, targetBaseUrl });
    },
  };
  return { agent, dispatchCalls, cancelCalls };
}

/** 假粘滞管理器：可选预置绑定，记录 touch/bind/clear 调用。 */
function createStickyStub(options: { binding?: StickyBinding } = {}) {
  const calls: string[] = [];
  return {
    calls,
    sticky: {
      async resolveBinding(_key: SchedulingSessionKey): Promise<StickyBinding | null> {
        return options.binding ?? null;
      },
      async touch(): Promise<void> {
        calls.push('touch');
      },
      async bind(
        _key: SchedulingSessionKey,
        identityId: string,
        upstreamSessionId: string | null
      ): Promise<StickyBinding> {
        calls.push('bind');
        return { identityId, upstreamSessionId, generation: 1, boundAtMs: Date.now() };
      },
      async clear(): Promise<void> {
        calls.push('clear');
      },
    },
  };
}

function buildHarness(options: {
  leaseStore: ReturnType<typeof createLeaseStore>['store'];
  sticky: unknown;
  agent: SeatAgentClient;
  /** 未传 = map 整体未配置（单节点回退路径）；返回 null = 缺条目 fail closed。 */
  resolveOwner?: (identityId: string) => { podName: string; baseUrl: string } | null;
}): FastifyInstance {
  const app = buildApp();
  const selector = new CandidateSelector({
    identities: { list: async () => [identityRecord('agy-1')] } as never,
    store: {
      async getState(): Promise<IdentityStateEntry | null> {
        return null;
      },
      async countInflight(): Promise<number> {
        return 0;
      },
      async getRate429(_identityId: string, nowMs: number): Promise<Rate429Snapshot> {
        return { count: 0, windowStartMs: nowMs, cooldownUntilMs: null };
      },
    } as never,
    breakers: { isBreaked: async () => false },
    modelBlocks: { hasActiveBlock: async () => false },
    healthyPods: async () => new Set<string>(),
  });
  const dispatchService = new DispatchService({
    sticky: options.sticky as never,
    selector: selector as never,
    store: options.leaseStore as never,
    identities: { findById: async () => null } as never,
    events: { append: async () => undefined } as never,
    agent: options.agent,
    podId: 'router-pod-a',
    leaseTtlMs: 5_000,
    leaseRenewEnabled: false,
    stickyRenewEnabled: false,
    ...(options.resolveOwner !== undefined ? { resolveOwner: options.resolveOwner } : {}),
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

function injectRound(app: FastifyInstance) {
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { model: MODEL, messages: MESSAGES },
  });
}

describe('定向派发与属主两态（tasks 2.3/2.4）', () => {
  it('owner_map_unconfigured_fallback：map 整体未配置且副本数为 1 → 回退单一基址与 router podId 旧语义', async () => {
    const lease = createLeaseStore();
    const { agent, dispatchCalls } = createAgent(() => ({ ok: true, attemptRef: 'a1', upstreamSessionId: 's1' }));
    const app = buildHarness({ leaseStore: lease.store, sticky: createStickyStub().sticky, agent });

    const response = await injectRound(app);

    expect(response.statusCode).toBe(200);
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0].targetBaseUrl).toBeUndefined();
    const busy = lease.casLog.find((entry) => entry.state === 'busy');
    expect(busy?.pod).toBe('router-pod-a');
  });

  it('owner_map_missing_entry_fail_closed：map 已配置但身份缺条目 → 503 + Retry-After 且不发起 agent 调用', async () => {
    const lease = createLeaseStore();
    const { agent, dispatchCalls } = createAgent(() => {
      throw new Error('agent must not be called on fail-closed');
    });
    const app = buildHarness({
      leaseStore: lease.store,
      sticky: createStickyStub().sticky,
      agent,
      resolveOwner: () => null,
    });

    const response = await injectRound(app);

    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('30');
    expect(JSON.parse(response.payload).error.code).toBe('model_dispatch_unavailable');
    expect(dispatchCalls).toHaveLength(0);
    expect(lease.casLog).toHaveLength(0);
  });

  it('定向派发：身份回合只请求属主基址，busy 与 warm_idle 状态条目写属主 Pod 名', async () => {
    const lease = createLeaseStore();
    const { agent, dispatchCalls, cancelCalls } = createAgent(() => ({
      ok: true,
      attemptRef: 'a1',
      upstreamSessionId: 's1',
    }));
    const app = buildHarness({
      leaseStore: lease.store,
      sticky: createStickyStub().sticky,
      agent,
      resolveOwner: () => OWNER,
    });

    const response = await injectRound(app);

    expect(response.statusCode).toBe(200);
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0].targetBaseUrl).toBe(OWNER.baseUrl);
    const busy = lease.casLog.find((entry) => entry.state === 'busy');
    expect(busy?.pod).toBe(OWNER.podName);
    const warmIdle = lease.casLog.find((entry) => entry.state === 'warm_idle');
    expect(warmIdle?.pod).toBe(OWNER.podName);
    expect(cancelCalls).toHaveLength(0);
  });

  it('cancel 同目标：属主回合超时收尾时 cancel 命中同一属主基址', async () => {
    const lease = createLeaseStore();
    const { agent, dispatchCalls, cancelCalls } = createAgent(() => ({
      ok: false,
      outcome: 'timeout',
      retryable: true,
    }));
    const app = buildHarness({
      leaseStore: lease.store,
      sticky: createStickyStub().sticky,
      agent,
      resolveOwner: () => OWNER,
    });

    const response = await injectRound(app);

    expect(response.statusCode).toBe(504);
    expect(JSON.parse(response.payload).error.code).toBe('model_dispatch_timeout');
    expect(dispatchCalls).toHaveLength(1);
    expect(cancelCalls).toHaveLength(1);
    expect(cancelCalls[0]).toEqual({
      attemptRef: dispatchCalls[0].attemptId,
      targetBaseUrl: OWNER.baseUrl,
    });
  });

  it('属主不可达：可重试 upstream_error 且不向其他 Pod 改派', async () => {
    const lease = createLeaseStore();
    const { agent, dispatchCalls, cancelCalls } = createAgent(() => ({
      ok: false,
      outcome: 'upstream_error',
      errorClass: 'connect_econnrefused',
      retryable: true,
    }));
    const app = buildHarness({
      leaseStore: lease.store,
      sticky: createStickyStub().sticky,
      agent,
      resolveOwner: () => OWNER,
    });

    const response = await injectRound(app);

    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.payload).error.code).toBe('model_dispatch_upstream_error');
    expect(dispatchCalls).toHaveLength(1);
    expect(cancelCalls).toHaveLength(0);
  });

  it('同一身份并发回合（租约上限内）全部定向同一属主', async () => {
    const lease = createLeaseStore();
    const { agent, dispatchCalls } = createAgent(() => ({ ok: true, attemptRef: 'a1', upstreamSessionId: 's1' }));
    const app = buildHarness({
      leaseStore: lease.store,
      sticky: createStickyStub().sticky,
      agent,
      resolveOwner: () => OWNER,
    });

    const [first, second] = await Promise.all([injectRound(app), injectRound(app)]);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(dispatchCalls).toHaveLength(2);
    expect(dispatchCalls.map((req) => req.targetBaseUrl)).toEqual([OWNER.baseUrl, OWNER.baseUrl]);
    for (const entry of lease.casLog) {
      expect(entry.pod).toBe(OWNER.podName);
    }
  });

  it('粘滞绑定在属主 drain 期间保留不迁移：命中回合仍定向属主且绑定不被清除', async () => {
    const lease = createLeaseStore();
    const { agent, dispatchCalls } = createAgent(() => ({ ok: true, attemptRef: 'a1', upstreamSessionId: 's1' }));
    const sticky = createStickyStub({
      binding: { identityId: 'agy-1', upstreamSessionId: 's0', generation: 1, boundAtMs: T0 },
    });
    const app = buildHarness({ leaseStore: lease.store, sticky: sticky.sticky, agent, resolveOwner: () => OWNER });

    const response = await injectRound(app);

    expect(response.statusCode).toBe(200);
    expect(dispatchCalls).toHaveLength(1);
    expect(dispatchCalls[0].targetBaseUrl).toBe(OWNER.baseUrl);
    expect(sticky.calls).not.toContain('clear');
    expect(sticky.calls).not.toContain('bind');
  });
});
