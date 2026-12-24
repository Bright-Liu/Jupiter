import { AppError } from '../errors.js';

/**
 * 通道一日池容量视图的纯函数模块（add-capacity-control tasks.md 5.1 / design D6）。
 *
 * 通道一不占槽位：活跃身份下限按 `需求 D ÷ (daily_cap × 目标使用率 r)` 计算。
 * 本模块只做公式与输入校验，不读任何数据源；D、r 与 daily_cap 的来源和口径
 * 在 E8 校准前一律标注 estimate=true（估算展示，不是上游硬限制），且结果
 * 不得计入通道二的 slot_capacity（调用方按返回的 formula/inputs 原样展示）。
 */

/** 日池下限的输入三元组：日需求 D、单身份日容量上限、目标使用率。 */
export interface DailyPoolActiveFloorInput {
  /** 日需求 D：当日预计回合/任务数，整数 ≥0。 */
  demand: number;
  /** daily_cap：单身份单日可承接量上限，整数 ≥1（防除零）。 */
  dailyCap: number;
  /** 目标使用率 r：开区间 (0,1]，1 表示用满。 */
  targetRatio: number;
}

/** 日池下限的计算结果：下限值、公式字面量、估算标注与输入回显（展示来源用）。 */
export interface DailyPoolActiveFloorResult {
  /** ceil(D ÷ (daily_cap × r))；demand=0 时为 0。 */
  activeFloor: number;
  /** 公式字面量（brief 逐字），调用方原样展示。 */
  formula: 'D ÷ (daily_cap × r)';
  /** E8 校准前恒为 true：结果是估算，不是上游硬限制。 */
  estimate: true;
  /** 输入原样回显，供页面和 API 标注计算来源。 */
  inputs: DailyPoolActiveFloorInput;
}

/** 校验整数且不低于 min；不满足抛 invalid_daily_pool_params（400）。 */
function requireInt(name: string, value: unknown, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new AppError(
      `invalid_daily_pool_params: ${name} 必须为 ≥${min} 的整数，收到 ${String(value)}`,
      { code: 'invalid_daily_pool_params', statusCode: 400 }
    );
  }
  return value;
}

/**
 * 计算通道一活跃身份下限：activeFloor = ceil(D ÷ (daily_cap × r))。
 *
 * 输入校验失败抛 AppError code='invalid_daily_pool_params' statusCode=400
 * （带外码显式给 statusCode，约定同 SchedulingInputError）。demand 校验在
 * dailyCap/targetRatio 之前：报错信息固定指向第一个不合法的参数。
 */
export function computeDailyPoolActiveFloor(input: DailyPoolActiveFloorInput): DailyPoolActiveFloorResult {
  const demand = requireInt('demand', input.demand, 0);
  const dailyCap = requireInt('dailyCap', input.dailyCap, 1);
  // targetRatio 是实数比例，不做整数校验：NaN/Infinity 在比较中天然不落 (0,1]。
  if (
    typeof input.targetRatio !== 'number' ||
    !(input.targetRatio > 0) ||
    !(input.targetRatio <= 1)
  ) {
    throw new AppError(
      `invalid_daily_pool_params: targetRatio 必须在开区间 (0,1] 内，收到 ${String(input.targetRatio)}`,
      { code: 'invalid_daily_pool_params', statusCode: 400 }
    );
  }

  const activeFloor = Math.ceil(demand / (dailyCap * input.targetRatio));
  return {
    activeFloor,
    formula: 'D ÷ (daily_cap × r)',
    estimate: true,
    inputs: { demand, dailyCap, targetRatio: input.targetRatio },
  };
}
