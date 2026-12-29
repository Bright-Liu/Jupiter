import { parseIdentityKey, type IdentityState } from '@jupiter/contracts';
import type { Redis } from 'ioredis';

import type { IdentityRepository, PoolIdentityRecord } from './identity-repository.js';
import type { PolicyRepository } from './policy-repository.js';
import { type IdentityStateEntry, IdentityStateStore, SCHEDULING_KEY_PREFIX } from './identity-state-store.js';
import type { DispatchReliabilityMetrics } from './reliability-metrics.js';
import type { IdentityCooldownMetrics } from './scheduling-metrics.js';

/**
 * 调度状态恢复与对账（tasks.md 1.3）：PG 持久标记是权威，Redis 短期状态是可重建的运行态。
 * 服务重启后由此模块把 PG 里驻留的持久标记（enabled/tos_frozen/cooldown_until/quota_exhausted）
 * 重建到 Redis 七态键上，并回收身份删除后残留的幽灵占用键。
 *
 * 恢复规则（每条身份按此优先级判定，命中即止）：
 * 1. `enabled=false` 或 `tosFrozen=true` → 强制写 Redis `frozen`（pod=null）。PG 是持久权威，
 *    无条件覆盖任何 Redis 现值——重启前的 busy/warm_idle 残留不构成例外。
 * 2. `cooldownUntil` 在未来（> nowMs）或 `quotaExhausted=true` → 强制写 `cooldown`（pod=null），
 *    同样无条件覆盖。规则 1 优先于本条：一条身份同时满足多个标记时只落 frozen。
 * 3. 都不满足（正常身份）：Redis 已有状态 → 保留不动（运行态以 Redis 为权威，不回写不覆盖）；
 *    Redis 无状态 → 播种 `reserve`（pod=null）。播种用 store 的 CAS（expectGeneration=0，
 *    「键不存在视为代次 0」的初始写入路径）：读到无状态与写入之间若有并发方先写了状态，
 *    CAS 落空即放弃播种——那已是「Redis 已有状态」的情形，运行态归 Redis 权威。
 *
 * 强制写与计数的语义：
 * - 规则 1/2 的强制写是幂等覆盖（Redis 现值即使是同状态也重写）：restoredFrozen/restoredCooldown
 *   计「本次处理落入该分支的身份数」，不是「Redis 值发生变化的次数」——报告反映 PG 持久
 *   标记的规模，与强制写的幂等性正交。
 * - 写入的代次在 Redis 现值之上单调 +1（无现值为 1）：代次锚只增不减，重启不回退代次，
 *   运行期 CAS 以读到的现值为锚继续推进。updatedAtMs 统一取本次恢复的 nowMs。
 * - 强制写与代次读取之间存在窗口：并发方恰在窗口内推进代次时，本模块的重置写会把代次
 *   落回较旧值。可接受——强制写本身就是权威接管，运行期 CAS 失败后会重读现值自愈。
 *
 * 孤儿清理（仅 reconcile；键扫描方式）：
 * - SCAN `seat:sched:*`（MATCH 模式分批遍历），剥掉部署层前缀 SCHEDULING_KEY_PREFIX 后交给
 *   contracts 的 parseIdentityKey 正本解析：只有能归因到身份的 state/inflight/rate429 键参与
 *   清理判定；sticky 键（按 caller 维度，不属身份）与结构非法、无法归因的键一律跳过——
 *   绝不删除解析不出来的键，误删面收敛为零。
 * - 键归因出的 identityId 不在 PG 身份清单里 → 该身份的现存键（含部分残留，如只有 state
 *   没有 inflight）一次性 DEL；removedOrphans 计「被清理的孤儿身份数」（三键齐全时即 1），
 *   不是键数。防身份下线后残留幽灵并发占用，真实身份的键不受影响。
 *
 * checkedPolicy 语义（简报未钉死，此处裁定）：策略是 PG 读型配置，不进状态键，恢复只验证
 * 「global 策略行可读」——checkedPolicy = policy.get() 非 null。false 仅表示策略从未初始化
 * （scheduling_policy 表为空），调用方可据此告警「策略未配置」；get() 抛错（PG 不可达等
 * 环境故障）原样向上传播，不折叠成 false——环境故障不该被吞成一个布尔值。
 *
 * 构造依赖与简报的偏差说明：简报签名只列 identities/policy/store 三个依赖，但孤儿清理
 * 需要 SCAN 与 DEL，IdentityStateStore 不暴露原始键扫描/删除（其文件属禁改清单），
 * 故追加必填第 4 项 `redis`（最小面 `Pick<Redis, 'scan' | 'del'>`）。该句柄只做 SCAN/DEL，
 * 不写任何状态；装配时给 reconciler 一条独立于 store 专属连接的 Redis 连接即可
 * （「一个 store 实例独占一条连接」的约定不受影响）。
 *
 * 连接纪律：Redis 句柄由调用方注入，本模块不建连接、不关闭连接。
 */

/** 恢复/对账报告：各计数为本次调用处理的身份数，checkedPolicy 报告 global 策略行是否可读。 */
export interface ReconcileReport {
  /** 本次被强制写为 frozen 的身份数（enabled=false 或 tosFrozen=true）。 */
  restoredFrozen: number;
  /** 本次被强制写为 cooldown 的身份数（冷却截止在未来或 quota_exhausted）。 */
  restoredCooldown: number;
  /** 本次播种为 reserve 的身份数（正常身份且 Redis 无状态）。 */
  seededReserve: number;
  /** 本次清理掉的孤儿身份数（Redis 有键、PG 查无）。 */
  removedOrphans: number;
  /** 本次把到期 rate_limited 迁回可派发状态的身份数（harden-dispatch-state-machine D1）。 */
  rateLimitRecovered: number;
  /** 本次把死节点残留归属重置为无主的身份数（harden-dispatch-state-machine D2）。 */
  deadPodResets: number;
  /** global 策略行可读（get() 非 null）；false = 策略从未初始化。 */
  checkedPolicy: boolean;
}

/**
 * reconcile 的对账上下文：健康 Pod 集合（design D2）。null 或缺省表示不可判定，
 * 死节点重置整步跳过（fail-open）；空集合同样跳过（心跳未建立/探针降级时不能
 * 批量重置全池带归属身份）。
 */
export interface ReconcileContext {
  healthyPods?: ReadonlySet<string> | null;
}

/** 死节点重置适用的带归属运行态（design D2）：frozen/cooldown 走既有 PG 权威分支，不归本动作。 */
const DEAD_POD_RESETTABLE_STATES: ReadonlySet<IdentityState> = new Set<IdentityState>([
  'busy',
  'warm_idle',
  'rate_limited',
]);

export class StateReconciler {
  private readonly identities: IdentityRepository;
  private readonly policy: PolicyRepository;
  private readonly store: IdentityStateStore;
  private readonly redis: Pick<Redis, 'scan' | 'del'>;
  private readonly metrics?: DispatchReliabilityMetrics;
  private readonly cooldownMetrics?: IdentityCooldownMetrics;

  constructor(deps: {
    /** pool_identities 数据访问（PG 持久标记来源）。 */
    identities: IdentityRepository;
    /** scheduling_policy 数据访问（checkedPolicy 只读探针）。 */
    policy: PolicyRepository;
    /** 身份状态存储；一个实例独占一条注入连接（见 identity-state-store 头注释）。 */
    store: IdentityStateStore;
    /** 孤儿清理用的原始 Redis 句柄（只 SCAN/DEL；与 store 的连接相互独立）。 */
    redis: Pick<Redis, 'scan' | 'del'>;
    /** 可靠性指标（对账动作计数）；缺省不计数（report 计数仍可用）。 */
    metrics?: DispatchReliabilityMetrics;
    /** 冷却迁移埋点（tasks 6.2），可缺省；限速冷却到期迁回发 exit。 */
    cooldownMetrics?: IdentityCooldownMetrics;
  }) {
    this.identities = deps.identities;
    this.policy = deps.policy;
    this.store = deps.store;
    this.redis = deps.redis;
    this.metrics = deps.metrics;
    this.cooldownMetrics = deps.cooldownMetrics;
  }

  /** 重启恢复：PG 持久标记 → Redis；不做孤儿清理与死节点重置。 */
  async restoreFromPg(nowMs: number = Date.now()): Promise<ReconcileReport> {
    const records = await this.identities.list();
    return this.restoreRecords(records, nowMs);
  }

  /**
   * restoreFromPg + 死节点归属重置 + 孤儿清理（Redis 有键、PG 无身份的幽灵键全删）。
   * 上下文 healthyPods 来自装配的健康集合探针（design D2）：非空集合才允许死节点重置。
   */
  async reconcile(nowMs: number = Date.now(), context: ReconcileContext = {}): Promise<ReconcileReport> {
    const records = await this.identities.list();
    const report = await this.restoreRecords(records, nowMs);
    await this.resetDeadPodAssignments(records, nowMs, context.healthyPods ?? null, report);
    const knownIds = new Set(records.map((record) => record.identityId));
    report.removedOrphans = await this.removeOrphanIdentities(knownIds);
    return report;
  }

  /** 按优先级逐条恢复身份状态，最后探针 global 策略行。 */
  private async restoreRecords(records: PoolIdentityRecord[], nowMs: number): Promise<ReconcileReport> {
    const report: ReconcileReport = {
      restoredFrozen: 0,
      restoredCooldown: 0,
      seededReserve: 0,
      removedOrphans: 0,
      rateLimitRecovered: 0,
      deadPodResets: 0,
      checkedPolicy: false,
    };
    for (const record of records) {
      // 规则 1：停用或条款冻结，PG 权威强制写 frozen（优先于一切冷却判定）。
      if (!record.enabled || record.tosFrozen) {
        await this.forceWriteState(record.identityId, 'frozen', nowMs);
        report.restoredFrozen += 1;
        continue;
      }
      // 规则 2：冷却截止在未来或配额耗尽，强制写 cooldown。
      const cooldownActive =
        (record.cooldownUntil !== null && record.cooldownUntil.getTime() > nowMs) || record.quotaExhausted;
      if (cooldownActive) {
        await this.forceWriteState(record.identityId, 'cooldown', nowMs);
        report.restoredCooldown += 1;
        continue;
      }
      // 规则 3：正常身份——Redis 已有状态保留（rate_limited 到期迁回除外）；无状态播种 reserve。
      const existing = await this.store.getState(record.identityId);
      if (existing !== null) {
        if (existing.state === 'rate_limited') {
          await this.maybeRecoverRateLimited(record.identityId, existing, nowMs, report);
        }
        continue;
      }
      const seeded: IdentityStateEntry = {
        state: 'reserve',
        pod: null,
        generation: 1,
        updatedAtMs: nowMs,
      };
      // CAS(expectGeneration=0)：仅当键仍不存在时落种；并发方抢先写入则放弃（Redis 权威）。
      if (await this.store.compareAndSetState(record.identityId, 0, seeded)) {
        report.seededReserve += 1;
      }
    }
    report.checkedPolicy = (await this.policy.get()) !== null;
    return report;
  }

  /**
   * rate_limited 到期迁回（harden-dispatch-state-machine D1 / tasks.md 3.2）：
   * 重读 rate429 快照，截止仍在未来（故障处置刚写了新冷却）则跳过；无截止或截止已过
   * 才迁回——pod 非空写 warm_idle 并保留原 pod（限速处置明确「限速仍占槽位」，
   * fault-handler clearPod: false），pod 为空写 reserve 且 pod=null；generation 在现值
   * 上 +1；只写 state 键，不触碰 inflight HASH 的任何 field。
   * 计 jupiter_dispatch_reconcile_actions_total{action='rate_limit_recovered'}。
   */
  private async maybeRecoverRateLimited(
    identityId: string,
    existing: IdentityStateEntry,
    nowMs: number,
    report: ReconcileReport
  ): Promise<void> {
    const rate429 = await this.store.getRate429(identityId, nowMs);
    if (rate429.cooldownUntilMs !== null && rate429.cooldownUntilMs > nowMs) {
      return; // 新冷却仍活跃：不动状态位，避免覆盖刚写入的处置。
    }
    const recovered: IdentityStateEntry = {
      state: existing.pod !== null ? 'warm_idle' : 'reserve',
      pod: existing.pod,
      generation: existing.generation + 1,
      updatedAtMs: nowMs,
    };
    await this.store.setState(identityId, recovered);
    report.rateLimitRecovered += 1;
    this.metrics?.incReconcileAction('rate_limit_recovered');
    // 冷却到期恢复（tasks 6.2）：限速冷却截止已过且状态迁回，是当前唯一既有
    // 的冷却 exit 机制；配额 7 天冷却的到期预热恢复属 tasks 5.3（BLOCKED-ON-E3）。
    this.cooldownMetrics?.incIdentityCooldown(identityId, 'exit');
  }

  /**
   * 死节点归属重置（harden-dispatch-state-machine D2 / tasks.md 5.1）：全部条件满足才写——
   * 健康集合为非空集合、entry.pod 非空且不在集合内、countInflight=0（读侧存活租约为零）、
   * 当前状态属于带归属运行态（busy/warm_idle/rate_limited）。满足后强制写
   * { state: 'reserve', pod: null }（generation+1）并计
   * jupiter_dispatch_reconcile_actions_total{action='dead_pod_reset'}。
   * 两条硬防护：健康集合 null/空时整步跳过（空集合可能是心跳未建立或探针降级，
   * 不能批量重置全池空闲身份）；有任一存活租约（含本副本在途回合）时跳过——被 SIGKILL
   * 的旧副本租约最长在 TTL 后被读侧过滤，届时才允许重置。重置不删 inflight field，
   * 过期 field 的物理回收归 identity-state-store 的惰性清理（D5）。
   */
  private async resetDeadPodAssignments(
    records: PoolIdentityRecord[],
    nowMs: number,
    healthyPods: ReadonlySet<string> | null,
    report: ReconcileReport
  ): Promise<void> {
    if (healthyPods === null || healthyPods.size === 0) return;
    for (const record of records) {
      const entry = await this.store.getState(record.identityId);
      if (entry === null || entry.pod === null) continue;
      if (!DEAD_POD_RESETTABLE_STATES.has(entry.state)) continue;
      if (healthyPods.has(entry.pod)) continue;
      const inflight = await this.store.countInflight(record.identityId, nowMs);
      if (inflight > 0) continue;
      const reset: IdentityStateEntry = {
        state: 'reserve',
        pod: null,
        generation: entry.generation + 1,
        updatedAtMs: nowMs,
      };
      await this.store.setState(record.identityId, reset);
      report.deadPodResets += 1;
      this.metrics?.incReconcileAction('dead_pod_reset');
    }
  }

  /**
   * 强制写状态（frozen/cooldown）：幂等覆盖，pod 清空，代次在 Redis 现值之上 +1。
   * 与播种不同，这里必须无条件覆盖（PG 权威接管），故用 setState 盲写而非 CAS。
   */
  private async forceWriteState(identityId: string, state: IdentityState, nowMs: number): Promise<void> {
    const existing = await this.store.getState(identityId);
    const entry: IdentityStateEntry = {
      state,
      pod: null,
      generation: (existing?.generation ?? 0) + 1,
      updatedAtMs: nowMs,
    };
    await this.store.setState(identityId, entry);
  }

  /**
   * 孤儿清理：SCAN 全部调度键 → parseIdentityKey 归因到身份 → 不在 PG 清单里的身份键全删。
   * 键空间里身份键以外的任何键（sticky、无法归因的脏键）一律不动。
   */
  private async removeOrphanIdentities(knownIds: ReadonlySet<string>): Promise<number> {
    const keysByIdentity = new Map<string, string[]>();
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', `${SCHEDULING_KEY_PREFIX}*`, 'COUNT', 100);
      cursor = next;
      for (const key of keys) {
        if (!key.startsWith(SCHEDULING_KEY_PREFIX)) continue;
        const parsed = parseIdentityKey(key.slice(SCHEDULING_KEY_PREFIX.length));
        if (parsed === undefined) continue; // sticky 键或无法归因的键：绝不删除。
        const owned = keysByIdentity.get(parsed.identityId);
        if (owned === undefined) {
          keysByIdentity.set(parsed.identityId, [key]);
        } else {
          owned.push(key);
        }
      }
    } while (cursor !== '0');

    let removedOrphans = 0;
    for (const [identityId, keys] of keysByIdentity) {
      if (knownIds.has(identityId)) continue;
      await this.redis.del(...keys);
      removedOrphans += 1;
      this.metrics?.incReconcileAction('orphan_removed');
    }
    return removedOrphans;
  }
}
