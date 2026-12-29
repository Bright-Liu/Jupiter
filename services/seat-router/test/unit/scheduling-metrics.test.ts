import { describe, expect, it } from 'vitest';
import { Registry } from 'prom-client';

import { findMetricDefinition, metricNameSchema, type IdentityState } from '@jupiter/contracts';

import {
  SCHEDULING_METRIC_NAMES,
  SchedulingMetrics,
  type SchedulingMetricsDeps,
} from '../../src/scheduling/scheduling-metrics.js';
import type { IdentityStateEntry } from '../../src/scheduling/identity-state-store.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';

/**
 * SchedulingMetrics 单元测试（tasks.md 3.3 / brief Task 9）。
 *
 * 用桩数据面（PG 身份清单 + Redis 七态读取的最小结构面）本地验证聚合与计数逻辑；
 * 真实 PG/Redis 的端到端断言（含熔断事件白名单）在
 * test/integration/scheduling-metrics.test.ts（DEFERRED，需本地容器）。
 */

/** 固定基准毫秒，构造状态条目用，避免依赖 Date.now。 */
const T0 = 1_700_000_000_000;

/** 构造一条完整合法的身份状态条目。 */
function makeEntry(state: IdentityState, overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return { state, pod: 'pod-a', generation: 1, updatedAtMs: T0, ...overrides };
}

/** 桩数据面：ids 为 PG 登记的身份清单，states 为 Redis 七态读取结果（缺省 null）。 */
function createDeps(
  ids: string[],
  states: Map<string, IdentityStateEntry | null>
): SchedulingMetricsDeps & { registry: Registry } {
  return {
    registry: new Registry(),
    // 桩只满足 Pick<IdentityRepository, 'list'> 的结构面：list 返回的记录仅 identityId
    // 被本类消费，其余字段以最小对象补齐后断言收窄（测试桩，不构造全量 PG 行）。
    identities: {
      list: async () =>
        ids.map((identityId) => ({ identityId }) as unknown as PoolIdentityRecord),
    },
    store: { getState: async (identityId: string) => states.get(identityId) ?? null },
  };
}

/** 读取某指标在指定标签组合下的当前值；不存在该序列时按 0 处理。 */
async function seriesValue(
  registry: Registry,
  name: string,
  labels: Record<string, string>
): Promise<number> {
  const metric = registry.getSingleMetric(name);
  if (!metric) return 0;
  const values = (await metric.get()).values;
  const hit = values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

describe('指标命名契约（brief 红线：只准用注册表两个名字）', () => {
  it('两个指标名都已登记在 shared/contracts 注册表，标签与注册表声明一致', () => {
    expect(Object.values(SCHEDULING_METRIC_NAMES).every((name) => metricNameSchema.safeParse(name).success)).toBe(
      true
    );
    expect(findMetricDefinition(SCHEDULING_METRIC_NAMES.identityStateCount)?.labels).toEqual(['state']);
    expect(findMetricDefinition(SCHEDULING_METRIC_NAMES.identityRejectionsTotal)?.labels).toEqual([
      'identity_id',
      'reason',
    ]);
  });

  it('jupiter_identity_state_count 是 gauge，jupiter_identity_rejections_total 是 counter', () => {
    expect(findMetricDefinition(SCHEDULING_METRIC_NAMES.identityStateCount)?.type).toBe('gauge');
    expect(findMetricDefinition(SCHEDULING_METRIC_NAMES.identityRejectionsTotal)?.type).toBe('counter');
  });
});

describe('observeIdentityStates（jupiter_identity_state_count）', () => {
  it('mixed 状态聚合正确：reserve=1/cooldown=1/frozen=2，其余四态=0', async () => {
    const states = new Map<string, IdentityStateEntry | null>([
      ['agy-reserve', makeEntry('reserve')],
      ['agy-cooldown', makeEntry('cooldown')],
      ['agy-frozen-1', makeEntry('frozen')],
      ['agy-frozen-2', makeEntry('frozen')],
    ]);
    const deps = createDeps(
      ['agy-reserve', 'agy-cooldown', 'agy-frozen-1', 'agy-frozen-2'],
      states
    );
    const metrics = new SchedulingMetrics(deps);

    await metrics.observeIdentityStates();

    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'reserve' })).toBe(1);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'cooldown' })).toBe(1);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'frozen' })).toBe(2);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'cold' })).toBe(0);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'warm_idle' })).toBe(
      0
    );
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'busy' })).toBe(0);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'rate_limited' })).toBe(
      0
    );
  });

  it('重复观测是全量覆盖不是累加：状态迁移后旧计数归零、新计数生效', async () => {
    const states = new Map<string, IdentityStateEntry | null>([
      ['agy-a', makeEntry('reserve')],
      ['agy-b', makeEntry('warm_idle')],
    ]);
    const deps = createDeps(['agy-a', 'agy-b'], states);
    const metrics = new SchedulingMetrics(deps);
    await metrics.observeIdentityStates();
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'reserve' })).toBe(1);

    // agy-a 播种后进 busy（模拟被派发占用），agy-b 保持：再次观测应反映新分布。
    states.set('agy-a', makeEntry('busy', { generation: 2 }));
    await metrics.observeIdentityStates();

    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'busy' })).toBe(1);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'reserve' })).toBe(0);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'warm_idle' })).toBe(1);
  });

  it('PG 已登记但 Redis 无状态键的身份不落入任何 state；已删身份的残留 Redis 键不计数', async () => {
    // agy-ghost 不在 PG 清单（已删除），Redis 残留 frozen；agy-nostate 在 PG 但无 Redis 键。
    const states = new Map<string, IdentityStateEntry | null>([
      ['agy-live', makeEntry('frozen')],
      ['agy-ghost', makeEntry('frozen')],
      ['agy-nostate', null],
    ]);
    const deps = createDeps(['agy-live', 'agy-nostate'], states);
    const metrics = new SchedulingMetrics(deps);

    await metrics.observeIdentityStates();

    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'frozen' })).toBe(1);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityStateCount, { state: 'reserve' })).toBe(0);
  });
});

describe('incIdentityRejection（jupiter_identity_rejections_total）', () => {
  it('按 identity_id + reason 分别累加，未触达的组合为 0', async () => {
    const deps = createDeps(['agy-a', 'agy-b'], new Map());
    const metrics = new SchedulingMetrics(deps);

    metrics.incIdentityRejection('agy-a', '429');
    metrics.incIdentityRejection('agy-a', '429');
    metrics.incIdentityRejection('agy-a', '403');
    metrics.incIdentityRejection('agy-b', '403');

    const { registry } = deps;
    expect(
      await seriesValue(registry, SCHEDULING_METRIC_NAMES.identityRejectionsTotal, {
        identity_id: 'agy-a',
        reason: '429',
      })
    ).toBe(2);
    expect(
      await seriesValue(registry, SCHEDULING_METRIC_NAMES.identityRejectionsTotal, {
        identity_id: 'agy-a',
        reason: '403',
      })
    ).toBe(1);
    expect(
      await seriesValue(registry, SCHEDULING_METRIC_NAMES.identityRejectionsTotal, {
        identity_id: 'agy-b',
        reason: '403',
      })
    ).toBe(1);
    expect(
      await seriesValue(registry, SCHEDULING_METRIC_NAMES.identityRejectionsTotal, {
        identity_id: 'agy-b',
        reason: '429',
      })
    ).toBe(0);
  });

  it('reason 运行时白名单（双闸第二道）：越界值抛错且不产生序列', async () => {
    const deps = createDeps(['agy-a'], new Map());
    const metrics = new SchedulingMetrics(deps);

    // JS 调用方绕过类型收窄传入 500/5xx 或空 reason：必须抛错（5xx 不算身份问题，绝不计数）。
    const badReason = '500' as unknown as '403';
    const emptyReason = '' as unknown as '403';
    expect(() => metrics.incIdentityRejection('agy-a', badReason)).toThrow(/reason must be '403' or '429'/);
    expect(() => metrics.incIdentityRejection('agy-a', emptyReason)).toThrow(/reason must be '403' or '429'/);
    expect(() => metrics.incIdentityRejection('', '403')).toThrow(/non-empty identity_id/);

    const values = (await deps.registry.getSingleMetric(SCHEDULING_METRIC_NAMES.identityRejectionsTotal)!.get())
      .values;
    expect(values).toHaveLength(0);
  });
});

describe('SchedulingMetrics 策略面埋点（tasks 6.2）', () => {
  it('incIdentityCooldown：enter/exit 各自成序列，方向越界与空 identity_id 抛错', async () => {
    const deps = createDeps(['agy-a'], new Map());
    const metrics = new SchedulingMetrics(deps);

    metrics.incIdentityCooldown('agy-a', 'enter');
    metrics.incIdentityCooldown('agy-a', 'enter');
    metrics.incIdentityCooldown('agy-a', 'exit');
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityCooldownTotal, { identity_id: 'agy-a', direction: 'enter' })).toBe(2);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.identityCooldownTotal, { identity_id: 'agy-a', direction: 'exit' })).toBe(1);

    const badDirection = 'restore' as unknown as 'enter';
    expect(() => metrics.incIdentityCooldown('agy-a', badDirection)).toThrow(/direction must be 'enter' or 'exit'/);
    expect(() => metrics.incIdentityCooldown('', 'enter')).toThrow(/non-empty identity_id/);
  });

  it('incStickyRebind：白名单五值入序列，越界 reason 抛错不落序列', async () => {
    const deps = createDeps([], new Map());
    const metrics = new SchedulingMetrics(deps);

    metrics.incStickyRebind('binding_dangling');
    metrics.incStickyRebind('quota_exhausted');
    metrics.incStickyRebind('quota_exhausted');
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.stickyRebindsTotal, { reason: 'quota_exhausted' })).toBe(2);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.stickyRebindsTotal, { reason: 'binding_dangling' })).toBe(1);

    expect(() => metrics.incStickyRebind('first_dispatch')).toThrow(/outside the metric whitelist/);
    expect(() => metrics.incStickyRebind('pool_breaked')).toThrow(/outside the metric whitelist/);
    const values = (await deps.registry.getSingleMetric(SCHEDULING_METRIC_NAMES.stickyRebindsTotal)!.get()).values;
    expect(values).toHaveLength(2);
  });

  it('incBreakerTransition：scope 归一 channel:* → channel，非法 scope/方向抛错', async () => {
    const deps = createDeps([], new Map());
    const metrics = new SchedulingMetrics(deps);

    metrics.incBreakerTransition('pool', 'open');
    metrics.incBreakerTransition('channel:channel2', 'open');
    metrics.incBreakerTransition('channel:channel2', 'restore');
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.breakerTransitionsTotal, { scope: 'pool', direction: 'open' })).toBe(1);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.breakerTransitionsTotal, { scope: 'channel', direction: 'open' })).toBe(1);
    expect(await seriesValue(deps.registry, SCHEDULING_METRIC_NAMES.breakerTransitionsTotal, { scope: 'channel', direction: 'restore' })).toBe(1);

    expect(() => metrics.incBreakerTransition('identity:agy-a', 'open')).toThrow(/outside the metric whitelist/);
    const badDirection = 'enter' as unknown as 'open';
    expect(() => metrics.incBreakerTransition('pool', badDirection)).toThrow(/direction must be 'open' or 'restore'/);
  });

  it('构造期契约守护：三个新指标标签漂移即抛错', () => {
    const def = findMetricDefinition(SCHEDULING_METRIC_NAMES.identityCooldownTotal);
    expect(def?.labels).toEqual(['identity_id', 'direction']);
    expect(findMetricDefinition(SCHEDULING_METRIC_NAMES.stickyRebindsTotal)?.labels).toEqual(['reason']);
    expect(findMetricDefinition(SCHEDULING_METRIC_NAMES.breakerTransitionsTotal)?.labels).toEqual(['scope', 'direction']);
    for (const name of [
      SCHEDULING_METRIC_NAMES.identityCooldownTotal,
      SCHEDULING_METRIC_NAMES.stickyRebindsTotal,
      SCHEDULING_METRIC_NAMES.breakerTransitionsTotal,
    ]) {
      expect(metricNameSchema.safeParse(name).success).toBe(true);
    }
  });
});
