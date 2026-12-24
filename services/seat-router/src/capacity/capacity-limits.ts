/**
 * 容量四硬上限校验（specs/capacity-control「硬上限与登入速率」）。
 *
 * 纯函数模块：零 IO、零依赖、确定性输出。不 import 本目录其他文件，
 * 配置用独立内联结构 CapacityLimitsConfig，后续任务的完整容量配置记录
 * 靠结构类型与之兼容。
 *
 * 边界语义（钉死）：
 * - 等号放行：值恰好等于上限是允许的，严格大于才拒。
 * - 下调不受上限约束：active_target 调整中 next < current 恒放行，
 *   即使 current 已越限，修正路径不能被锁死。
 * - limit=0 是试点保守初值：0 = 全禁，值 > 0 即拒；保持 0 不违规。
 */

/** 单项上限校验结果；拒绝时 code 指明触发的上限，reason 含上限名与数值。 */
export type LimitCheck =
  | { ok: true }
  | {
      ok: false;
      code: 'max_active_identities' | 'max_total_slots' | 'max_new_logins_per_hour' | 'max_identity_turnover';
      reason: string;
    };

/** 四硬上限的内联配置结构，与完整容量配置记录结构兼容。 */
export interface CapacityLimitsConfig {
  maxActiveIdentities: number;
  maxTotalSlots: number;
  maxNewLoginsPerHour: number;
  maxIdentityTurnoverPercent: number;
}

/**
 * 校验 active_target 调整目标值。
 *
 * 调用方传入当前值 current 与请求目标 next。下调（next < current）永不拒，
 * 即使 current 已越限；上调与原值维持按上限判定，next 严格大于上限才拒。
 */
export function checkActiveTarget(current: number, next: number, config: CapacityLimitsConfig): LimitCheck {
  if (next < current) {
    return { ok: true };
  }
  if (next > config.maxActiveIdentities) {
    return {
      ok: false,
      code: 'max_active_identities',
      reason: `active_target 目标值 ${next} 超过硬上限 max_active_identities=${config.maxActiveIdentities}（current=${current}）`,
    };
  }
  return { ok: true };
}

/** 校验槽位总数：严格大于 max_total_slots 才拒，等号放行。 */
export function checkSlotCapacity(totalSlots: number, config: CapacityLimitsConfig): LimitCheck {
  if (totalSlots > config.maxTotalSlots) {
    return {
      ok: false,
      code: 'max_total_slots',
      reason: `槽位总数 ${totalSlots} 超过硬上限 max_total_slots=${config.maxTotalSlots}`,
    };
  }
  return { ok: true };
}

/**
 * 校验最近一小时新登入数预算。
 *
 * 发起新登入的调用方以「这笔登入将达成的小时总数」传入；严格大于
 * max_new_logins_per_hour 才拒，等号放行（这笔登入是预算内最后一笔）。
 */
export function checkLoginBudget(loginsLastHour: number, config: CapacityLimitsConfig): LimitCheck {
  if (loginsLastHour > config.maxNewLoginsPerHour) {
    return {
      ok: false,
      code: 'max_new_logins_per_hour',
      reason: `最近一小时新登入数 ${loginsLastHour} 超过硬上限 max_new_logins_per_hour=${config.maxNewLoginsPerHour}`,
    };
  }
  return { ok: true };
}

/**
 * 校验最近一小时身份周转数。
 *
 * 拒绝条件：turnsLastHour > activeTarget × maxIdentityTurnoverPercent / 100。
 * activeTarget=0 时阈值为 0，仅 >0 拒，与公式一致。
 */
export function checkTurnover(turnsLastHour: number, activeTarget: number, config: CapacityLimitsConfig): LimitCheck {
  const threshold = (activeTarget * config.maxIdentityTurnoverPercent) / 100;
  if (turnsLastHour > threshold) {
    return {
      ok: false,
      code: 'max_identity_turnover',
      reason: `最近一小时身份周转数 ${turnsLastHour} 超过 max_identity_turnover 上限 ${threshold}（active_target=${activeTarget}、max_identity_turnover_percent=${config.maxIdentityTurnoverPercent}%）`,
    };
  }
  return { ok: true };
}
