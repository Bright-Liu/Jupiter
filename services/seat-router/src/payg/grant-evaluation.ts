import { matchModelPattern } from '../callers/validation.js';

/**
 * PAYG 兜底授权判定（纯函数，不依赖数据库与网络）。
 *
 * 设计依据：openspec/changes/add-payg-fallback-guard/design.md §4.1（三重授权）与
 * §5.1（触发分类）。任何一条不满足都拒绝兜底，调用方保持「原失败终态」返回。
 *
 * 判定顺序（与 design §4.1 编号一致，先判全局后判局部，原因取首个不满足项）：
 * 1. 全局运行时开关 settings.enabled=true（settings 行缺失同 false 处理）。
 * 2. caller.fallbackEnabled=true。
 * 3. caller.allowedFallbackFamilies 包含 'official-api'（一期唯一家族，枚举正本
 *    FALLBACK_FAMILY_VALUES 在 @jupiter/contracts）。
 * 4. caller.fallbackPolicyId 非空且 policy 存在。
 * 5. policy.enabled=true。
 * 6. 请求模型命中 policy.allowedModels（复用 @jupiter/admission 的 matchModelPattern
 *    语义，经 callers/validation.js 的 re-export；空列表=拒绝全部）。
 * 7. 失败类别 triggerClass ∈ policy.triggerClasses。
 *
 * 词表裁量（实施定案）：settings 行缺失与 enabled=false 统一返回 'global_off'——
 * 两者对编排器是同一个处置（继续原失败终态），细分对指标与审计没有增量信息；
 * 词表保留的 'disabled' 专指部署期环境总闸 PAYG_FALLBACK_ENABLED=false，由编排器
 * 在装配期判断（wave 2 接线），不属于本函数的运行时判定，故本函数不会产出 'disabled'。
 *
 * fail closed：默认配置（无 settings 行、caller 全默认值）恒拒绝；本函数对缺失输入
 * 一律按「不授权」处理而不是抛错，让调用方总能得到明确的拒绝原因。
 */

/** 拒绝原因的有界词表（design §4.1 / tasks 3.4）。 */
export const PAYG_DECLINE_REASONS = [
  'disabled',
  'global_off',
  'caller_off',
  'family_denied',
  'policy_missing',
  'policy_disabled',
  'model_denied',
  'trigger_excluded',
] as const;

export type PaygDeclineReason = (typeof PAYG_DECLINE_REASONS)[number];

/** 兜底触发类别（design §5.1），与迁移 20261228000004 的 trigger_classes CHECK 同口径。 */
export type PaygTriggerClass = 'pool_exhausted' | 'upstream_429' | 'upstream_403' | 'upstream_timeout';

/** 一期兜底目标家族：官方 API（族一 A，design §1.3）。 */
const REQUIRED_FALLBACK_FAMILY = 'official-api';

/** 判定入参：settings/policy 传 null 表示「行缺失/未装配」，caller 传读到的授权三字段。 */
export interface FallbackGrantInput {
  /** 全局运行时设置快照；null=payg_settings 无行（按 disabled 处理）。 */
  settings: { enabled: boolean } | null;
  caller: {
    fallbackEnabled: boolean;
    allowedFallbackFamilies: readonly string[];
    fallbackPolicyId: string | null;
  };
  /** caller.fallbackPolicyId 指向的 policy；null=policy 不存在或未装配。 */
  policy: {
    enabled: boolean;
    allowedModels: readonly string[];
    triggerClasses: readonly string[];
  } | null;
  /** 请求的内部模型名（客户端原始模型串，不进任何指标/日志标签）。 */
  model: string;
  /** 失败类别（design §5.1 编排器入参）。 */
  triggerClass: PaygTriggerClass;
}

export type FallbackGrantResult = { allowed: true } | { allowed: false; reason: PaygDeclineReason };

/** 按三重授权链判定一次兜底是否放行；只做运行时判定，环境总闸与 kill switch 不在本函数。 */
export function evaluateFallbackGrant(input: FallbackGrantInput): FallbackGrantResult {
  // 1. 全局运行时开关：行缺失与 enabled=false 同判 global_off（见文件头词表裁量）。
  if (!input.settings || input.settings.enabled !== true) {
    return { allowed: false, reason: 'global_off' };
  }
  // 2. caller 显式授权开关。
  if (input.caller.fallbackEnabled !== true) {
    return { allowed: false, reason: 'caller_off' };
  }
  // 3. 家族授权：一期仅 official-api。
  if (!input.caller.allowedFallbackFamilies.includes(REQUIRED_FALLBACK_FAMILY)) {
    return { allowed: false, reason: 'family_denied' };
  }
  // 4. policy 绑定与存在性：绑定空（null/空串）或 policy 行不存在同判 policy_missing。
  if (
    input.caller.fallbackPolicyId === null ||
    input.caller.fallbackPolicyId.length === 0 ||
    !input.policy
  ) {
    return { allowed: false, reason: 'policy_missing' };
  }
  // 5. policy 启用中（停用即拒绝，与「停用 policy 不可被新授权引用」同口径）。
  if (input.policy.enabled !== true) {
    return { allowed: false, reason: 'policy_disabled' };
  }
  // 6. 模型 pattern：空 allowedModels=拒绝全部（matchModelPattern 的 fail closed 语义）。
  if (!matchModelPattern(input.model, input.policy.allowedModels)) {
    return { allowed: false, reason: 'model_denied' };
  }
  // 7. 触发类别：upstream_403 默认不在 policy.triggerClasses（条款类熔断默认不兜底）。
  if (!input.policy.triggerClasses.includes(input.triggerClass)) {
    return { allowed: false, reason: 'trigger_excluded' };
  }
  return { allowed: true };
}
