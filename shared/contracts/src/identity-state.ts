/**
 * 坐席身份七态枚举（跨服务契约）。
 *
 * 来源（design.md D3）：生产设计篇 §6.2「池身份状态机」。
 * 七态：储备、冷、暖空闲、忙、限速冷却、冷却中、冻结。
 * 储备、冷却中、冻结不占 Pod 槽位；冷、暖空闲、忙、限速冷却占槽位。
 * 状态迁移本身（状态机边）归 add-seat-pool-scheduling，本契约只冻结状态取值集合。
 *
 * 消费方：seat-router 会话缓存（状态权威副本）、台账事件、管理控制台展示、
 * 指标 jupiter_identity_state_count 的 state 标签（src/metrics.ts）。
 */

import { z } from 'zod';

/**
 * 身份状态取值（snake_case 英文值）：
 * - `reserve` 储备：已登记未登入
 * - `cold` 冷：已登入无 agy 进程
 * - `warm_idle` 暖空闲：进程在，无回合
 * - `busy` 忙：有回合进行中
 * - `rate_limited` 限速冷却：429 后不派单
 * - `cooldown` 冷却中：已退出，等冷却截止
 * - `frozen` 冻结：条款 403、停用或管理员锁定
 */
export const IDENTITY_STATE_VALUES = [
  'reserve',
  'cold',
  'warm_idle',
  'busy',
  'rate_limited',
  'cooldown',
  'frozen',
] as const;
export type IdentityState = (typeof IDENTITY_STATE_VALUES)[number];

/** 身份状态校验：未知值不通过（spec「状态枚举封闭」场景）。 */
export const identityStateSchema = z.enum(IDENTITY_STATE_VALUES);

/** 七态的中文展示名，控制台与台账直接引用，禁止各处自译。 */
export const IDENTITY_STATE_LABELS: Readonly<Record<IdentityState, string>> = {
  reserve: '储备',
  cold: '冷',
  warm_idle: '暖空闲',
  busy: '忙',
  rate_limited: '限速冷却',
  cooldown: '冷却中',
  frozen: '冻结',
};

/** 占用 Pod 槽位的四个状态。 */
export const SLOT_OCCUPYING_STATES: readonly IdentityState[] = ['cold', 'warm_idle', 'busy', 'rate_limited'];

/** 不占 Pod 槽位的三个状态。 */
export const NON_SLOT_STATES: readonly IdentityState[] = ['reserve', 'cooldown', 'frozen'];

/** 判断状态是否占用槽位。 */
export function occupiesSlot(state: IdentityState): boolean {
  return (SLOT_OCCUPYING_STATES as readonly string[]).includes(state);
}
