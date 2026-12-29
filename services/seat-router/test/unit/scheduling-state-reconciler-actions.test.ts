import { describe, expect, it, vi } from 'vitest';

import { StateReconciler } from '../../src/scheduling/state-reconciler.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';
import type { IdentityStateEntry, Rate429Snapshot } from '../../src/scheduling/identity-state-store.js';
import type { IdentityState } from '@jupiter/contracts';

/**
 * StateReconciler 死节点重置与 rate_limited 迁回的 store 桩单测
 * （harden-dispatch-state-machine tasks.md 3.2/5.1）。
 * 真实 Redis/PG 用例在 test/integration/scheduling-reconciler.test.ts（九江运行）。
 */

const T0 = 1_700_000_000_000;

function identityRecord(identityId: string, overrides: Partial<PoolIdentityRecord> = {}): PoolIdentityRecord {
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
    ...overrides,
  } as PoolIdentityRecord;
}

/** 内存态身份状态存储桩：记录状态写入历史与 inflight/rate429 快照，供分支断言。 */
function createStoreStub(options: {
  states: Record<string, IdentityStateEntry>;
  inflightCounts?: Record<string, number>;
  rate429?: Record<string, Rate429Snapshot>;
}) {
  const states = new Map(Object.entries(options.states));
  const writes: Array<{ identityId: string; entry: IdentityStateEntry }> = [];
  const inflightReads: string[] = [];
  return {
    writes,
    states,
    store: {
      async getState(identityId: string): Promise<IdentityStateEntry | null> {
        return states.get(identityId) ?? null;
      },
      async setState(identityId: string, entry: IdentityStateEntry): Promise<void> {
        states.set(identityId, entry);
        writes.push({ identityId, entry });
      },
      async compareAndSetState(
        identityId: string,
        expectGeneration: number,
        next: IdentityStateEntry
      ): Promise<boolean> {
        const current = states.get(identityId);
        if ((current?.generation ?? 0) !== expectGeneration) return false;
        states.set(identityId, next);
        writes.push({ identityId, entry: next });
        return true;
      },
      async countInflight(identityId: string, _nowMs: number): Promise<number> {
        inflightReads.push(identityId);
        return options.inflightCounts?.[identityId] ?? 0;
      },
      async getRate429(identityId: string, _nowMs: number): Promise<Rate429Snapshot> {
        return options.rate429?.[identityId] ?? { count: 0, windowStartMs: T0, cooldownUntilMs: null };
      },
    },
  };
}

function buildReconciler(
  storeStub: ReturnType<typeof createStoreStub>['store'],
  options: {
    records?: PoolIdentityRecord[];
    metrics?: { incReconcileAction: (action: string) => void };
    cooldownMetrics?: { incIdentityCooldown: (identityId: string, direction: string) => void };
  } = {}
): StateReconciler {
  return new StateReconciler({
    identities: { list: async () => options.records ?? [identityRecord('agy-1')] } as never,
    policy: { get: async () => ({ policyData: {} }) } as never,
    store: storeStub as never,
    redis: {
      scan: async (): Promise<[string, string[]]> => ['0', []],
      del: async () => 0,
    } as never,
    metrics: options.metrics as never,
    cooldownMetrics: options.cooldownMetrics as never,
  });
}

describe('StateReconciler 死节点归属重置（tasks.md 5.1）', () => {
  it('死 Pod busy 且零租约 → 强制写 reserve pod=null，generation+1，计 dead_pod_reset', async () => {
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'busy', pod: 'pod-dead', generation: 7, updatedAtMs: T0 } },
    });
    const incAction = vi.fn();
    const reconciler = buildReconciler(stub.store, { metrics: { incReconcileAction: incAction } });

    const report = await reconciler.reconcile(T0, { healthyPods: new Set(['pod-live']) });

    expect(report.deadPodResets).toBe(1);
    expect(stub.writes).toEqual([
      {
        identityId: 'agy-1',
        entry: { state: 'reserve', pod: null, generation: 8, updatedAtMs: T0 },
      },
    ]);
    expect(incAction).toHaveBeenCalledWith('dead_pod_reset');
  });

  it('死 Pod 但有存活租约 → 跳过（不动状态、不计数）', async () => {
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'busy', pod: 'pod-dead', generation: 7, updatedAtMs: T0 } },
      inflightCounts: { 'agy-1': 2 },
    });
    const incAction = vi.fn();
    const reconciler = buildReconciler(stub.store, { metrics: { incReconcileAction: incAction } });

    const report = await reconciler.reconcile(T0, { healthyPods: new Set(['pod-live']) });

    expect(report.deadPodResets).toBe(0);
    expect(stub.writes).toEqual([]);
    expect(incAction).not.toHaveBeenCalledWith('dead_pod_reset');
  });

  it('健康 Pod 不动', async () => {
    const entry: IdentityStateEntry = { state: 'busy', pod: 'pod-live', generation: 3, updatedAtMs: T0 };
    const stub = createStoreStub({ states: { 'agy-1': entry } });
    const reconciler = buildReconciler(stub.store);

    const report = await reconciler.reconcile(T0, { healthyPods: new Set(['pod-live']) });

    expect(report.deadPodResets).toBe(0);
    expect(stub.writes).toEqual([]);
    expect(stub.states.get('agy-1')).toBe(entry);
  });

  it('健康集合为 null 或空 → 全部跳过（不读 countInflight，不写状态）', async () => {
    for (const healthyPods of [null, new Set<string>()]) {
      const stub = createStoreStub({
        states: { 'agy-1': { state: 'busy', pod: 'pod-dead', generation: 3, updatedAtMs: T0 } },
      });
      const reconciler = buildReconciler(stub.store);

      const report = await reconciler.reconcile(T0, { healthyPods });

      expect(report.deadPodResets).toBe(0);
      expect(stub.writes).toEqual([]);
    }
  });

  it('frozen 不走死节点动作（非重置态：Redis 冻结条目原样保留）', async () => {
    // PG 记录正常（enabled/tosFrozen 均否），Redis 现值 frozen：规则 1/2 不触发、
    // 规则 3 保留现值，死节点步骤的状态白名单不含 frozen → 全程零写入。
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'frozen', pod: 'pod-dead', generation: 3, updatedAtMs: T0 } },
    });
    const incAction = vi.fn();
    const reconciler = buildReconciler(stub.store, { metrics: { incReconcileAction: incAction } });

    await reconciler.reconcile(T0, { healthyPods: new Set(['pod-live']) });

    expect(stub.writes).toEqual([]);
    expect(stub.states.get('agy-1')).toEqual({ state: 'frozen', pod: 'pod-dead', generation: 3, updatedAtMs: T0 });
    expect(incAction).not.toHaveBeenCalledWith('dead_pod_reset');
  });

  it('无 Pod 归属的条目跳过（entry.pod === null）', async () => {
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'busy', pod: null, generation: 3, updatedAtMs: T0 } },
    });
    const reconciler = buildReconciler(stub.store);

    const report = await reconciler.reconcile(T0, { healthyPods: new Set(['pod-live']) });

    expect(report.deadPodResets).toBe(0);
    expect(stub.writes).toEqual([]);
  });
});

describe('StateReconciler rate_limited 到期迁回（tasks.md 3.2）', () => {
  it('新冷却仍活跃（截止 > now）→ 跳过迁回', async () => {
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'rate_limited', pod: 'pod-a', generation: 5, updatedAtMs: T0 } },
      rate429: { 'agy-1': { count: 2, windowStartMs: T0, cooldownUntilMs: T0 + 60_000 } },
    });
    const reconciler = buildReconciler(stub.store);

    const report = await reconciler.reconcile(T0);

    expect(report.rateLimitRecovered).toBe(0);
    expect(stub.writes).toEqual([]);
    expect(stub.states.get('agy-1')?.state).toBe('rate_limited');
  });

  it('无截止或截止已过且 pod 非空 → 写 warm_idle 保留原 pod，generation+1，计 rate_limit_recovered', async () => {
    const incAction = vi.fn();
    for (const cooldownUntilMs of [null, T0 - 1]) {
      const stub = createStoreStub({
        states: { 'agy-1': { state: 'rate_limited', pod: 'pod-a', generation: 5, updatedAtMs: T0 } },
        rate429: { 'agy-1': { count: 2, windowStartMs: T0, cooldownUntilMs } },
      });
      const reconciler = buildReconciler(stub.store, { metrics: { incReconcileAction: incAction } });

      const report = await reconciler.reconcile(T0);

      expect(report.rateLimitRecovered).toBe(1);
      expect(stub.writes).toEqual([
        { identityId: 'agy-1', entry: { state: 'warm_idle', pod: 'pod-a', generation: 6, updatedAtMs: T0 } },
      ]);
    }
    expect(incAction).toHaveBeenCalledTimes(2);
    expect(incAction).toHaveBeenCalledWith('rate_limit_recovered');
  });

  it('迁回计冷却 exit 埋点，冷却仍活跃跳过时不计（tasks 6.2）', async () => {
    const cooldown = vi.fn();
    const stubRecovered = createStoreStub({
      states: { 'agy-1': { state: 'rate_limited', pod: 'pod-a', generation: 5, updatedAtMs: T0 } },
      rate429: { 'agy-1': { count: 2, windowStartMs: T0, cooldownUntilMs: null } },
    });
    const recovered = buildReconciler(stubRecovered.store, { cooldownMetrics: { incIdentityCooldown: cooldown } });
    await recovered.reconcile(T0);
    expect(cooldown).toHaveBeenCalledTimes(1);
    expect(cooldown).toHaveBeenCalledWith('agy-1', 'exit');

    const stubActive = createStoreStub({
      states: { 'agy-1': { state: 'rate_limited', pod: 'pod-a', generation: 5, updatedAtMs: T0 } },
      rate429: { 'agy-1': { count: 2, windowStartMs: T0, cooldownUntilMs: T0 + 60_000 } },
    });
    const active = buildReconciler(stubActive.store, { cooldownMetrics: { incIdentityCooldown: cooldown } });
    await active.reconcile(T0);
    expect(cooldown).toHaveBeenCalledTimes(1);
  });

  it('无 Pod 归属 → 写 reserve pod=null', async () => {
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'rate_limited', pod: null, generation: 2, updatedAtMs: T0 } },
    });
    const reconciler = buildReconciler(stub.store);

    const report = await reconciler.reconcile(T0);

    expect(report.rateLimitRecovered).toBe(1);
    expect(stub.writes).toEqual([
      { identityId: 'agy-1', entry: { state: 'reserve', pod: null, generation: 3, updatedAtMs: T0 } },
    ]);
  });

  it('迁回只写 state 键：不读不删 inflight（无 countInflight 调用）', async () => {
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'rate_limited', pod: 'pod-a', generation: 2, updatedAtMs: T0 } },
      inflightCounts: { 'agy-1': 9 },
    });
    const reconciler = buildReconciler(stub.store);

    await reconciler.reconcile(T0);

    // countInflight 只在死节点重置步骤被调用；rate_limited 迁回不触碰租约面。
    expect(stub.writes).toHaveLength(1);
    expect(stub.writes[0]?.entry.state).not.toBe('reserve');
  });

  it('frozen 优先级高于 rate_limited 迁回（规则 1 先行）', async () => {
    const stub = createStoreStub({
      states: { 'agy-1': { state: 'rate_limited', pod: 'pod-a', generation: 2, updatedAtMs: T0 } },
    });
    const reconciler = buildReconciler(stub.store, {
      records: [identityRecord('agy-1', { enabled: false })],
    });

    const report = await reconciler.reconcile(T0);

    expect(report.restoredFrozen).toBe(1);
    expect(report.rateLimitRecovered).toBe(0);
    expect(stub.writes).toEqual([
      { identityId: 'agy-1', entry: { state: 'frozen', pod: null, generation: 3, updatedAtMs: T0 } },
    ]);
  });

  it('orphan_removed 计数接入可靠性指标', async () => {
    const states = { 'ghost': { state: 'reserve' as IdentityState, pod: null, generation: 1, updatedAtMs: T0 } };
    const stub = createStoreStub({ states });
    const incAction = vi.fn();
    const reconciler = buildReconciler(stub.store, {
      records: [identityRecord('agy-live')],
      metrics: { incReconcileAction: incAction },
    });

    // redis.scan 桩返回 ghost 的 state 键，不在 PG 清单里 → 孤儿清理。
    const reconcilerWithOrphan = new StateReconciler({
      identities: { list: async () => [identityRecord('agy-live')] } as never,
      policy: { get: async () => ({ policyData: {} }) } as never,
      store: stub.store as never,
      redis: {
        scan: async (): Promise<[string, string[]]> => ['0', ['seat:sched:identity:ghost:state']],
        del: async () => 1,
      } as never,
      metrics: { incReconcileAction: incAction } as never,
    });

    const report = await reconcilerWithOrphan.reconcile(T0);

    expect(report.removedOrphans).toBe(1);
    expect(incAction).toHaveBeenCalledWith('orphan_removed');
  });
});
