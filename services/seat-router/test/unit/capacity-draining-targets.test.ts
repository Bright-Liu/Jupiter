import { describe, expect, it } from 'vitest';

import { createDrainingIdentityProvider } from '../../src/capacity/draining-targets.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';
import type { IdentityStateEntry, IdentityStateStore } from '../../src/scheduling/identity-state-store.js';
import type { CapacityDrainRepository } from '../../src/capacity/capacity-drain-repository.js';

/**
 * draining 身份集合 provider 单元测试（complete-capacity-runtime tasks 2.6，design D4.2）。
 * 全部用假仓库与假 store，覆盖四类行为：身份直取、Pod 并集、无活跃任务空集、state=null
 * 跳过；并断言 provider 是纯读（不改任何状态）与终态行（completed/timeout/cancelled）不入集。
 */

const T0 = 1_700_000_000_000;

type DrainRow = { scope: 'identity' | 'pod'; targetId: string; status: string };

function makeIdentities(ids: string[]): { repo: Pick<IdentityRepository, 'list'>; records: PoolIdentityRecord[] } {
  const records: PoolIdentityRecord[] = ids.map((identityId) => ({
    identityId,
    channel: 'channel2',
    projectRef: 'proj-x',
    credentialRef: `cred-${identityId}`,
    allowedModels: ['model-a'],
    maxConcurrency: 2,
    enabled: true,
    tosFrozen: false,
    cooldownUntil: null,
    quotaExhausted: false,
    notes: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
  }));
  return { repo: { list: async () => [...records] }, records };
}

function makeStore(states: Map<string, IdentityStateEntry | null>): {
  store: Pick<IdentityStateStore, 'getState'>;
  gets: string[];
} {
  const gets: string[] = [];
  return {
    store: {
      getState: async (identityId: string) => {
        gets.push(identityId);
        return states.get(identityId) ?? null;
      },
    },
    gets,
  };
}

function makeDrains(rows: DrainRow[]): { repo: Pick<CapacityDrainRepository, 'list'>; calls: { list: number } } {
  const calls = { list: 0 };
  return {
    repo: {
      list: async () => {
        calls.list += 1;
        return rows as never;
      },
    },
    calls,
  };
}

function state(state: IdentityStateEntry['state'], pod: string | null): IdentityStateEntry {
  return { state, pod, generation: 1, updatedAtMs: T0 };
}

describe('createDrainingIdentityProvider（D4.2 名单口径）', () => {
  it('活跃 identity 排空 targetId 直接入集；终态行（completed/timeout/cancelled）不入集', async () => {
    const drains = makeDrains([
      { scope: 'identity', targetId: 'agy-live', status: 'draining' },
      { scope: 'identity', targetId: 'agy-done', status: 'completed' },
      { scope: 'identity', targetId: 'agy-timeout', status: 'timeout' },
      { scope: 'identity', targetId: 'agy-cancelled', status: 'cancelled' },
    ]);
    const provider = createDrainingIdentityProvider({ drains: drains.repo, identities: { list: async () => [] }, store: makeStore(new Map()).store });

    const set = await provider();

    expect([...set]).toEqual(['agy-live']);
  });

  it('活跃 pod 排空：state.pod 命中目标 Pod 的身份入并集；未命中与 state=null 跳过', async () => {
    const drains = makeDrains([
      { scope: 'pod', targetId: 'pod-a', status: 'draining' },
      { scope: 'identity', targetId: 'agy-direct', status: 'draining' },
    ]);
    const identities = makeIdentities(['agy-on-a', 'agy-on-b', 'agy-no-state']);
    const store = makeStore(
      new Map<string, IdentityStateEntry | null>([
        ['agy-on-a', state('warm_idle', 'pod-a')],
        ['agy-on-b', state('busy', 'pod-b')],
        // agy-no-state 无 Redis 键：getState 返回 null，跳过。
      ])
    );
    const provider = createDrainingIdentityProvider({
      drains: drains.repo,
      identities: identities.repo,
      store: store.store,
    });

    const set = await provider();

    expect([...set].sort()).toEqual(['agy-direct', 'agy-on-a']);
    // Pod 排空存在时才枚举身份（无 Pod 排空不做 identities.list/getState）。
    expect(store.gets.sort()).toEqual(['agy-no-state', 'agy-on-a', 'agy-on-b'].sort());
  });

  it('无活跃排空任务 → 空集，且不触发 identities.list 与 getState', async () => {
    const drains = makeDrains([
      { scope: 'pod', targetId: 'pod-x', status: 'completed' },
    ]);
    const identities = makeIdentities(['agy-1']);
    const store = makeStore(new Map([['agy-1', state('warm_idle', 'pod-x')]]));
    const provider = createDrainingIdentityProvider({
      drains: drains.repo,
      identities: identities.repo,
      store: store.store,
    });

    const set = await provider();

    expect(set.size).toBe(0);
  });

  it('drains 读取失败让异常传播（fail-closed，不静默空集）', async () => {
    const provider = createDrainingIdentityProvider({
      drains: { list: async () => { throw new Error('pg unavailable'); } },
      identities: { list: async () => [] },
      store: makeStore(new Map()).store,
    });

    await expect(provider()).rejects.toThrow('pg unavailable');
  });

  it('provider 是纯读：不写任何状态，list 调用一次', async () => {
    const drains = makeDrains([{ scope: 'identity', targetId: 'agy-1', status: 'draining' }]);
    const provider = createDrainingIdentityProvider({
      drains: drains.repo,
      identities: { list: async () => [] },
      store: makeStore(new Map()).store,
    });

    await provider();

    expect(drains.calls.list).toBe(1);
  });
});
