import { type CapacityDrainRecord, type CapacityDrainRepository } from './capacity-drain-repository.js';
import { type IdentityRepository } from '../scheduling/identity-repository.js';
import { type IdentityStateStore } from '../scheduling/identity-state-store.js';

/**
 * draining 身份集合的装配辅助（complete-capacity-runtime tasks 2.6，design D4.2）：
 * 排空候选排除名单 = 活跃身份排空目标 ∪ 活跃 Pod 排空目标 Pod 上的在岗身份。
 *
 * 口径逐条（design D4.2）：
 * 1. drains.list() 取全部任务行；
 * 2. scope='identity' 且 status='draining' 的 targetId 直接入集合；
 * 3. scope='pod' 且 status='draining' 的 targetId 构成 drainingPods；非空时 identities.list()
 *    枚举身份并逐个 store.getState，凡 state.pod 命中 drainingPods 的 identityId 入集合；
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
      const records = await deps.identities.list();
      for (const record of records) {
        const state = await deps.store.getState(record.identityId);
        if (state === null || state.pod === null) continue;
        if (drainingPods.has(state.pod)) drainingIdentityIds.add(record.identityId);
      }
    }
    return drainingIdentityIds;
  };
}
