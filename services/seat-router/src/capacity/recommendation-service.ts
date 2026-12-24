import type { SchedulingBreakerProbe } from '../scheduling/candidate-selector.js';

import type { CapacityConfigRecord, CapacityMode } from './capacity-config-repository.js';
import { checkActiveTarget, type LimitCheck } from './capacity-limits.js';
import type { CapacitySnapshot } from './capacity-snapshot-service.js';

/**
 * 有序扩容建议算法（add-capacity-control tasks.md 2.2 / design D3）。
 *
 * 纯决策逻辑：不读数据源、不写事件，输入是 Task 2 快照 + Task 1 配置记录 +
 * 调用方提供的熔断/持续压力信号。D3 固定顺序实现为决策梯，命中即止——
 * 一次 recommend 至多产出一条建议（items 长度 ≤1），顺序即裁定。
 *
 * 顺序语义（brief 逐字梯子，每步命中即返回）：
 * 0. config=null 或 mode='off' → items=[]（D3：off 只展示指标不生成建议；
 *    配置未初始化按默认关闭处理，mode 回 'off'）。mode='auto' 与 manual 同梯子
 *    （auto 只是执行侧自动确认 active_target 调整，建议视图不清空）。
 * 1. 熔断闸：pool 或 channel2 任一熔断（探针或 ctx 任一信号命中）→ hold，
 *    stopConditions 含 'breaker_active'。熔断连「利用现有容量」都不建议：
 *    dispatch 本身被熔断挡住，此时建议派发自相矛盾（spec「上游故障期间停止扩容」）。
 * 2. 压力 = queueDepth>0。无压力 → items=[]（无扩容需求不产建议）。
 * 3. 步骤① dispatchable 余量足（>0）→ use_existing_capacity：优先派发，
 *    不激活新身份。此步不看停止条件——利用现有容量不是扩容，储备/登入状态无关。
 * 4. 停止条件闸（走到这里 = 需要扩容）：reserve=0 → 'reserve_insufficient'；
 *    loginFailureRate≥0.5 → 'login_failure_high'（null=无数据不命中）。
 *    任一命中 → hold（stopConditions 列出全部命中项）。闸挡在②③之前：
 *    储备不足时不转而建议加 Pod（spec「储备不足」场景逐字）。
 *    'upstream_error_surge' 是词汇表保留项：上游 5xx 类 dispatch_finished 1h 占比
 *    >50% 才命中，该统计输入本任务签名未接线（E7/故障处置事件统计），不产出。
 * 5. 步骤② activeTarget < slotCapacity.total（还有可激活空间）→ raise_active_target。
 *    步长 = min(scaleUpStepMax, maxActiveIdentities-activeTarget) 且 ≥1；clamp 到 1
 *    是给管理员的「顶格试探」，是否放行由 blockedBy 表达。
 *    blockedBy = [checkActiveTarget(activeTarget, activeTarget+step)]——目标通常
 *    落在上限内（步长已被上限差钳过，等号放行），仅当配置本身已越限
 *    （maxActiveIdentities ≤ activeTarget）时携带拒绝结果。
 * 6. 步骤③ activeTarget ≥ slotCapacity.total 且压力持续 → request_pod_scale
 *    （SRE 事件建议，本服务不直接扩容）。持续 = recentUnavailableLast5Min>0
 *    （路由层从 CapacityEventRepository 取 dispatch_unavailable 5min 计数）。
 * 7. activeTarget 已达槽位但压力未持续 → items=[]（观察窗口内再评估）。
 *
 * activeTarget 取值裁定：走 config.activeTarget（config=null 已在步骤 0 短路，
 * 它是调整动作的作用对象）；snapshot.activeTarget 是同一配置源的展示投影。
 */
export type CapacityRecommendationItem =
  | { action: 'use_existing_capacity'; reason: string }
  | { action: 'raise_active_target'; suggestedStep: number; reason: string; blockedBy: LimitCheck[] }
  | { action: 'request_pod_scale'; reason: string }
  | { action: 'hold'; reason: string; stopConditions: string[] };

/** 熔断与持续压力的调用方输入：最近 5 分钟 dispatch_unavailable 事件数由路由层取。 */
export interface RecommendationContext {
  poolBreaked: boolean;
  channel2Breaked: boolean;
}

/** recommend 的返回：模式回显、建议列表（至多一条）与生成时刻毫秒。 */
export interface CapacityRecommendation {
  mode: CapacityMode;
  items: CapacityRecommendationItem[];
  generatedAtMs: number;
}

/** 登入失败率的停止阈值（brief 逐字：loginFailureRate≥0.5 命中）。 */
const LOGIN_FAILURE_STOP_THRESHOLD = 0.5;

export class CapacityRecommendationService {
  private readonly breakers: SchedulingBreakerProbe;

  constructor(deps: { breakers: SchedulingBreakerProbe }) {
    this.breakers = deps.breakers;
  }

  /**
   * 按类头注释的决策梯产出一轮建议。ctx 缺省视为无调用方熔断信号；
   * recentUnavailableLast5Min 缺省 0（压力未持续，步骤③不命中）。
   */
  async recommend(
    snapshot: CapacitySnapshot,
    config: CapacityConfigRecord | null,
    ctx?: RecommendationContext,
    recentUnavailableLast5Min = 0
  ): Promise<CapacityRecommendation> {
    const generatedAtMs = Date.now();

    // 步骤 0：off 与未初始化配置都不生成建议（D3：off 只展示指标）。
    if (config === null || config.mode === 'off') {
      return { mode: 'off', items: [], generatedAtMs };
    }

    // 步骤 1：熔断闸。探针与 ctx 任一信号命中即停（停止条件宁可误停不可漏停）。
    const [probePoolBreaked, probeChannel2Breaked] = await Promise.all([
      this.breakers.isBreaked('pool'),
      this.breakers.isBreaked('channel:channel2'),
    ]);
    const breakerActive =
      probePoolBreaked ||
      probeChannel2Breaked ||
      (ctx?.poolBreaked ?? false) ||
      (ctx?.channel2Breaked ?? false);

    // 停止条件全量收集：hold 一次性列出全部命中项，告警不漏报。
    const stopConditions: string[] = [];
    if (breakerActive) {
      stopConditions.push('breaker_active');
    }
    if (snapshot.reserve === 0) {
      stopConditions.push('reserve_insufficient');
    }
    if (snapshot.loginFailureRate !== null && snapshot.loginFailureRate >= LOGIN_FAILURE_STOP_THRESHOLD) {
      stopConditions.push('login_failure_high');
    }

    if (breakerActive) {
      return {
        mode: config.mode,
        items: [
          {
            action: 'hold',
            reason: `熔断生效（${stopConditions.includes('breaker_active') ? 'pool/channel2 breaker active' : ''}），停止扩容并告警；命中条件：${stopConditions.join('、')}`,
            stopConditions,
          },
        ],
        generatedAtMs,
      };
    }

    // 步骤 2：压力判定。queueDepth=0 时无扩容需求，不产建议。
    if (snapshot.queueDepth <= 0) {
      return { mode: config.mode, items: [], generatedAtMs };
    }

    // 步骤①（D3-1）：现有身份还有可派并发 → 优先利用，不激活新身份。
    if (snapshot.dispatchableConcurrency > 0) {
      return {
        mode: config.mode,
        items: [
          {
            action: 'use_existing_capacity',
            reason: `排队深度 ${snapshot.queueDepth} 但可派并发余量 ${snapshot.dispatchableConcurrency} 充足：优先向现有身份派发，不激活新身份`,
          },
        ],
        generatedAtMs,
      };
    }

    // 停止条件闸（D3-4）：需要扩容但储备/登入异常 → hold，不建议任何扩容
    //（包括不转而建议加 Pod）。走到这里必然排队且可派并发耗尽。
    if (stopConditions.length > 0) {
      return {
        mode: config.mode,
        items: [
          {
            action: 'hold',
            reason: `排队深度 ${snapshot.queueDepth} 且可派并发耗尽，但停止条件命中（${stopConditions.join('、')}）：停止扩容并告警`,
            stopConditions,
          },
        ],
        generatedAtMs,
      };
    }

    // 步骤②（D3-2）：还有可激活空间 → 提高 active_target。
    if (config.activeTarget < snapshot.slotCapacity.total) {
      const suggestedStep = Math.max(
        1,
        Math.min(config.scaleUpStepMax, config.maxActiveIdentities - config.activeTarget)
      );
      const blockedBy: LimitCheck[] = [
        checkActiveTarget(config.activeTarget, config.activeTarget + suggestedStep, config),
      ];
      return {
        mode: config.mode,
        items: [
          {
            action: 'raise_active_target',
            suggestedStep,
            reason: `排队深度 ${snapshot.queueDepth} 且可派并发耗尽，active_target=${config.activeTarget} 未达槽位上限 ${snapshot.slotCapacity.total}：建议提高 active_target +${suggestedStep}`,
            blockedBy,
          },
        ],
        generatedAtMs,
      };
    }

    // 步骤③（D3-3）：active_target 顶到槽位上限且压力持续 → 建议增加 Pod。
    if (config.activeTarget >= snapshot.slotCapacity.total && recentUnavailableLast5Min > 0) {
      return {
        mode: config.mode,
        items: [
          {
            action: 'request_pod_scale',
            reason: `active_target=${config.activeTarget} 已达槽位上限 ${snapshot.slotCapacity.total} 且排队压力持续（最近 5 分钟 dispatch_unavailable ${recentUnavailableLast5Min} 次）：建议提交 Pod 扩容事件（SRE 处理，本服务不直接扩容）`,
          },
        ],
        generatedAtMs,
      };
    }

    // 已达槽位上限但压力未持续：观察窗口内再评估，本轮不建议。
    return { mode: config.mode, items: [], generatedAtMs };
  }
}
