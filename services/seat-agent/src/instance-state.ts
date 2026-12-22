/**
 * seat-agent 实例七态状态机（tasks.md 3.3 / spec「seat-agent 生命周期」/ design D5）。
 *
 * 七态语义（pod 本地实例状态，区别于 contracts 的坐席池七态 IdentityState）：
 * - starting：agy-shell 拉起中（含按配置的崩溃重启重新拉起）；
 * - ready：进程就绪，可接回合；
 * - busy：有在途回合（activeRounds > 0，由 markBusy/markIdle 计数驱动，Task 10 接线）；
 * - idle：超过空闲阈值被 reaper 标记为回收候选；
 * - unhealthy：进程意外退出或启动失败，不可派单；
 * - draining：排空中，不接新回合，等在途回合结束；
 * - stopped：终态，进程资源已释放。
 *
 * 转换合法性集中在一处 canTransition(from, to)（简报要求）；非法转换经 transition()
 * 抛 IllegalTransitionError。合法表（简报 a 逐字 + 两条 stop 边）：
 * - starting→ready | unhealthy | stopped
 * - ready↔busy、ready→idle
 * - busy→draining（busy 无直停边，必须先排空，spec「优雅排空」）
 * - draining→stopped（D5：在途清空后不回 ready，排空后只能 stopped）
 * - 任意非终态→unhealthy（进程退出）
 * - unhealthy→stopped | starting（按配置重启）
 * - stop 边 ready→stopped、idle→stopped：简报自身接口的必然要求——reaper 对 idle
 *   实例「执行 stop → state stopped」，spec「强制停止接口」对非 busy 活实例生效。
 */

/** pod 本地实例七态。 */
export const INSTANCE_STATE_VALUES = [
  'starting',
  'ready',
  'busy',
  'idle',
  'unhealthy',
  'draining',
  'stopped',
] as const;
export type InstanceState = (typeof INSTANCE_STATE_VALUES)[number];

/**
 * 合法转换表：键为源态，值为允许的目标态集合。
 * 终态 stopped 无出边；自转换一律非法（状态推进由事件驱动，不接受自环）。
 */
const LEGAL_TRANSITIONS: Readonly<Record<InstanceState, readonly InstanceState[]>> = {
  starting: ['ready', 'unhealthy', 'stopped'],
  ready: ['busy', 'idle', 'unhealthy', 'stopped'],
  busy: ['ready', 'draining', 'unhealthy'],
  idle: ['unhealthy', 'stopped'],
  unhealthy: ['stopped', 'starting'],
  draining: ['stopped', 'unhealthy'],
  stopped: [],
};

/** 判断 from→to 是否合法；全部转换判定集中在此一处。 */
export function canTransition(from: InstanceState, to: InstanceState): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

/** 非法状态转换。from/to 原样携带，供日志与测试断言。 */
export class IllegalTransitionError extends Error {
  readonly from: InstanceState;
  readonly to: InstanceState;

  constructor(from: InstanceState, to: InstanceState) {
    super(`实例状态非法转换：${from} → ${to}`);
    this.name = 'IllegalTransitionError';
    this.from = from;
    this.to = to;
  }
}

/** 校验并执行转换：合法返回目标态，非法抛 IllegalTransitionError。 */
export function transition(from: InstanceState, to: InstanceState): InstanceState {
  if (!canTransition(from, to)) {
    throw new IllegalTransitionError(from, to);
  }
  return to;
}
