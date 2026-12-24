import { describe, expect, it } from 'vitest';

import type { IdentityState } from '@jupiter/contracts';

import {
  CapacityRecommendationService,
  type CapacityRecommendationItem,
  type RecommendationContext,
} from '../../src/capacity/recommendation-service.js';
import type { CapacitySnapshot } from '../../src/capacity/capacity-snapshot-service.js';
import type { CapacityConfigRecord } from '../../src/capacity/capacity-config-repository.js';
import type { SchedulingBreakerProbe } from '../../src/scheduling/candidate-selector.js';

/**
 * 有序扩容建议算法的纯逻辑契约（specs/capacity-control「有序扩容建议」）。
 *
 * spec 两场景钉死 + brief 顺序断言：
 * ①「现有身份仍有余量」：queue_depth 上升但 dispatchable 充足 → 首条 use_existing_capacity，
 *   无 raise/pod 项；②「储备不足」：需扩但 reserve=0 → hold 含 reserve_insufficient，
 *   且不出现 request_pod_scale；③ D3 固定顺序逐条：raise 步长=min(4, 上限-当前)、
 *   activeTarget=slotCapacity 且持续→pod_scale、breaker active→hold、off→空、config null→空。
 */

/** 固定基准毫秒：快照采集时刻，建议结果只弱断言 generatedAtMs 为数值。 */
const T0 = 1_700_000_000_000;

/** 七态列表：构造全零 stateCounts 用。 */
const ALL_STATES: readonly IdentityState[] = [
  'reserve',
  'cold',
  'warm_idle',
  'busy',
  'rate_limited',
  'cooldown',
  'frozen',
];

/** 构造完整 CapacitySnapshot：缺省为「需扩容且可扩」的中间态，按用例覆写单字段。 */
function makeSnapshot(overrides: Partial<CapacitySnapshot> = {}): CapacitySnapshot {
  const stateCounts = Object.fromEntries(ALL_STATES.map((state) => [state, 0])) as Record<
    IdentityState,
    number
  >;
  return {
    collectedAtMs: T0,
    slotCapacity: { total: 8, perPod: { 'pod-a': 4, 'pod-b': 4 } },
    activeTarget: 5,
    actualActive: 5,
    stateCounts,
    dispatchableConcurrency: 0,
    queueDepth: 0,
    dispatchWaitP95Ms: null,
    slotUtilization: null,
    inflightTotal: 0,
    reserve: 2,
    loginsLastHour: 0,
    loginFailureRate: 0.1,
    stickyBindings: 0,
    rebindsLastHour: 0,
    dataQuality: { queue: 'q', logins: 'l', cache: 'c' },
    ...overrides,
  };
}

/** 构造完整容量配置记录：缺省 manual、activeTarget=5、maxActiveIdentities=10、scaleUpStepMax=4。 */
function makeConfig(overrides: Partial<CapacityConfigRecord> = {}): CapacityConfigRecord {
  return {
    mode: 'manual',
    activeTarget: 5,
    maxTotalSlots: 20,
    maxActiveIdentities: 10,
    maxNewLoginsPerHour: 30,
    maxIdentityTurnoverPercent: 50,
    scaleUpStepMax: 4,
    scaleDownStepMax: 2,
    scaleUpCooldownMs: 300_000,
    scaleDownCooldownMs: 1_800_000,
    evaluationIntervalMs: 60_000,
    dailyPool: null,
    version: 1,
    updatedBy: 'admin',
    updatedAt: new Date(T0),
    ...overrides,
  };
}

/** 假熔断探针：按 scope 返回预设值，缺省全不熔断。 */
function makeBreakers(breaked: { pool?: boolean; channel2?: boolean } = {}): SchedulingBreakerProbe {
  return {
    isBreaked: async (scope) => (scope === 'pool' ? (breaked.pool ?? false) : (breaked.channel2 ?? false)),
  };
}

/** 断言 items 恰有一条并返回它（建议算法是决策梯，命中即止，至多一条）。 */
function expectSingleItem(items: CapacityRecommendationItem[]): CapacityRecommendationItem {
  expect(items).toHaveLength(1);
  const item = items[0];
  expect(item).toBeDefined();
  return item as CapacityRecommendationItem;
}

const noBreakCtx: RecommendationContext = { poolBreaked: false, channel2Breaked: false };

describe('spec 场景①：现有身份仍有余量', () => {
  it('queue_depth 上升但 dispatchable 充足 → 首条 use_existing_capacity，无 raise/pod 项', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({
      queueDepth: 5,
      dispatchableConcurrency: 6,
      reserve: 2,
      activeTarget: 5,
      slotCapacity: { total: 8, perPod: { 'pod-a': 4, 'pod-b': 4 } },
    });

    const result = await service.recommend(snapshot, makeConfig(), noBreakCtx, 3);

    expect(result.mode).toBe('manual');
    expect(typeof result.generatedAtMs).toBe('number');
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.action).toBe('use_existing_capacity');
    for (const action of ['raise_active_target', 'request_pod_scale', 'hold']) {
      expect(result.items.some((item) => item.action === action)).toBe(false);
    }
  });
});

describe('spec 场景②：储备不足不建议加 Pod', () => {
  it('需扩但 reserve=0 → hold 含 reserve_insufficient，且不出现 request_pod_scale', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 0 });

    const result = await service.recommend(snapshot, makeConfig(), noBreakCtx, 2);

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('hold');
    if (item.action === 'hold') {
      expect(item.stopConditions).toContain('reserve_insufficient');
    }
    expect(result.items.some((entry) => entry.action === 'request_pod_scale')).toBe(false);
    expect(result.items.some((entry) => entry.action === 'raise_active_target')).toBe(false);
  });

  it('reserve=0 且 activeTarget 已达 slotCapacity 也 hold：瓶颈在储备，不转而建议加 Pod', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({
      queueDepth: 2,
      dispatchableConcurrency: 0,
      reserve: 0,
      activeTarget: 8,
      slotCapacity: { total: 8, perPod: { 'pod-a': 4, 'pod-b': 4 } },
    });

    const result = await service.recommend(snapshot, makeConfig(), noBreakCtx, 2);

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('hold');
    if (item.action === 'hold') {
      expect(item.stopConditions).toContain('reserve_insufficient');
    }
    expect(result.items.some((entry) => entry.action === 'request_pod_scale')).toBe(false);
  });
});

describe('D3 固定顺序断言', () => {
  it('步骤② 排队且暖空闲不足 → raise，步长=min(4, 上限-当前)，blockedBy 放行', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 2 });
    // activeTarget=5、maxActiveIdentities=10、scaleUpStepMax=4 → min(4, 10-5)=4。
    const config = makeConfig({ activeTarget: 5, maxActiveIdentities: 10, scaleUpStepMax: 4 });

    const result = await service.recommend(snapshot, config, noBreakCtx, 2);

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('raise_active_target');
    if (item.action === 'raise_active_target') {
      expect(item.suggestedStep).toBe(4);
      expect(item.blockedBy).toEqual([{ ok: true }]);
    }
  });

  it('步骤③ activeTarget=slotCapacity.total 且压力持续 → request_pod_scale', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({
      queueDepth: 2,
      dispatchableConcurrency: 0,
      reserve: 1,
      activeTarget: 8,
      slotCapacity: { total: 8, perPod: { 'pod-a': 4, 'pod-b': 4 } },
    });

    // active_target 以配置记录为准（调整动作的作用对象），快照与配置同步置 8。
    const result = await service.recommend(snapshot, makeConfig({ activeTarget: 8 }), noBreakCtx, 2);

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('request_pod_scale');
  });

  it('步骤③ 需持续：activeTarget 已达槽位但 5 分钟内无 dispatch_unavailable → 不建议，items=[]', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({
      queueDepth: 2,
      dispatchableConcurrency: 0,
      reserve: 1,
      activeTarget: 8,
      slotCapacity: { total: 8, perPod: { 'pod-a': 4, 'pod-b': 4 } },
    });

    const result = await service.recommend(snapshot, makeConfig({ activeTarget: 8 }), noBreakCtx, 0);

    expect(result.items).toEqual([]);
  });

  it('无压力（queueDepth=0）→ 不产建议，items=[]', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({ queueDepth: 0, dispatchableConcurrency: 6 });

    const result = await service.recommend(snapshot, makeConfig(), noBreakCtx, 0);

    expect(result.items).toEqual([]);
    expect(result.mode).toBe('manual');
  });

  it('步骤④ breaker active（pool 或 channel2）→ hold 含 breaker_active，即使 dispatchable 仍有余量', async () => {
    const poolCase = await new CapacityRecommendationService({
      breakers: makeBreakers({ pool: true }),
    }).recommend(makeSnapshot({ queueDepth: 5, dispatchableConcurrency: 6 }), makeConfig(), noBreakCtx, 0);
    const channelCase = await new CapacityRecommendationService({
      breakers: makeBreakers({ channel2: true }),
    }).recommend(makeSnapshot({ queueDepth: 5, dispatchableConcurrency: 6 }), makeConfig(), noBreakCtx, 0);

    for (const result of [poolCase, channelCase]) {
      const item = expectSingleItem(result.items);
      expect(item.action).toBe('hold');
      if (item.action === 'hold') {
        expect(item.stopConditions).toContain('breaker_active');
        expect(item.stopConditions).not.toContain('reserve_insufficient');
      }
    }
  });

  it('探针未熔断但 ctx 标记熔断 → 同样 hold 含 breaker_active（任一信号即停）', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const result = await service.recommend(
      makeSnapshot({ queueDepth: 5, dispatchableConcurrency: 6 }),
      makeConfig(),
      { poolBreaked: false, channel2Breaked: true },
      0
    );

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('hold');
    if (item.action === 'hold') {
      expect(item.stopConditions).toContain('breaker_active');
    }
  });

  it("mode='off' → items=[]，mode 回显 'off'", async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const snapshot = makeSnapshot({ queueDepth: 5, dispatchableConcurrency: 6 });

    const result = await service.recommend(snapshot, makeConfig({ mode: 'off' }), noBreakCtx, 3);

    expect(result.mode).toBe('off');
    expect(result.items).toEqual([]);
  });

  it('config null → items=[]，mode 按 off（配置未初始化默认关闭）', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });

    const result = await service.recommend(makeSnapshot({ queueDepth: 5, dispatchableConcurrency: 6 }), null);

    expect(result.mode).toBe('off');
    expect(result.items).toEqual([]);
  });

  it("mode='auto' 仍产建议（auto 只自动调整 active_target，建议视图不清空）", async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });

    const result = await service.recommend(
      makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 2 }),
      makeConfig({ mode: 'auto' }),
      noBreakCtx,
      2
    );

    expect(result.mode).toBe('auto');
    expect(result.items[0]?.action).toBe('raise_active_target');
  });
});

describe('停止条件词汇', () => {
  it('login_failure_high 边界：loginFailureRate=0.5 命中（≥），0.49 不命中走 raise', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const hit = await service.recommend(
      makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 2, loginFailureRate: 0.5 }),
      makeConfig(),
      noBreakCtx,
      0
    );
    expect(hit.items[0]?.action).toBe('hold');
    const holdItem = hit.items[0];
    if (holdItem?.action === 'hold') {
      expect(holdItem.stopConditions).toContain('login_failure_high');
    }

    const miss = await service.recommend(
      makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 2, loginFailureRate: 0.49 }),
      makeConfig(),
      noBreakCtx,
      0
    );
    expect(miss.items[0]?.action).toBe('raise_active_target');
  });

  it('loginFailureRate=null（登入管道无数据）不触发 login_failure_high', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const result = await service.recommend(
      makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 2, loginFailureRate: null }),
      makeConfig(),
      noBreakCtx,
      0
    );
    expect(result.items[0]?.action).toBe('raise_active_target');
  });

  it('停止条件可叠加：reserve=0 且 loginFailureRate=0.5 → hold 同时含两词', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    const result = await service.recommend(
      makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 0, loginFailureRate: 0.5 }),
      makeConfig(),
      noBreakCtx,
      0
    );

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('hold');
    if (item.action === 'hold') {
      expect(item.stopConditions).toEqual(['reserve_insufficient', 'login_failure_high']);
    }
  });

  it('熔断与储备不足叠加：stopConditions 同时含 breaker_active 与 reserve_insufficient', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers({ pool: true }) });
    const result = await service.recommend(
      makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 0 }),
      makeConfig(),
      noBreakCtx,
      0
    );

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('hold');
    if (item.action === 'hold') {
      expect(item.stopConditions).toContain('breaker_active');
      expect(item.stopConditions).toContain('reserve_insufficient');
    }
  });
});

describe('步长与上限校验', () => {
  it('suggestedStep 钳到 ≥1：activeTarget 已达 maxActiveIdentities → 步长 1 且 blockedBy 拒绝', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });
    // activeTarget=6 已达 maxActiveIdentities=6（仍低于槽位 8，走步骤②）：min(4, 6-6)=0 → 钳到 1。
    const config = makeConfig({ activeTarget: 6, maxActiveIdentities: 6, scaleUpStepMax: 4 });
    const snapshot = makeSnapshot({ queueDepth: 3, dispatchableConcurrency: 0, reserve: 2, activeTarget: 6 });

    const result = await service.recommend(snapshot, config, noBreakCtx, 0);

    const item = expectSingleItem(result.items);
    expect(item.action).toBe('raise_active_target');
    if (item.action === 'raise_active_target') {
      expect(item.suggestedStep).toBe(1);
      expect(item.blockedBy).toHaveLength(1);
      expect(item.blockedBy[0]?.ok).toBe(false);
      const rejected = item.blockedBy[0];
      if (rejected !== undefined && !rejected.ok) {
        expect(rejected.code).toBe('max_active_identities');
      }
    }
  });

  it('ctx 缺省（不传）→ 视为无熔断，正常产建议', async () => {
    const service = new CapacityRecommendationService({ breakers: makeBreakers() });

    const result = await service.recommend(
      makeSnapshot({ queueDepth: 5, dispatchableConcurrency: 6 }),
      makeConfig()
    );

    expect(result.items[0]?.action).toBe('use_existing_capacity');
  });
});
