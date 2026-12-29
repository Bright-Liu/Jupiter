import type { IdentityRepository } from '../scheduling/identity-repository.js';
import type { IdentityStateStore } from '../scheduling/identity-state-store.js';
import type { CapacityDrainRecord, CapacityDrainRepository } from './capacity-drain-repository.js';

/**
 * draining 身份集合的装配辅助（complete-capacity-runtime tasks 2.6，design D4.2）：
 * 排空候选排除名单 = 活跃身份排空目标 ∪ 活跃 Pod 排空目标 Pod 上的在岗身份。
 *
 * 口径逐条（design D4.2）：
 * 1. drains.list() 取全部任务行；
 * 2. scope='identity' 且 status='draining' 的 targetId 直接入集合；
 * 3. scope='pod' 且 status='draining' 的 targetId 构成 drainingPods；非空时 identities.list()
 *    枚举身份：先按静态属主映射（ownerMap[identityId] 命中即入集合，reserve 身份
 *    state.pod=null 的权威归属），无映射再逐个 store.getState，凡 state.pod 命中
 *    drainingPods 的 identityId 入集合；
 * 4. 返回集合（ReadonlySet，调用方不得改写）。
 *
 * 读次纪律：逐身份 getState 与 collectPodPending / deriveHealthyPodsFromStates 同型
 * （试点单池规模可接受；短 TTL 缓存是后续优化，本 change 不做）。排除名单只认
 * status='draining'：cancel 提交后该行变 cancelled，下一次调用自动不再排除（D3.3）。
 * drains 读取失败让异常传播——CandidateSelector 本身已强依赖 PG，不做静默 fail-open
 * （fail-open 会把新会话分给排空目标，违背安全语义）。
 */

export interface DrainingIdentityProviderDeps {
  /** capacity_drains 读面（全量清单）。 */
  drains: Pick<CapacityDrainRepository, 'list'>;
  /** PG 身份库存清单（Pod 排空目标上的身份枚举权威）。 */
  identities: Pick<IdentityRepository, 'list'>;
  /** Redis 身份状态读面（state.pod 归属判定）。 */
  store: Pick<IdentityStateStore, 'getState'>;
  /**
   * 静态属主映射（SEAT_AGENT_OWNER_MAP，add-pool-multinode 2.3）；单节点回退缺省。
   * Pod 排空的排除名单必须并入它：reserve 身份的 Redis state.pod 为 null（对账
   * 播种 pod=null，busy 才写属主），只按运行态匹配会漏掉「属主=排空中 Pod」的
   * 储备身份，新会话照常派上正在下线的 Pod（评审 P2）。
   */
  ownerMap?: Record<string, string>;
}

/** 排空任务行的最小结构面（测试可用窄对象替代完整仓库行）。 */
export type DrainRowLike = Pick<CapacityDrainRecord, 'scope' | 'targetId' | 'status'>;

export function createDrainingIdentityProvider(
  deps: DrainingIdentityProviderDeps
): () => Promise<ReadonlySet<string>> {
  return async (): Promise<ReadonlySet<string>> => {
    const rows: readonly DrainRowLike[] = await deps.drains.list();
    const drainingIdentityIds = new Set<string>();
    const drainingPods = new Set<string>();
    for (const row of rows) {
      if (row.status !== 'draining') continue;
      if (row.scope === 'identity') {
        drainingIdentityIds.add(row.targetId);
      } else {
        drainingPods.add(row.targetId);
      }
    }
    if (drainingPods.size > 0) {
      const ownerMap = deps.ownerMap ?? {};
      const records = await deps.identities.list();
      for (const record of records) {
        // 静态归属优先（ownerMap 有映射即判）：reserve 身份 state.pod=null，靠它
        // 才能把「属主=排空中 Pod」的储备身份拦在候选外；无映射回退运行态匹配。
        const ownerPod = ownerMap[record.identityId];
        if (ownerPod !== undefined) {
          if (drainingPods.has(ownerPod)) drainingIdentityIds.add(record.identityId);
          continue;
        }
        const state = await deps.store.getState(record.identityId);
        if (state === null || state.pod === null) continue;
        if (drainingPods.has(state.pod)) drainingIdentityIds.add(record.identityId);
      }
    }
    return drainingIdentityIds;
  };
}
