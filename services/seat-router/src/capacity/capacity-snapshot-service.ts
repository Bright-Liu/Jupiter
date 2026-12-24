import {
  IDENTITY_STATE_VALUES,
  identityStateLabelSchema,
  occupiesSlot,
  type IdentityState,
} from '@jupiter/contracts';

import type { IdentityRepository } from '../scheduling/identity-repository.js';
import type { IdentityStateStore } from '../scheduling/identity-state-store.js';

/**
 * 容量快照聚合（add-capacity-control tasks.md 1.2 / brief Task 2）。
 *
 * 一次 snapshot() 把六个数据源读成一份 CapacitySnapshot：PG 身份库存（清单枚举
 * 权威）、Redis 身份状态（七态与在途租约）、Pod 槽位、队列深度、登入计数、粘滞
 * 绑定与近期容量台账事件。全部依赖注入：本模块不建连接、不写状态；源读取失败
 * 直接抛给调用方，不做静默降级（快照是管控决策的输入，缺源宁可失败不可编值）。
 *
 * 口径裁定（brief 逐字，实现不扩权）：
 * - actualActive = cold + warm_idle + busy + rate_limited（design D1）；reserve 与
 *   cooldown/frozen 不计入。纯状态口径：Redis 状态在岗即计数，PG 停用标记不修正
 *   该值（管控语义由 dispatchableConcurrency 表达）。
 * - slotUtilization = Σ inflight ÷ 在岗身份 maxConcurrency 之和（在岗=四在岗态，
 *   取 contracts 的 SLOT_OCCUPYING_STATES），禁止用 CPU（本模块无任何 CPU 输入）。
 *   分子只累计在岗身份的租约，与分母同一集合，比值才有「槽位利用率」语义；
 *   在岗上限和为 0（空池/全不在岗）→ null。
 * - dispatchableConcurrency 静态闸（对齐 CandidateSelector 规则但无模型维度）：
 *   !enabled / tosFrozen / quotaExhausted / cooldownUntil>now / state ∈ {frozen,
 *   cooldown, rate_limited} / rate429.cooldownUntilMs>now 任一命中即不计入。
 *   冷却与 429 冷却都按严格大于比较（等于 now 视为已到期放行）；state=null
 *   （无 Redis 键）不误杀。通过闸者按 Σ max(0, maxConcurrency - inflight) 计入。
 * - reserve = enabled 且 !tosFrozen 且 !quotaExhausted 且 state ∈ {reserve, null}。
 * - stateCounts 七态全量（含 0）；state=null 的身份不落入任何 state（与
 *   SchedulingMetrics 枚举口径一致：reserve 是播种动作的结果而非缺省推断）。
 * - inflightTotal 为池级在途租约总数：对每份 PG 登记身份读一次 countInflight，
 *   含被静态闸排除与 state=null 的身份（运维面「池里现存多少租约」的全量口径）。
 * - stickyBindings = 粘滞绑定源返回 Map 的值总和（identityId → 该身份的绑定数）。
 * - rebindsLastHour = recentEvents.countByKindsSince(['sticky_rebind'], now-1h)。
 * - activeTarget：config 源返回 null（配置未初始化）→ null；有配置直传数值。
 * - dataQuality 三注记是编译期常量（见 CAPACITY_DATA_QUALITY），字符串逐字来自
 *   brief；调用方按注记判断对应字段的当前可信度。
 *
 * config 源类型裁定（并行开发）：本任务不 import 其他 capacity 文件，config 用
 * 内联最小结构 SnapshotConfigSource（get 返回 { activeTarget } 或 null），与
 * Task 1 CapacityConfigRepository.get() 的返回结构兼容（结构类型），装配时编译
 * 期验证。
 *
 * 读次纪律：逐身份至多 3 次上游读（getState / getRate429 / countInflight）。
 * getRate429 仅在 PG 与状态类闸都通过后才读（规则短路，对齐 CandidateSelector）；
 * countInflight 恒读（inflightTotal 与 utilization/dispatchable 都依赖它）。
 * store 读回的状态经 identityStateLabelSchema 防御校验，越界值按 null 处理
 * （store 契约本应保证合法，读侧双闸与 identity-state-store 脏数据纪律一致）。
 */

/** dataQuality 三注记（brief 逐字常量，spec「基线未建立」标识属 cache 项）。 */
export const CAPACITY_DATA_QUALITY = {
  /** 派发拒绝语义，尚无排队子系统：queueDepth/dispatchWaitP95Ms 为占位读数。 */
  queue: 'dispatch_rejects_no_queue_subsystem',
  /** 登入管道未接线：loginsLastHour/loginFailureRate 为桩数据。 */
  logins: 'login_pipeline_not_wired_stub',
  /** E7 基线未建立：快照缓存口径待校准。 */
  cache: 'baseline_not_established_e7_pending',
} as const;

/** rebindsLastHour 的统计窗口：1 小时（brief：since=now-1h）。 */
export const REBINDS_WINDOW_MS = 3_600_000;

/** rebindsLastHour 统计的容量台账事件 kind（brief 逐字）。 */
export const REBIND_EVENT_KINDS = ['sticky_rebind'] as const;

/** 一份容量快照的全部字段（brief 逐字）。 */
export interface CapacitySnapshot {
  /** 快照采集时刻（毫秒）；所有到期比较与窗口起点都用同一 nowMs。 */
  collectedAtMs: number;
  slotCapacity: { total: number; perPod: Record<string, number> };
  /** config 未初始化 → null。 */
  activeTarget: number | null;
  /** cold + warm_idle + busy + rate_limited（design D1 逐字口径）。 */
  actualActive: number;
  /** 七态全量（含 0）。 */
  stateCounts: Record<IdentityState, number>;
  /** Σ max(0, maxConcurrency - inflight)，仅统计通过静态闸的身份。 */
  dispatchableConcurrency: number;
  queueDepth: number;
  dispatchWaitP95Ms: number | null;
  /** Σ inflight ÷ 在岗身份 maxConcurrency 之和；在岗上限和为 0 → null。 */
  slotUtilization: number | null;
  inflightTotal: number;
  /** enabled 且 !tosFrozen 且 !quotaExhausted 且 state ∈ {reserve, null}。 */
  reserve: number;
  loginsLastHour: number;
  loginFailureRate: number | null;
  stickyBindings: number;
  rebindsLastHour: number;
  dataQuality: { queue: string; logins: string; cache: string };
}

/** 容量配置的最小结构面（内联裁定见头注释）；Task 1 的 CapacityConfigRepository 满足。 */
export interface SnapshotConfigSource {
  get(): Promise<{ activeTarget: number } | null>;
}

/** Pod 槽位容量的最小读取面（pod → 物理槽位数）。 */
export interface SlotCapacitySource {
  podSlots(): Promise<Record<string, number>>;
}

/** 队列指标的最小读取面（排队子系统未接线前由桩实现，dataQuality.queue 注记）。 */
export interface QueueMetricsSource {
  queueDepth(): Promise<number>;
  dispatchWaitP95Ms(): Promise<number | null>;
}

/** 登入指标的最小读取面（登入管道未接线前由桩实现，dataQuality.logins 注记）。 */
export interface LoginMetricsSource {
  loginsLastHour(): Promise<number>;
  failureRate(): Promise<number | null>;
}

/** 粘滞绑定的最小读取面（identityId → 该身份的绑定数）。 */
export interface StickyCapacitySource {
  bindingsByIdentity(): Promise<Map<string, number>>;
}

/** 近期容量台账事件的最小读取面（Task 1 的 CapacityEventRepository 满足）。 */
export interface RecentCapacityEventsSource {
  countByKindsSince(kinds: readonly string[], since: Date): Promise<number>;
}

/** CapacitySnapshotService 的构造依赖；identities/store 取最小结构面，测试可用假实现。 */
export interface CapacitySnapshotDeps {
  /** PG 身份库存的最小读取面（list 是身份清单的枚举权威）。 */
  identities: Pick<IdentityRepository, 'list'>;
  /** 身份状态存储的最小读取面（七态、429 冷却与在途租约计数）。 */
  store: Pick<IdentityStateStore, 'getState' | 'countInflight' | 'getRate429'>;
  slots: SlotCapacitySource;
  queue: QueueMetricsSource;
  logins: LoginMetricsSource;
  sticky: StickyCapacitySource;
  recentEvents: RecentCapacityEventsSource;
  config: SnapshotConfigSource;
  /** 基准时钟；缺省 Date.now。显式注入以固定测试时间。 */
  nowMs?: () => number;
}

/** 静态闸的状态类排除集（brief 逐字：frozen/cooldown/rate_limited 不派发）。 */
const DISPATCH_BLOCKING_STATES: readonly IdentityState[] = ['frozen', 'cooldown', 'rate_limited'];

/**
 * 容量快照服务。聚合与读次纪律见类头注释；本类无观测间状态，每次 snapshot()
 * 独立读源与聚合。
 */
export class CapacitySnapshotService {
  private readonly identities: CapacitySnapshotDeps['identities'];
  private readonly store: CapacitySnapshotDeps['store'];
  private readonly slots: SlotCapacitySource;
  private readonly queue: QueueMetricsSource;
  private readonly logins: LoginMetricsSource;
  private readonly sticky: StickyCapacitySource;
  private readonly recentEvents: RecentCapacityEventsSource;
  private readonly config: SnapshotConfigSource;
  private readonly nowMs: () => number;

  constructor(deps: CapacitySnapshotDeps) {
    this.identities = deps.identities;
    this.store = deps.store;
    this.slots = deps.slots;
    this.queue = deps.queue;
    this.logins = deps.logins;
    this.sticky = deps.sticky;
    this.recentEvents = deps.recentEvents;
    this.config = deps.config;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  /** 采集一份容量快照。数据源见类头注释；任一源失败即整体抛错，不编值。 */
  async snapshot(): Promise<CapacitySnapshot> {
    const nowMs = this.nowMs();
    const [records, perPod, configRecord, queueDepth, dispatchWaitP95Ms, loginsLastHour, loginFailureRate, bindings, rebindsLastHour] =
      await Promise.all([
        this.identities.list(),
        this.slots.podSlots(),
        this.config.get(),
        this.queue.queueDepth(),
        this.queue.dispatchWaitP95Ms(),
        this.logins.loginsLastHour(),
        this.logins.failureRate(),
        this.sticky.bindingsByIdentity(),
        this.recentEvents.countByKindsSince(REBIND_EVENT_KINDS, new Date(nowMs - REBINDS_WINDOW_MS)),
      ]);

    // 逐身份聚合：七态计数、actualActive、reserve、静态闸与在途租约。
    const stateCounts = new Map<IdentityState, number>(IDENTITY_STATE_VALUES.map((state) => [state, 0]));
    let actualActive = 0;
    let reserve = 0;
    let dispatchableConcurrency = 0;
    let inflightTotal = 0;
    let onDutyInflightSum = 0;
    let onDutyMaxConcurrencySum = 0;

    for (const record of records) {
      const entry = await this.store.getState(record.identityId);
      const rawState = entry !== null ? entry.state : null;
      const state =
        rawState !== null && identityStateLabelSchema.safeParse(rawState).success ? rawState : null;

      if (state !== null) {
        stateCounts.set(state, (stateCounts.get(state) ?? 0) + 1);
      }

      // 在岗（占槽四态）：actualActive 与 utilization 口径（design D1）。
      const onDuty = state !== null && occupiesSlot(state);
      if (onDuty) {
        actualActive += 1;
        onDutyMaxConcurrencySum += record.maxConcurrency;
      }

      // reserve 口径（brief 逐字）：不看 cooldownUntil / rate429 / 其他 Redis 状态。
      if (
        record.enabled &&
        !record.tosFrozen &&
        !record.quotaExhausted &&
        (state === 'reserve' || state === null)
      ) {
        reserve += 1;
      }

      // 静态闸（brief 逐字条件）：PG 字段闸 → 状态闸 → 429 冷却闸（短路，最后才读 rate429）。
      const pgGateOpen =
        record.enabled &&
        !record.tosFrozen &&
        !record.quotaExhausted &&
        !(record.cooldownUntil !== null && record.cooldownUntil.getTime() > nowMs);
      const stateGateOpen = state === null || !DISPATCH_BLOCKING_STATES.includes(state);
      let gateOpen = false;
      if (pgGateOpen && stateGateOpen) {
        const rate429 = await this.store.getRate429(record.identityId, nowMs);
        gateOpen = rate429.cooldownUntilMs === null || rate429.cooldownUntilMs <= nowMs;
      }

      // countInflight 恒读：inflightTotal 池级口径 + 在岗分子 + 可派差额都要用。
      const inflight = await this.store.countInflight(record.identityId, nowMs);
      inflightTotal += inflight;
      if (onDuty) {
        onDutyInflightSum += inflight;
      }
      if (gateOpen) {
        dispatchableConcurrency += Math.max(0, record.maxConcurrency - inflight);
      }
    }

    let slotCapacityTotal = 0;
    for (const slots of Object.values(perPod)) {
      slotCapacityTotal += slots;
    }

    let stickyBindings = 0;
    for (const count of bindings.values()) {
      stickyBindings += count;
    }

    const stateCountsRecord = Object.fromEntries(stateCounts) as Record<IdentityState, number>;

    return {
      collectedAtMs: nowMs,
      slotCapacity: { total: slotCapacityTotal, perPod },
      activeTarget: configRecord === null ? null : configRecord.activeTarget,
      actualActive,
      stateCounts: stateCountsRecord,
      dispatchableConcurrency,
      queueDepth,
      dispatchWaitP95Ms,
      slotUtilization: onDutyMaxConcurrencySum > 0 ? onDutyInflightSum / onDutyMaxConcurrencySum : null,
      inflightTotal,
      reserve,
      loginsLastHour,
      loginFailureRate,
      stickyBindings,
      rebindsLastHour,
      dataQuality: { ...CAPACITY_DATA_QUALITY },
    };
  }
}
