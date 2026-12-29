import { STICKY_REBIND_METRIC_REASONS, type StickyRebindMetrics } from './scheduling-metrics.js';
import type { IdentityStateStore, StickyBinding } from './identity-state-store.js';
import type { SchedulingEventRepository } from './scheduling-event-repository.js';
import type { SchedulingSessionKey } from './session-resolver.js';

/**
 * 粘滞管理（tasks.md 2.1：会话粘滞的查询、绑定与重绑定记录）。
 *
 * 在组 1 的 IdentityStateStore 粘滞绑定原语（get/set/clearStickyBinding）之上补两件事：
 * - generation 语义：新绑定 generation=1；替换已有绑定时新 generation = 旧 binding.generation + 1。
 *   generation 是「该键第几代绑定」的计数，也是重绑定次数的推导来源（details.count = 新代次 - 1）。
 * - 重绑定审计：bind 替换已有绑定时 append 调度事件 kind=`sticky_rebind`，reason 记录原因
 *   （派发侧传「绑定身份被排除」的具体原因，如配额用完/冻结），beforeState/afterState 填
 *   重绑定前后 identityId，details.count 为第 N 次重绑定（= 新 generation - 1）。
 *   tasks.md 2.1 验收「身份用完后允许重建且记录重绑定原因」落在这一条。
 *
 * 键红线（沿用 session-resolver 纪律）：key 恒为 resolveSessionKey 产物
 * `{ callerId, sessionDigest }`，sessionDigest 已是服务端摘要；本模块不接触任何客户端可控原文。
 *
 * 原子性与一致性：Redis SET（整体覆盖）与 PG 事件 append 无法同事务，写入顺序取
 * 「先记事件、后写绑定」——append 失败时 bind 抛错且旧绑定保持原样，绝不出现
 * 「绑定已被替换但重绑定原因无据可查」的审计空洞；反向顺序会在 append 失败时留下
 * 已替换却无事件的绑定。事件先于绑定落库可能短暂描述一个未完成的替换，但 bind 抛错
 * 后调用方不会以新身份继续派发，语义可接受。
 *
 * 跨副本：绑定数据在共享 Redis（键 = 部署前缀 + contracts buildStickyKey），任何副本的
 * StickyManager 经自己的 store 连接读到的都是同一绑定；本模块不持有任何本地状态。
 */

/** 重绑定事件 kind（scheduling_events.kind 取值，测试与查询 API 按此过滤）。 */
export const STICKY_REBIND_EVENT_KIND = 'sticky_rebind';

/** bind 的调用上下文：reason 必填（重绑定审计必须可查原因），callerId 落事件行。 */
export interface BindOptions {
  reason: string;
  correlationId?: string;
  callerId: string;
}

/** 会话粘滞管理器：resolveBinding / touch / bind / clear 四个操作，键为 resolveSessionKey 产物。 */
export class StickyManager {
  private readonly store: IdentityStateStore;
  private readonly events: SchedulingEventRepository;
  private readonly metrics?: StickyRebindMetrics;

  constructor(deps: {
    store: IdentityStateStore;
    events: SchedulingEventRepository;
    /** 重绑定埋点（tasks 6.2），可缺省（undefined 时不发指标）。 */
    metrics?: StickyRebindMetrics;
  }) {
    this.store = deps.store;
    this.events = deps.events;
    this.metrics = deps.metrics;
  }

  /** 读当前粘滞绑定；无绑定（或脏数据、TTL 过期后被 Redis 回收）返回 null。 */
  async resolveBinding(key: SchedulingSessionKey): Promise<StickyBinding | null> {
    return this.store.getStickyBinding(key.callerId, key.sessionDigest);
  }

  /**
   * 命中续期（harden-dispatch-state-machine D4 / tasks.md 7.2）：对既有绑定键 PEXPIRE
   * 只延寿不改值。薄方法委托存储；不修改 binding 对象、不推进 generation、不记
   * sticky_rebind 事件；键不存在时存储层视为 no-op。
   */
  async touch(key: SchedulingSessionKey): Promise<void> {
    await this.store.renewStickyBinding(key.callerId, key.sessionDigest);
  }

  /**
   * 绑定（或重绑定）会话身份，返回写入后的新绑定。
   * 已有绑定被替换（重绑定）时先记 `sticky_rebind` 事件再覆盖写绑定（顺序理由见头注释）。
   *
   * 签名注记：brief 写作 `upstreamSessionId?, opts: {...}`，但 TS 禁止必选参数跟在可选参数后
   * （TS1016），故第三参落为 `string | null | undefined` 非可选形参——语义不变（无上游会话号
   * 传 null/undefined），调用面统一四参。
   */
  async bind(
    key: SchedulingSessionKey,
    identityId: string,
    upstreamSessionId: string | null | undefined,
    opts: BindOptions
  ): Promise<StickyBinding> {
    const existing = await this.store.getStickyBinding(key.callerId, key.sessionDigest);
    const binding: StickyBinding = {
      identityId,
      upstreamSessionId: upstreamSessionId ?? null,
      generation: existing === null ? 1 : existing.generation + 1,
      boundAtMs: Date.now(),
    };
    if (existing !== null) {
      await this.events.append({
        identityId,
        callerId: opts.callerId,
        kind: STICKY_REBIND_EVENT_KIND,
        reason: opts.reason,
        correlationId: opts.correlationId,
        beforeState: existing.identityId,
        afterState: identityId,
        details: { count: binding.generation - 1 },
      });
      // 重绑定指标（tasks 6.2）：reason 在白名单内才进指标（标签基数有界）；未知
      // reason 照记事件不进指标，词汇漂移由白名单单测钉住。
      if ((STICKY_REBIND_METRIC_REASONS as readonly string[]).includes(opts.reason)) {
        this.metrics?.incStickyRebind(opts.reason);
      }
    }
    await this.store.setStickyBinding(key.callerId, key.sessionDigest, binding);
    return binding;
  }

  /** 清除粘滞绑定（DEL 幂等：键不存在为 no-op）。 */
  async clear(key: SchedulingSessionKey): Promise<void> {
    await this.store.clearStickyBinding(key.callerId, key.sessionDigest);
  }
}
