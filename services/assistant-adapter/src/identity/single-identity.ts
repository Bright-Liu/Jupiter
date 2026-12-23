/**
 * single-identity 身份选择实现（assistant-adapter Task 7，design D4）。
 *
 * 来源（task-7-brief.md 与裁决）：
 * - 本 change 部署配置一个身份，实现不引入任何池化逻辑；日池、跨通道
 *   共享储备与 daily_cap 归 scheduling change；
 * - attemptId 每次select 用 crypto.randomUUID() 生成为 att_<uuid>；
 * - internalSessionId 占位 ge-session-<uuid>，每次 select 生成新值，不做
 *   粘滞缓存（GE session 粘滞归调度 change）；配置项 internalSessionId
 *   按 brief 签名保留，本阶段不参与租约取值；
 * - identityId 为空时 select 抛 identity_unavailable 且 retryable=true；
 *   errors.ts（Task 2 交付，本任务禁改）的 retryableFor 对该 kind 缺省为
 *   false，这里用子类字段覆盖（Task 6 InvalidCallerIdError 先例）；
 * - release 幂等：内部维护已释放 attemptId 集合，重复 release 静默返回，
 *   未发出的 attemptId 同样静默处理，不抛错；集合容量有上限（1000），
 *   超限按 FIFO 淘汰最早插入的记录（阶段一加固 f 项）。
 */

import { randomUUID } from 'node:crypto';

import { AdapterError } from '../errors.js';
import type { AttemptResult, IdentityLease, IdentitySelector, IdentitySelectInput } from './types.js';

/** identity_id 未配置的固定文案：只含事实，无敏感值。 */
const EMPTY_IDENTITY_DETAIL = 'no assistant identity is configured for single-identity selector';

/**
 * 空身份的 identity_unavailable。
 * errors.ts 的 retryable 由 kind 计算，identity_unavailable 缺省 false；
 * 裁决要求 retryable=true（换个身份或等配置修复后可重试），用子类字段
 * 覆盖，kind、httpStatus（503）与对外错误体语义不变。
 */
class IdentityUnavailableError extends AdapterError {
  override readonly retryable = true;

  constructor() {
    super({ kind: 'identity_unavailable', detail: EMPTY_IDENTITY_DETAIL });
  }
}

/** 生成 attempt 标识：att_<uuid>（contracts ATTEMPT_ID_PATTERN 形态）。 */
function newAttemptId(): string {
  return `att_${randomUUID()}`;
}

/** 生成内部 GE 会话标识占位：ge-session-<uuid>，每次调用新值。 */
function newInternalSessionId(): string {
  return `ge-session-${randomUUID()}`;
}

/**
 * releasedAttemptIds 的容量上限（阶段一加固 f 项）：selector 随请求长期存活，
 * 已释放集合若无界增长即内存泄漏；达到上限后按 FIFO 淘汰最早插入的记录。
 */
export const RELEASED_ATTEMPT_IDS_CAP = 1000;

/**
 * 把 attemptId 记入已释放集合，并维持容量上限。
 * 重复记录（release 幂等路径）静默返回，不改变集合内容与插入顺序；
 * 集合已满（size ≥ 上限）时先删除最早插入的记录再插入新值——Set 按插入序
 * 迭代，首个键即最早值。集合大小因此恒不超过上限。
 * 独立成纯函数供单元测试直接断言 FIFO 语义；release 的全部集合操作都经它。
 */
export function recordReleasedAttemptId(set: Set<string>, attemptId: string): void {
  if (set.has(attemptId)) {
    return;
  }
  if (set.size >= RELEASED_ATTEMPT_IDS_CAP) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) {
      set.delete(oldest);
    }
  }
  set.add(attemptId);
}

/** createSingleIdentitySelector 配置：身份 ID、适用范围与保留的会话标识参数。 */
export interface SingleIdentityConfig {
  /** 坐席身份 ID；为空（空串或纯空白）时 select 抛 identity_unavailable。 */
  identityId: string;
  /** 身份适用范围（如 channel:assistant），随租约透出。 */
  scope: string;
  /**
   * brief 签名保留字段：本阶段租约的 internalSessionId 按裁决每次 select
   * 生成为 ge-session-<uuid> 占位，不做粘滞缓存；GE session 粘滞语义由
   * 调度 change 接管时再消费该参数。
   */
  internalSessionId: string;
}

/**
 * 创建单身份选择器：select 恒返回配置身份，不维护任何候选池或状态机。
 * identityId 的空值检查放在 select 时而非工厂时，与 brief「为空时 select
 * 抛错」口径一致；配置错误因此表现为每次尝试的 identity_unavailable。
 */
export function createSingleIdentitySelector(cfg: SingleIdentityConfig): IdentitySelector {
  // 已释放（或未知）attemptId 集合：release 幂等的全部状态，无池化语义。
  const releasedAttemptIds = new Set<string>();

  return {
    async select(_input: IdentitySelectInput): Promise<IdentityLease> {
      if (cfg.identityId.trim().length === 0) {
        throw new IdentityUnavailableError();
      }
      return {
        attemptId: newAttemptId(),
        identityId: cfg.identityId,
        scope: cfg.scope,
        internalSessionId: newInternalSessionId(),
      };
    },

    async release(lease: IdentityLease, _result: AttemptResult): Promise<void> {
      // 幂等与容量上限都收敛在 recordReleasedAttemptId：同一 attemptId 重复
      // release 静默返回（本阶段 release 无外部副作用，集合记录即全部状态）；
      // 未发出的 attemptId（如取消竞态下的旧租约）同样静默处理，不抛错；
      // 集合达到上限时按 FIFO 淘汰最早记录，不无界增长。
      recordReleasedAttemptId(releasedAttemptIds, lease.attemptId);
    },
  };
}
