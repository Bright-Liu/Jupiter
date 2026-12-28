import { describe, expect, it } from 'vitest';

import { CandidateSelector, CANDIDATE_EXCLUSION_REASONS } from '../../src/scheduling/candidate-selector.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';
import type { IdentityStateEntry, Rate429Snapshot } from '../../src/scheduling/identity-state-store.js';

/**
 * 候选过滤规则 6 与规则 9 的单元级用例（harden-dispatch-state-machine tasks.md 3.1/4.2）：
 * fake CandidateStateSource 固定 nowMs，验证限速冷却截止的唯一活跃判据与健康集合
 * fail-open 语义。真实 Redis/PG 的完整链路用例在 test/integration/scheduling-candidate-selector.test.ts
 * （九江 npm run test:integration 运行）。
 */

const T0 = 1_700_000_000_000;
const MODEL = 'gemini-2.5-pro';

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

/** 可拨动的状态源桩：按 identityId 记录状态条目与 rate429 快照。 */
function createStateSource() {
  const states = new Map<string, IdentityStateEntry>();
  const rate429 = new Map<string, Rate429Snapshot>();
  const inflight = new Map<string, number>();
  return {
    states,
    rate429,
    inflight,
    source: {
      async getState(identityId: string): Promise<IdentityStateEntry | null> {
        return states.get(identityId) ?? null;
      },
      async countInflight(identityId: string): Promise<number> {
        return inflight.get(identityId) ?? 0;
      },
      async getRate429(identityId: string): Promise<Rate429Snapshot> {
        return (
          rate429.get(identityId) ?? { count: 0, windowStartMs: T0, cooldownUntilMs: null }
        );
      },
    },
  };
}

function buildSelector(stateSource: ReturnType<typeof createStateSource>['source'], healthyPods: ReadonlySet<string> | null): CandidateSelector {
  return new CandidateSelector({
    identities: { list: async () => [identityRecord('agy-1')] },
    store: stateSource,
    breakers: { isBreaked: async () => false },
    modelBlocks: { hasActiveBlock: async () => false },
    healthyPods: async () => healthyPods,
  });
}

describe('CandidateSelector 规则 6：冷却截止是限速态唯一活跃判据（tasks.md 3.1）', () => {
  it('冷却截止在未来（> now）→ reason=rate_limited', async () => {
    const { source, rate429 } = createStateSource();
    rate429.set('agy-1', { count: 2, windowStartMs: T0, cooldownUntilMs: T0 + 60_000 });

    const result = await buildSelector(source, new Set()).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([{ identityId: 'agy-1', reason: 'rate_limited' }]);
  });

  it('冷却截止等于 now → 到期放行（严格大于边界）', async () => {
    const { source, rate429 } = createStateSource();
    rate429.set('agy-1', { count: 2, windowStartMs: T0, cooldownUntilMs: T0 });

    const result = await buildSelector(source, new Set()).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([]);
    expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-1']);
  });

  it('冷却截止早于 now → 放行', async () => {
    const { source, rate429 } = createStateSource();
    rate429.set('agy-1', { count: 2, windowStartMs: T0, cooldownUntilMs: T0 - 1 });

    const result = await buildSelector(source, new Set()).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([]);
    expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-1']);
  });

  it('state=rate_limited 但无 cooldown 字段 → 放行（状态位不再单独锁死身份）', async () => {
    const { source, states } = createStateSource();
    states.set('agy-1', stateEntry({ state: 'rate_limited' }));

    const result = await buildSelector(source, new Set()).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([]);
    expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-1']);
  });

  it('state=rate_limited 且冷却截止已过期 → 放行（D1 已知边界：reset_time 为过去时间的组合）', async () => {
    const { source, states, rate429 } = createStateSource();
    states.set('agy-1', stateEntry({ state: 'rate_limited' }));
    rate429.set('agy-1', { count: 2, windowStartMs: T0, cooldownUntilMs: T0 - 5_000 });

    const result = await buildSelector(source, new Set()).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([]);
    expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-1']);
  });

  it('reason 词汇表值 rate_limited 不变（消费方兼容）', () => {
    expect(CANDIDATE_EXCLUSION_REASONS.rateLimited).toBe('rate_limited');
  });
});

describe('CandidateSelector 规则 9：健康集合 fail-open（tasks.md 4.2）', () => {
  it('集合不含 state.pod → reason=pod_unhealthy', async () => {
    const { source, states } = createStateSource();
    states.set('agy-1', stateEntry({ pod: 'pod-dead' }));

    const result = await buildSelector(source, new Set(['pod-live'])).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([{ identityId: 'agy-1', reason: 'pod_unhealthy' }]);
  });

  it('集合包含 state.pod → 保留', async () => {
    const { source, states } = createStateSource();
    states.set('agy-1', stateEntry({ pod: 'pod-live' }));

    const result = await buildSelector(source, new Set(['pod-live'])).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([]);
    expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-1']);
  });

  it('集合为 null（探针失败）→ 跳过规则 9，不产出 pod_unhealthy', async () => {
    const { source, states } = createStateSource();
    states.set('agy-1', stateEntry({ pod: 'pod-dead' }));

    const result = await buildSelector(source, null).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([]);
    expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-1']);
  });

  it('集合为空（心跳未建立）→ 跳过规则 9，不批量误排', async () => {
    const { source, states } = createStateSource();
    states.set('agy-1', stateEntry({ pod: 'pod-dead' }));

    const result = await buildSelector(source, new Set()).select({ model: MODEL, nowMs: T0 });

    expect(result.excluded).toEqual([]);
    expect(result.candidates.map((row) => row.identityId)).toEqual(['agy-1']);
  });
});
