/**
 * 聚合维度推导（tasks 3.1 的纯函数部分）。
 *
 * 账种（ledger_kind）与窗口起点（window_start）是 identity_usage_daily /
 * identity_usage_weekly 两张聚合表的分组维度。台账事件 schema 没有账种字段，
 * 本 change 按通道推导：channel1（Assistant 查询池）→ daily（日池）、
 * channel2（agy 周池）→ weekly。functional（功能账）是聚合表的保留维度，
 * 写入路径暂不产出，待生图/视频口径有契约字段时扩展（见 verification-report）。
 *
 * 窗口一律按 UTC 截断：daily 截到当日零点，weekly 截到本周一零点。
 * 官方窗口重置时刻的时区语义由快照侧（window_reset_at）另行保存。
 */

export type LedgerKind = 'daily' | 'weekly' | 'functional';

/** 按通道推导账种；model 参数为将来按模型扩展功能账预留，当前不参与推导。 */
export function deriveLedgerKind(channel: 'channel1' | 'channel2', model: string): LedgerKind {
  void model;
  return channel === 'channel1' ? 'daily' : 'weekly';
}

/** 账种对应的窗口起点：daily 当日零点、weekly 本周一零点（UTC）。 */
export function windowStartFor(kind: Extract<LedgerKind, 'daily' | 'weekly'>, at: Date): Date {
  const dayStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  if (kind === 'daily') return dayStart;
  // getUTCDay(): 0=周日 … 6=周六；换算成距周一的天数后回退。
  const daysSinceMonday = (dayStart.getUTCDay() + 6) % 7;
  dayStart.setUTCDate(dayStart.getUTCDate() - daysSinceMonday);
  return dayStart;
}
