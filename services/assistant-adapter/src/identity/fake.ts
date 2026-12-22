/**
 * 测试用 fake 身份选择器（assistant-adapter Task 7）。
 *
 * 来源（task-7-brief.md 与裁决）：
 * - 供 Task 8 执行编排及后续集成测试注入：可让 select 抛错、预置按序弹出
 *   的租约，并通过调用记录断言执行器是否正确 select/release；
 * - fake 记录每一次调用（含抛错前的调用），不做去重——执行编排测试靠
 *   「release 恰被调用一次」的计数抓回归，幂等去重是真实实现的职责
 *   （single-identity），fake 不代劳；
 * - 未预置租约或预置弹尽时合成默认租约，attemptId 仍为 att_<uuid> 形态，
 *   让不关心具体身份的测试开箱即用。
 */

import { randomUUID } from 'node:crypto';

import type { AttemptResult, IdentityLease, IdentitySelector, IdentitySelectInput } from './types.js';

/** createFakeSelector 可注入项；全部可选。 */
export interface FakeSelectorOverrides {
  /** 注入后每次 select 抛出该错误（调用仍被记录）。 */
  selectError?: Error;
  /** 预置租约，按调用顺序弹出；弹尽后合成默认租约。 */
  leases?: IdentityLease[];
  /** select 调用钩子（含即将抛错的调用）。 */
  onSelect?: (input: IdentitySelectInput) => void;
  /** release 调用钩子。 */
  onRelease?: (lease: IdentityLease, result: AttemptResult) => void;
}

/** fake 的调用记录：次数取数组长度，入参即元素。 */
export interface FakeSelectorCallLog {
  /** 按 select 调用顺序记录的入参。 */
  selectCalls: IdentitySelectInput[];
  /** 按 release 调用顺序记录的租约与结果。 */
  releaseCalls: Array<{ lease: IdentityLease; result: AttemptResult }>;
}

/** fake 返回值：端口实现附加调用记录，测试直接读字段断言。 */
export type FakeSelector = IdentitySelector & FakeSelectorCallLog;

/** 弹尽后的默认租约取值：固定身份名 + 随机关联字段。 */
function synthesizedLease(): IdentityLease {
  return {
    attemptId: `att_${randomUUID()}`,
    identityId: 'fake-identity',
    scope: 'fake-scope',
    internalSessionId: `ge-session-${randomUUID()}`,
  };
}

/** 创建 fake 选择器：不做任何真实选择，只按注入项行为并记录调用。 */
export function createFakeSelector(overrides: FakeSelectorOverrides = {}): FakeSelector {
  const pendingLeases = overrides.leases === undefined ? [] : [...overrides.leases];
  const selectCalls: IdentitySelectInput[] = [];
  const releaseCalls: FakeSelectorCallLog['releaseCalls'] = [];

  return {
    selectCalls,
    releaseCalls,

    async select(input: IdentitySelectInput): Promise<IdentityLease> {
      // 先记录再抛错：测试能断言「抛错路径同样发生过 select」。
      selectCalls.push(input);
      overrides.onSelect?.(input);
      if (overrides.selectError !== undefined) {
        throw overrides.selectError;
      }
      return pendingLeases.shift() ?? synthesizedLease();
    },

    async release(lease: IdentityLease, result: AttemptResult): Promise<void> {
      // 不去重：执行编排测试以 releaseCalls.length 断言释放次数。
      releaseCalls.push({ lease, result });
      overrides.onRelease?.(lease, result);
    },
  };
}
