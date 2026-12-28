import { type CandidateSelectInput, type CandidateSelectOutput } from '../scheduling/candidate-selector.js';

/**
 * 排空候选过滤包装器（add-capacity-control brief Task 5 / tasks.md 3.1 的选择侧半边）。
 *
 * 职责：包住既有 CandidateSelector（结构兼容其 select 签名），在内层过滤结果之上追加
 * 「排空中身份不接新会话」的最后一道闸——inner.select 之后把 draining 身份从 candidates
 * 滤除，并逐个追加为 excluded（reason='draining'）。派发接线时用它替换装配
 * （构造入参 inner 传原 CandidateSelector），调度侧文件零改动。
 *
 * reason 词汇裁定（brief 逐字）：'draining' 是 capacity 自有词汇，表达「排空任务进行中」，
 * 不进入调度侧的 CANDIDATE_EXCLUSION_REASONS 词汇表——两个词汇表各自演进，互不污染。
 *
 * draining 名单的来源由依赖方注入（drainingIdentityIds()），本模块不直接读 drains 表：
 * 名单口径（scope='identity' 且 status='draining' 的 targetId 集合）属装配层决策，
 * Task 6 接线时用 CapacityDrainRepository.list() 派生。
 */

/** 排空排除 reason（capacity 自有词汇，不入 CANDIDATE_EXCLUSION_REASONS）。 */
export const DRAIN_EXCLUSION_REASON = 'draining';

/** 内层候选选择器的最小结构面（CandidateSelector.select 满足）。 */
export interface InnerCandidateSelector {
  select(input: CandidateSelectInput): Promise<CandidateSelectOutput>;
}

/**
 * 排除计数 sink 的最小面（complete-capacity-runtime D4.5）：每次 select 实际移除 N>0 个
 * 候选时调用一次，CapacityMetrics.recordExcluded 满足；未注入时行为与无 sink 完全一致。
 */
export interface DrainExclusionMetricsSink {
  recordExcluded(count: number): void;
}

export interface DrainExclusionSelectorDeps {
  /** 被包装的内层选择器（先执行常规过滤，再叠加排空排除）。 */
  inner: InnerCandidateSelector;
  /** 排空中身份集合的读取口（每次 select 调一次）；集合内的身份一律不进候选。 */
  drainingIdentityIds(): Promise<ReadonlySet<string>>;
  /** 可选排除计数 sink（jupiter_drain_excluded_total 的数据源）；缺省不计数。 */
  metrics?: DrainExclusionMetricsSink;
}

/**
 * 排空候选过滤器。输出契约与 CandidateSelector 一致：candidates/excluded 均保持内层
 * 顺序（内层按 identityId 字典序产出，滤除与追加都不打乱既有相对次序）。
 */
export class DrainExclusionSelector {
  private readonly inner: InnerCandidateSelector;
  private readonly drainingIdentityIds: () => Promise<ReadonlySet<string>>;
  private readonly metrics?: DrainExclusionMetricsSink;

  constructor(deps: DrainExclusionSelectorDeps) {
    this.inner = deps.inner;
    this.drainingIdentityIds = deps.drainingIdentityIds;
    this.metrics = deps.metrics;
  }

  /** 内层过滤后叠加排空排除：draining 身份移出 candidates 并追加进 excluded。 */
  async select(input: CandidateSelectInput): Promise<CandidateSelectOutput> {
    const result = await this.inner.select(input);
    const draining = await this.drainingIdentityIds();
    const candidates = result.candidates.filter((record) => !draining.has(record.identityId));
    if (candidates.length === result.candidates.length) return result;
    this.metrics?.recordExcluded(result.candidates.length - candidates.length);
    // 追加顺序跟随 candidates 的既有次序（内层字典序），被移除者彼此仍有序。
    const excluded = [...result.excluded];
    for (const record of result.candidates) {
      if (draining.has(record.identityId)) {
        excluded.push({ identityId: record.identityId, reason: DRAIN_EXCLUSION_REASON });
      }
    }
    return { candidates, excluded };
  }
}
