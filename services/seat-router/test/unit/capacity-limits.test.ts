import { describe, expect, it } from 'vitest';

import {
  checkActiveTarget,
  checkLoginBudget,
  checkSlotCapacity,
  checkTurnover,
  type CapacityLimitsConfig,
  type LimitCheck,
} from '../../src/capacity/capacity-limits.js';

/**
 * 容量四硬上限校验的纯逻辑契约（specs/capacity-control「硬上限与登入速率」）。
 *
 * 语义基线（边界钉死）：
 * - 等号放行：值恰好等于上限是允许的，严格大于才拒。
 * - 下调不受上限约束：active_target 调整中 next < current 恒放行，
 *   即使 current 已越限（修正路径不能被锁死）。
 * - limit=0 是试点保守初值：0 = 全禁，值 > 0 即拒；保持 0 不违规。
 * - reason 必须含上限名与数值（spec「达到上限时返回明确原因」）。
 */

const baseConfig: CapacityLimitsConfig = {
  maxActiveIdentities: 10,
  maxTotalSlots: 20,
  maxNewLoginsPerHour: 30,
  maxIdentityTurnoverPercent: 50,
};

const zeroConfig: CapacityLimitsConfig = {
  maxActiveIdentities: 0,
  maxTotalSlots: 0,
  maxNewLoginsPerHour: 0,
  maxIdentityTurnoverPercent: 0,
};

/** 断言校验放行。 */
function expectAllowed(check: LimitCheck): void {
  expect(check.ok, `expected allow, got ${JSON.stringify(check)}`).toBe(true);
}

/** 断言校验拒绝：code 命中对应上限，reason 含上限名与给定数值。 */
function expectRejected(
  check: LimitCheck,
  code: Extract<LimitCheck, { ok: false }>['code'],
  reasonTokens: string[],
): void {
  expect(check.ok, `expected rejection, got ${JSON.stringify(check)}`).toBe(false);
  if (check.ok) return;
  expect(check.code).toBe(code);
  for (const token of reasonTokens) {
    expect(check.reason).toContain(token);
  }
}

describe('checkActiveTarget（激活身份上限）', () => {
  it('等号放行：next 恰好等于上限是允许的', () => {
    expectAllowed(checkActiveTarget(9, 10, baseConfig));
  });

  it('越界拒绝：next 超过上限即拒，reason 含上限名与数值', () => {
    const check = checkActiveTarget(9, 11, baseConfig);
    expectRejected(check, 'max_active_identities', ['max_active_identities', '11', '10']);
  });

  it('下调永不拒：current 已越限时 next<current 仍放行（修正路径不锁死）', () => {
    // current=25 已越过上限 10，但只要在往下调就放行，调到哪都不受限。
    expectAllowed(checkActiveTarget(25, 24, baseConfig));
    expectAllowed(checkActiveTarget(25, 10, baseConfig));
    expectAllowed(checkActiveTarget(25, 0, baseConfig));
  });

  it('原值维持不算下调：current 已越限时 next=current 仍按上限拒', () => {
    expectRejected(checkActiveTarget(25, 25, baseConfig), 'max_active_identities', [
      'max_active_identities',
      '25',
      '10',
    ]);
  });
});

describe('checkSlotCapacity（总槽位上限）', () => {
  it('等号放行：槽位总数恰好等于上限是允许的', () => {
    expectAllowed(checkSlotCapacity(20, baseConfig));
  });

  it('越界拒绝：槽位总数超过上限即拒，reason 含上限名与数值', () => {
    const check = checkSlotCapacity(21, baseConfig);
    expectRejected(check, 'max_total_slots', ['max_total_slots', '21', '20']);
  });
});

describe('checkLoginBudget（每小时新登入预算）', () => {
  it('登入预算等号放行：已登入数恰好等于上限本身不违规', () => {
    expectAllowed(checkLoginBudget(30, baseConfig));
  });

  it('再 +1 越过预算即拒：新登入把小时总数顶破上限时拒绝', () => {
    // 发起新登入的调用方以「这笔登入将达成的小时总数」传入：31 表示越过预算。
    const check = checkLoginBudget(31, baseConfig);
    expectRejected(check, 'max_new_logins_per_hour', ['max_new_logins_per_hour', '31', '30']);
  });
});

describe('checkTurnover（身份周转百分比上限）', () => {
  it('100% 边界：周转数等于 active_target 放行，超过即拒', () => {
    const fullConfig: CapacityLimitsConfig = { ...baseConfig, maxIdentityTurnoverPercent: 100 };
    expectAllowed(checkTurnover(10, 10, fullConfig));
    expectRejected(checkTurnover(11, 10, fullConfig), 'max_identity_turnover', [
      'max_identity_turnover',
      '11',
      '10',
    ]);
  });

  it('0% 边界：周转数为 0 放行，任何 >0 周转即拒', () => {
    const noneConfig: CapacityLimitsConfig = { ...baseConfig, maxIdentityTurnoverPercent: 0 };
    expectAllowed(checkTurnover(0, 10, noneConfig));
    expectRejected(checkTurnover(1, 10, noneConfig), 'max_identity_turnover', [
      'max_identity_turnover',
      '上限 0',
    ]);
  });

  it('activeTarget=0 时仅 >0 拒：0 周转放行', () => {
    expectAllowed(checkTurnover(0, 0, baseConfig));
    expectRejected(checkTurnover(1, 0, baseConfig), 'max_identity_turnover', [
      'max_identity_turnover',
      '上限 0',
    ]);
  });

  it('非整数阈值按公式判定：turns > active_target × percent / 100 才拒', () => {
    // active_target=5 × 50% = 2.5：2 放行，3 拒。
    expectAllowed(checkTurnover(2, 5, baseConfig));
    expectRejected(checkTurnover(3, 5, baseConfig), 'max_identity_turnover', [
      'max_identity_turnover',
      '2.5',
    ]);
  });
});

describe('limit=0 保守初值（试点全禁语义）', () => {
  it('active_target 保持 0 放行，任何上调即拒；下调修正仍放行', () => {
    expectAllowed(checkActiveTarget(0, 0, zeroConfig));
    expectRejected(checkActiveTarget(0, 1, zeroConfig), 'max_active_identities', [
      'max_active_identities',
      '1',
      '0',
    ]);
    expectAllowed(checkActiveTarget(5, 3, zeroConfig));
  });

  it('槽位保持 0 放行，>0 即拒', () => {
    expectAllowed(checkSlotCapacity(0, zeroConfig));
    expectRejected(checkSlotCapacity(1, zeroConfig), 'max_total_slots', ['max_total_slots', '1', '0']);
  });

  it('登入预算保持 0 放行，>0 即拒', () => {
    expectAllowed(checkLoginBudget(0, zeroConfig));
    expectRejected(checkLoginBudget(1, zeroConfig), 'max_new_logins_per_hour', [
      'max_new_logins_per_hour',
      '1',
      '0',
    ]);
  });

  it('周转保持 0 放行，>0 即拒', () => {
    expectAllowed(checkTurnover(0, 5, zeroConfig));
    expectRejected(checkTurnover(1, 5, zeroConfig), 'max_identity_turnover', ['max_identity_turnover', '上限 0']);
  });
});

describe('纯函数确定性', () => {
  it('同一输入重复调用输出深度相等，且拒绝结果带 code 与 reason', () => {
    expect(checkActiveTarget(9, 11, baseConfig)).toEqual(checkActiveTarget(9, 11, baseConfig));
    expect(checkTurnover(11, 10, baseConfig)).toEqual(checkTurnover(11, 10, baseConfig));
    const check = checkSlotCapacity(21, baseConfig);
    expect(check).toEqual({ ok: false, code: 'max_total_slots', reason: expect.any(String) });
  });
});
