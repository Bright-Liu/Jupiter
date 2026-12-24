import { describe, expect, it } from 'vitest';

import { type IdentityState } from '@jupiter/contracts';

import {
  CapacitySnapshotService,
  type CapacitySnapshotDeps,
} from '../../src/capacity/capacity-snapshot-service.js';
import type { PoolIdentityRecord } from '../../src/scheduling/identity-repository.js';
import type { IdentityStateEntry, Rate429Snapshot } from '../../src/scheduling/identity-state-store.js';

/**
 * CapacitySnapshotService 单元测试（add-capacity-control brief Task 2）。
 *
 * 用假源注入（不连真实 PG/Redis）验证聚合口径：actualActive 七态口径、utilization
 * 公式（不看 CPU）、静态闸逐条排除、空池全零与 dataQuality 三注记、rebinds 统计
 * 走 recentEvents(sticky_rebind, now-1h)。真实数据面的端到端断言随集成任务做。
 */

/** 固定基准毫秒：全部时间断言基于它，不依赖 Date.now。 */
const T0 = 1_700_000_000_000;

/** 一小时的毫秒数（rebindsLastHour 统计窗口）。 */
const ONE_HOUR_MS = 3_600_000;

/** 七态列表：构造逐态身份用。 */
const ALL_STATES: readonly IdentityState[] = [
  'reserve',
  'cold',
  'warm_idle',
  'busy',
  'rate_limited',
  'cooldown',
  'frozen',
];

/** 构造一条完整合法的 PG 身份记录（缺省全干净：enabled、无冻结、无冷却、无配额尽）。 */
function makeRecord(identityId: string, overrides: Partial<PoolIdentityRecord> = {}): PoolIdentityRecord {
  return {
    identityId,
    channel: 'channel1',
    projectRef: 'proj-x',
    credentialRef: 'cred-x',
    allowedModels: ['model-a'],
    maxConcurrency: 2,
    enabled: true,
    tosFrozen: false,
    cooldownUntil: null,
    quotaExhausted: false,
    notes: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...overrides,
  };
}

/** 构造一条 Redis 状态条目。 */
function makeState(state: IdentityState, overrides: Partial<IdentityStateEntry> = {}): IdentityStateEntry {
  return { state, pod: 'pod-a', generation: 1, updatedAtMs: T0, ...overrides };
}

/** 假身份状态存储的数据面：七态读取、在途租约计数、429 冷却截止。 */
interface FakeStore {
  states: Map<string, IdentityStateEntry | null>;
  inflight: Map<string, number>;
  rate429CooldownUntil: Map<string, number | null>;
}

/** 假 store：只满足 CapacitySnapshotDeps.store 的最小结构面（IdentityStateStore 满足同款）。 */
function makeStore(fake: FakeStore): CapacitySnapshotDeps['store'] {
  return {
    getState: async (identityId: string) => fake.states.get(identityId) ?? null,
    countInflight: async (identityId: string, _nowMs?: number) => fake.inflight.get(identityId) ?? 0,
    getRate429: async (identityId: string, nowMs?: number): Promise<Rate429Snapshot> => ({
      count: 0,
      windowStartMs: nowMs ?? T0,
      cooldownUntilMs: fake.rate429CooldownUntil.get(identityId) ?? null,
    }),
  };
}

/** 组装完整依赖：缺省全部假源返回零值，config 返回 { activeTarget: 0 }，时钟固定 T0。 */
function makeDeps(
  records: PoolIdentityRecord[],
  fake: FakeStore,
  overrides: Partial<CapacitySnapshotDeps> = {}
): CapacitySnapshotDeps {
  return {
    identities: { list: async () => records },
    store: makeStore(fake),
    slots: { podSlots: async () => ({}) },
    queue: { queueDepth: async () => 0, dispatchWaitP95Ms: async () => 0 },
    logins: { loginsLastHour: async () => 0, failureRate: async () => 0 },
    sticky: { bindingsByIdentity: async () => new Map<string, number>() },
    recentEvents: { countByKindsSince: async () => 0 },
    config: { get: async () => ({ activeTarget: 0 }) },
    nowMs: () => T0,
    ...overrides,
  };
}

function emptyFake(): FakeStore {
  return { states: new Map(), inflight: new Map(), rate429CooldownUntil: new Map() };
}

describe('snapshot：actualActive 口径（design D1）', () => {
  it('场景①有槽位但无可派身份：slotCapacity.total=4 与 dispatchableConcurrency=0 并存且分字段', async () => {
    // 5 份身份全部并发满：warm_idle、maxConcurrency=2、inflight=2（等号即满）。
    const records = Array.from({ length: 5 }, (_, i) => makeRecord(`agy-${i}`));
    const fake: FakeStore = {
      states: new Map(records.map((r): [string, IdentityStateEntry | null] => [r.identityId, makeState('warm_idle')])),
      inflight: new Map(records.map((r): [string, number] => [r.identityId, 2])),
      rate429CooldownUntil: new Map(),
    };
    const deps = makeDeps(records, fake, {
      slots: { podSlots: async () => ({ 'pod-a': 4 }) },
      config: { get: async () => ({ activeTarget: 5 }) },
    });

    const snapshot = await new CapacitySnapshotService(deps).snapshot();

    expect(snapshot.slotCapacity).toEqual({ total: 4, perPod: { 'pod-a': 4 } });
    expect(snapshot.dispatchableConcurrency).toBe(0);
    expect(snapshot.actualActive).toBe(5);
    expect(snapshot.inflightTotal).toBe(10);
    expect(snapshot.slotUtilization).toBe(1);
    expect(snapshot.activeTarget).toBe(5);
  });

  it('场景②active 口径：cold+warm_idle+busy+rate_limited 计入；reserve/cooldown/frozen 不计入；七态计数全量', async () => {
    const records = ALL_STATES.map((s) => makeRecord(`agy-${s}`));
    // 第 8 份：PG 已登记但 Redis 无状态键（state=null）。
    records.push(makeRecord('agy-nostate'));
    const fake: FakeStore = {
      states: new Map<string, IdentityStateEntry | null>(
        ALL_STATES.map((s): [string, IdentityStateEntry | null] => [`agy-${s}`, makeState(s)])
      ),
      // frozen 残留 3 个租约：不进 actualActive，但进池级 inflightTotal。
      inflight: new Map<string, number>([
        ['agy-frozen', 3],
        ['agy-busy', 1],
      ]),
      rate429CooldownUntil: new Map(),
    };

    const snapshot = await new CapacitySnapshotService(makeDeps(records, fake)).snapshot();

    expect(snapshot.actualActive).toBe(4);
    for (const state of ALL_STATES) {
      expect(snapshot.stateCounts[state]).toBe(1);
    }
    // state=null 不落入任何 state：七态计数之外（这里每态恰 1，nostate 不加码）。
    expect(Object.keys(snapshot.stateCounts).sort()).toEqual([...ALL_STATES].sort());
    // reserve 口径：enabled 且未冻结未配额尽且 state ∈ {reserve, null} → 2 份。
    expect(snapshot.reserve).toBe(2);
    // 池级在途租约：busy 1 + frozen 残留 3。
    expect(snapshot.inflightTotal).toBe(4);
    // utilization：在岗 inflight 和（busy 1）÷ 在岗 maxConcurrency 和（4×2）。
    expect(snapshot.slotUtilization).toBeCloseTo(1 / 8, 12);
  });

  it('场景③utilization=在岗 inflight 和 ÷ 在岗 maxConcurrency 和；rate_limited 计入在岗；不看 CPU', async () => {
    const records = [
      makeRecord('agy-cold', { maxConcurrency: 4 }),
      makeRecord('agy-busy', { maxConcurrency: 2 }),
      makeRecord('agy-429', { maxConcurrency: 2 }),
      makeRecord('agy-reserve', { maxConcurrency: 2 }),
    ];
    const fake: FakeStore = {
      states: new Map<string, IdentityStateEntry | null>([
        ['agy-cold', makeState('cold')],
        ['agy-busy', makeState('busy')],
        ['agy-429', makeState('rate_limited')],
        ['agy-reserve', makeState('reserve')],
      ]),
      inflight: new Map<string, number>([
        ['agy-cold', 3],
        ['agy-busy', 1],
      ]),
      rate429CooldownUntil: new Map(),
    };

    const snapshot = await new CapacitySnapshotService(makeDeps(records, fake)).snapshot();

    // 在岗=cold/busy/rate_limited：inflight 和 4，maxConcurrency 和 8 → 0.5。
    // reserve 不在岗（若误计入分母得 0.4）；快照无任何 CPU 输入字段，公式由构造保证。
    expect(snapshot.slotUtilization).toBeCloseTo(0.5, 12);
    expect(snapshot.actualActive).toBe(3);
  });

  it('场景④空池全零：utilization=null（在岗上限和 0）、dataQuality 三注记逐字', async () => {
    const snapshot = await new CapacitySnapshotService(makeDeps([], emptyFake())).snapshot();

    expect(snapshot.collectedAtMs).toBe(T0);
    expect(snapshot.slotCapacity).toEqual({ total: 0, perPod: {} });
    expect(snapshot.activeTarget).toBe(0);
    expect(snapshot.actualActive).toBe(0);
    expect(snapshot.dispatchableConcurrency).toBe(0);
    expect(snapshot.queueDepth).toBe(0);
    expect(snapshot.dispatchWaitP95Ms).toBe(0);
    expect(snapshot.slotUtilization).toBeNull();
    expect(snapshot.inflightTotal).toBe(0);
    expect(snapshot.reserve).toBe(0);
    expect(snapshot.loginsLastHour).toBe(0);
    expect(snapshot.loginFailureRate).toBe(0);
    expect(snapshot.stickyBindings).toBe(0);
    expect(snapshot.rebindsLastHour).toBe(0);
    expect(snapshot.stateCounts).toEqual({
      reserve: 0,
      cold: 0,
      warm_idle: 0,
      busy: 0,
      rate_limited: 0,
      cooldown: 0,
      frozen: 0,
    });
    expect(snapshot.dataQuality).toEqual({
      queue: 'dispatch_rejects_no_queue_subsystem',
      logins: 'login_pipeline_not_wired_stub',
      cache: 'baseline_not_established_e7_pending',
    });
  });

  it('场景⑤rebindsLastHour 走 recentEvents(sticky_rebind, since=now-1h)；stickyBindings 为绑定总数', async () => {
    const calls: Array<{ kinds: readonly string[]; since: Date }> = [];
    const deps = makeDeps([makeRecord('agy-a'), makeRecord('agy-b')], emptyFake(), {
      sticky: {
        bindingsByIdentity: async () =>
          new Map<string, number>([
            ['agy-a', 2],
            ['agy-b', 1],
          ]),
      },
      recentEvents: {
        countByKindsSince: async (kinds, since) => {
          calls.push({ kinds, since });
          return 3;
        },
      },
      logins: { loginsLastHour: async () => 7, failureRate: async () => 0.25 },
    });

    const snapshot = await new CapacitySnapshotService(deps).snapshot();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.kinds).toEqual(['sticky_rebind']);
    expect(calls[0]!.since.getTime()).toBe(T0 - ONE_HOUR_MS);
    expect(snapshot.rebindsLastHour).toBe(3);
    // 粘滞绑定取 Map 值总和（identityId → 绑定数）：2+1=3。
    expect(snapshot.stickyBindings).toBe(3);
    expect(snapshot.loginsLastHour).toBe(7);
    expect(snapshot.loginFailureRate).toBe(0.25);
    expect(snapshot.collectedAtMs).toBe(T0);
  });

  it('场景⑥config 未初始化（get 返回 null）→ activeTarget=null', async () => {
    const deps = makeDeps([], emptyFake(), { config: { get: async () => null } });

    const snapshot = await new CapacitySnapshotService(deps).snapshot();

    expect(snapshot.activeTarget).toBeNull();
  });
});

describe('snapshot：静态闸（dispatchableConcurrency 逐身份跳过条件）', () => {
  it('场景⑦六类闸全部生效；冷却等于 now 视为到期放行；state=null 不误杀', async () => {
    const records = [
      makeRecord('agy-healthy', { maxConcurrency: 4 }),
      makeRecord('agy-disabled', { enabled: false }),
      makeRecord('agy-tos', { tosFrozen: true }),
      makeRecord('agy-quota', { quotaExhausted: true }),
      makeRecord('agy-pg-cooldown', { cooldownUntil: new Date(T0 + 1) }),
      makeRecord('agy-pg-cooldown-expired', { cooldownUntil: new Date(T0) }),
      makeRecord('agy-state-frozen'),
      makeRecord('agy-state-cooldown'),
      makeRecord('agy-state-429'),
      makeRecord('agy-redis-429'),
      makeRecord('agy-redis-429-expired'),
      makeRecord('agy-nostate', { maxConcurrency: 4 }),
    ];
    const fake: FakeStore = {
      states: new Map<string, IdentityStateEntry | null>([
        ['agy-healthy', makeState('warm_idle')],
        ['agy-disabled', makeState('warm_idle')],
        ['agy-tos', makeState('warm_idle')],
        ['agy-quota', makeState('warm_idle')],
        ['agy-pg-cooldown', makeState('warm_idle')],
        ['agy-pg-cooldown-expired', makeState('warm_idle')],
        ['agy-state-frozen', makeState('frozen')],
        ['agy-state-cooldown', makeState('cooldown')],
        ['agy-state-429', makeState('rate_limited')],
        ['agy-redis-429', makeState('warm_idle')],
        ['agy-redis-429-expired', makeState('warm_idle')],
      ]),
      inflight: new Map<string, number>([
        ['agy-healthy', 1],
        ['agy-nostate', 2],
        ['agy-state-429', 1],
      ]),
      rate429CooldownUntil: new Map<string, number | null>([
        ['agy-redis-429', T0 + 1],
        ['agy-redis-429-expired', T0],
      ]),
    };

    const snapshot = await new CapacitySnapshotService(makeDeps(records, fake)).snapshot();

    // 通过闸：healthy(4-1=3)、pg-cooldown-expired(等于 now=到期, 2)、redis-429-expired(2)、
    // nostate(state=null 不误杀, 4-2=2)。其余六类闸身份一律不计入。
    expect(snapshot.dispatchableConcurrency).toBe(9);
    // rate_limited 在岗但不派发：actualActive 与 utilization 照计。
    expect(snapshot.actualActive).toBe(9); // 8 warm_idle + 1 rate_limited
    expect(snapshot.slotUtilization).toBeCloseTo(2 / 20, 12);
    expect(snapshot.stateCounts.warm_idle).toBe(8);
    expect(snapshot.stateCounts.rate_limited).toBe(1);
    expect(snapshot.stateCounts.frozen).toBe(1);
    expect(snapshot.stateCounts.cooldown).toBe(1);
    // 池级在途租约含被闸排除者：healthy 1 + nostate 2 + state-429 1。
    expect(snapshot.inflightTotal).toBe(4);
  });
});
