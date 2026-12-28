import type { PoolIdentityRecord } from './identity-repository.js';
import type { IdentityStateEntry, Rate429Snapshot } from './identity-state-store.js';

/**
 * 候选过滤（tasks.md 2.2 的选择侧）。
 *
 * 职责（spec「候选过滤与原子占用」的排除半边）：给定请求模型，把身份池切成
 * 可派发候选（candidates）与被排除名单（excluded，含逐身份 reason）。原子占用
 * （并发名额的占用/释放）不在这里，由身份并发占用模块承担。
 *
 * 过滤规则与判定顺序（逐条对应 brief；同一次判定首个命中的规则决定 reason，
 * 规则先后即归因优先级）：
 * 1. 整池熔断 active → 全部身份 excluded（reason=pool_breaked）；
 *    通道熔断 active → 该通道身份 excluded（reason=channel_breaked）。熔断是全局闸，
 *    排在逐身份规则之前：熔断期间 reason 统一归因熔断，运维一眼看出全排除的根因。
 * 2. excludeIdentityId 命中 → excluded（reason=excluded_by_request）：请求级否决位，
 *   供粘滞重建等场景把刚失败的身份踢出本轮候选。
 * 3. PG 字段类：enabled=false → disabled；tosFrozen → tos_frozen。
 * 4. Redis 七态：state=frozen → state_frozen；state=cooldown → state_cooldown。
 * 5. PG 冷却与配额：cooldownUntil > now → cooldown；quotaExhausted → quota_exhausted。
 * 6. 限速：rate429 冷却未到期（cooldownUntilMs > now）→ rate_limited。状态位
 *    state=rate_limited 不再单独构成排除理由（harden-dispatch-state-machine D1：
 *    冷却截止时刻是唯一活跃判据，到期后状态位即使尚未被对账迁回也不再锁死身份，
 *    占用成功的 CAS busy 会自然覆盖陈旧状态）。
 * 7. 模型不匹配：请求模型不在 allowedModels → model_mismatch。
 * 8. 并发满：countInflight >= maxConcurrency → concurrency_full（等号即满，不允许超额）。
 * 9. Pod 不健康：state.pod 非 null 且不在 healthyPods() → pod_unhealthy。
 *    healthyPods 返回 null（探针失败）或空集合（心跳未建立/探针降级）时跳过本条
 *    （fail-open，harden-dispatch-state-machine D2：健康集合不可判定不得批量误排）。
 * 10. 模型封锁：scheduling_model_blocks 该模型未到期 → model_blocked。
 *
 * 排序：本期无策略打分（组 5 范围），candidates 与 excluded 都按 identityId 字典序，
 * 不依赖 IdentityRepository.list() 自身的 ORDER BY（选择侧自己排，上游换实现不失序）。
 *
 * 注入的最小接口（实现由 403 处置/熔断任务提供，本模块只定义形状，便于单测与接线）：
 * - breakers.isBreaked(scope)：scope 取值 'pool'（整池熔断）与 'channel:channel2'
 *   （条款类通道冻结冻结的是 channel2，设计文档 §403 四分类）。channel1 目前没有
 *   可查询的熔断 scope，接口扩宽时这里按 `channel:${channel}` 逐通道接入。
 * - modelBlocks.hasActiveBlock(identityId, model, nowMs)：模型封锁的活跃判定
 *   （PG scheduling_model_blocks 的 until > now 语义），到期比较由实现侧完成。
 *
 * 时间语义：nowMs 缺省 Date.now()，显式传参以便测试固定时间；PG cooldownUntil 与
 * rate429 cooldownUntilMs 都用严格大于比较，等于 now 视为已到期（冷却边界即放行）。
 * 规则 6 的限速恢复沿用同一边界：截止等于 now 即放行，状态位不单独造成死锁。
 *
 * 每个身份至多 4 次上游读（getState/getRate429/countInflight/hasActiveBlock），规则
 * 短路：命中前面的规则就不再读后面的数据源。熔断与健康 Pod 集合每次 select 只读一次。
 */

/** 排除 reason 词汇表：一个过滤规则一个取值，与 brief 过滤规则一一对应。 */
export const CANDIDATE_EXCLUSION_REASONS = {
  /** 整池熔断 active。 */
  poolBreaked: 'pool_breaked',
  /** 通道熔断 active（当前仅 channel2 有熔断 scope）。 */
  channelBreaked: 'channel_breaked',
  /** 请求级否决：input.excludeIdentityId 命中。 */
  excludedByRequest: 'excluded_by_request',
  /** PG enabled=false。 */
  disabled: 'disabled',
  /** PG tosFrozen=true（条款冻结标记）。 */
  tosFrozen: 'tos_frozen',
  /** Redis state=frozen。 */
  stateFrozen: 'state_frozen',
  /** Redis state=cooldown。 */
  stateCooldown: 'state_cooldown',
  /** PG cooldownUntil > now。 */
  cooldown: 'cooldown',
  /** PG quotaExhausted=true。 */
  quotaExhausted: 'quota_exhausted',
  /** rate429 冷却未到期（cooldownUntilMs > now；冷却截止是限速态唯一活跃判据，见规则 6）。 */
  rateLimited: 'rate_limited',
  /** 请求模型不在 allowedModels。 */
  modelMismatch: 'model_mismatch',
  /** 存活并发租约数 >= maxConcurrency。 */
  concurrencyFull: 'concurrency_full',
  /** 身份所在 Pod 不在健康 Pod 集合。 */
  podUnhealthy: 'pod_unhealthy',
  /** scheduling_model_blocks 对该模型的封锁未到期。 */
  modelBlocked: 'model_blocked',
} as const;

/** 整池/通道熔断的最小读取接口（实现：SchedulingBreakerStore，PG scheduling_breakers）。 */
export interface SchedulingBreakerProbe {
  isBreaked(scope: 'pool' | 'channel:channel2'): Promise<boolean>;
}

/** 模型封锁的最小读取接口（实现：PG scheduling_model_blocks 查询）。 */
export interface SchedulingModelBlockProbe {
  hasActiveBlock(identityId: string, model: string, nowMs: number): Promise<boolean>;
}

/** 身份库存的最小读取面（IdentityRepository 满足）。 */
export interface CandidateIdentitySource {
  list(): Promise<PoolIdentityRecord[]>;
}

/** Redis 身份状态的最小读取面（IdentityStateStore 满足）。 */
export interface CandidateStateSource {
  getState(identityId: string): Promise<IdentityStateEntry | null>;
  countInflight(identityId: string, nowMs: number): Promise<number>;
  getRate429(identityId: string, nowMs: number): Promise<Rate429Snapshot>;
}

/** select 的输入：请求模型、请求级否决位与基准时间。 */
export interface CandidateSelectInput {
  model: string;
  /** 本轮必须排除的身份（如刚失败待重建粘滞的身份）；缺省不否决任何身份。 */
  excludeIdentityId?: string;
  /** 基准时间（毫秒）；缺省 Date.now()。所有到期比较都用它。 */
  nowMs?: number;
}

/** 一条排除记录：被排除的身份与命中的规则（reason 词汇表见 CANDIDATE_EXCLUSION_REASONS）。 */
export interface CandidateExclusion {
  identityId: string;
  reason: string;
}

/** select 的输出：按 identityId 字典序的候选与排除名单。 */
export interface CandidateSelectOutput {
  candidates: PoolIdentityRecord[];
  excluded: CandidateExclusion[];
}

/** select 内部的一次判定环境：全局判定结果读一次，逐身份复用。 */
interface SelectEnvironment {
  poolBreaked: boolean;
  channel2Breaked: boolean;
  /** 健康 Pod 集合；null = 探针失败不可判定（规则 9 跳过，fail-open）。 */
  healthyPods: ReadonlySet<string> | null;
}

/** 身份记录按 identityId 字典序（码元序，不用 localeCompare，排序稳定且无本地化差异）。 */
function byIdentityId(a: PoolIdentityRecord, b: PoolIdentityRecord): number {
  if (a.identityId < b.identityId) return -1;
  if (a.identityId > b.identityId) return 1;
  return 0;
}

/**
 * 候选过滤器。全部依赖注入：PG 身份库存、Redis 状态、熔断读取、模型封锁读取与
 * 健康 Pod 集合；本模块不建连接、不写任何状态。
 */
export class CandidateSelector {
  private readonly identities: CandidateIdentitySource;
  private readonly store: CandidateStateSource;
  private readonly breakers: SchedulingBreakerProbe;
  private readonly modelBlocks: SchedulingModelBlockProbe;
  private readonly healthyPods: () => Promise<ReadonlySet<string> | null>;

  constructor(deps: {
    identities: CandidateIdentitySource;
    store: CandidateStateSource;
    breakers: SchedulingBreakerProbe;
    modelBlocks: SchedulingModelBlockProbe;
    /**
     * 健康 Pod 集合的读取口（每次 select 调一次）。返回 null 表示集合不可判定
     * （探针失败/心跳未建立），规则 9 跳过不排除；非 null 时集合之外的 Pod 视为不健康。
     */
    healthyPods: () => Promise<ReadonlySet<string> | null>;
  }) {
    this.identities = deps.identities;
    this.store = deps.store;
    this.breakers = deps.breakers;
    this.modelBlocks = deps.modelBlocks;
    this.healthyPods = deps.healthyPods;
  }

  /**
   * 对整个身份池做一次候选过滤：返回保留候选（identityId 字典序）与逐身份排除名单。
   * 身份在 PG 缺 Redis 状态（getState 返回 null）视为状态健康：第四、六、九条规则跳过，
   * 只剩 PG 字段与其他规则生效（储备态身份本就常无 Redis 状态，不应被状态读缺席误杀）。
   */
  async select(input: CandidateSelectInput): Promise<CandidateSelectOutput> {
    const nowMs = input.nowMs ?? Date.now();
    const records = (await this.identities.list()).slice().sort(byIdentityId);
    const [poolBreaked, channel2Breaked, healthyPods] = await Promise.all([
      this.breakers.isBreaked('pool'),
      this.breakers.isBreaked('channel:channel2'),
      this.healthyPods(),
    ]);
    const environment: SelectEnvironment = { poolBreaked, channel2Breaked, healthyPods };

    const candidates: PoolIdentityRecord[] = [];
    const excluded: CandidateExclusion[] = [];
    for (const record of records) {
      const reason = await this.firstExclusionReason(record, input.model, nowMs, environment, input);
      if (reason === null) {
        candidates.push(record);
      } else {
        excluded.push({ identityId: record.identityId, reason });
      }
    }
    // records 已按字典序遍历，candidates 与 excluded 天然有序，无需再排。
    return { candidates, excluded };
  }

  /**
   * 逐条过过滤规则，返回首个命中的 reason；全部未命中返回 null（保留为候选）。
   * 规则顺序即文件头注释的顺序，短路与读取一一对应：命中即返回，不再读后续数据源。
   */
  private async firstExclusionReason(
    record: PoolIdentityRecord,
    model: string,
    nowMs: number,
    environment: SelectEnvironment,
    input: CandidateSelectInput
  ): Promise<string | null> {
    // 熔断是全局闸：整池熔断排除一切；通道熔断只排除该通道身份（channel1 无 scope，跳过）。
    if (environment.poolBreaked) return CANDIDATE_EXCLUSION_REASONS.poolBreaked;
    if (environment.channel2Breaked && record.channel === 'channel2') {
      return CANDIDATE_EXCLUSION_REASONS.channelBreaked;
    }
    // 请求级否决位：粘滞重建等场景点名排除的身份，即使全健康也不进候选。
    if (input.excludeIdentityId !== undefined && record.identityId === input.excludeIdentityId) {
      return CANDIDATE_EXCLUSION_REASONS.excludedByRequest;
    }

    // PG 字段类：管理停用与条款冻结标记。
    if (!record.enabled) return CANDIDATE_EXCLUSION_REASONS.disabled;
    if (record.tosFrozen) return CANDIDATE_EXCLUSION_REASONS.tosFrozen;

    // Redis 七态：冻结与冷却中直接排除（状态为 null 视为状态健康，跳过状态类规则）。
    const state = await this.store.getState(record.identityId);
    if (state?.state === 'frozen') return CANDIDATE_EXCLUSION_REASONS.stateFrozen;
    if (state?.state === 'cooldown') return CANDIDATE_EXCLUSION_REASONS.stateCooldown;

    // PG 冷却截止与配额：冷却按严格大于判定，等于 now 已到期放行。
    if (record.cooldownUntil !== null && record.cooldownUntil.getTime() > nowMs) {
      return CANDIDATE_EXCLUSION_REASONS.cooldown;
    }
    if (record.quotaExhausted) return CANDIDATE_EXCLUSION_REASONS.quotaExhausted;

    // 限速（harden-dispatch-state-machine D1）：冷却截止是唯一活跃判据。
    // 状态位 state=rate_limited 不再单独排除——到期后第一次 select 即放行，
    // 后续占用成功的 CAS busy 覆盖陈旧状态；状态位迁回归对账 rate_limit_recovered。
    const rate429 = await this.store.getRate429(record.identityId, nowMs);
    if (rate429.cooldownUntilMs !== null && rate429.cooldownUntilMs > nowMs) {
      return CANDIDATE_EXCLUSION_REASONS.rateLimited;
    }

    // 模型不匹配：不支持的模型即使其他维度全健康也不能接单。
    if (!record.allowedModels.includes(model)) return CANDIDATE_EXCLUSION_REASONS.modelMismatch;

    // 并发满：存活租约数达到上限（等号即满），超额占用绝不允许。
    const inflight = await this.store.countInflight(record.identityId, nowMs);
    if (inflight >= record.maxConcurrency) return CANDIDATE_EXCLUSION_REASONS.concurrencyFull;

    // Pod 不健康：有 Pod 归属但不在健康集合（无状态或无 Pod 归属的身份跳过本条）。
    // fail-open（design D2）：健康集合为 null（探针失败）或空集合（心跳未建立/降级）
    // 时跳过本条，绝不按空集合处理——那会把全部带 Pod 归属的身份批量误排。
    if (
      environment.healthyPods !== null &&
      environment.healthyPods.size > 0 &&
      state !== null &&
      state.pod !== null &&
      !environment.healthyPods.has(state.pod)
    ) {
      return CANDIDATE_EXCLUSION_REASONS.podUnhealthy;
    }

    // 模型封锁：该身份对该模型的封锁未到期（到期比较在实现侧用 nowMs 完成）。
    if (await this.modelBlocks.hasActiveBlock(record.identityId, model, nowMs)) {
      return CANDIDATE_EXCLUSION_REASONS.modelBlocked;
    }
    return null;
  }
}
