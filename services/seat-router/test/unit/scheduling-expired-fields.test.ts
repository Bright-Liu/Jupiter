import { describe, expect, it } from 'vitest';

import { collectExpiredFields } from '../../src/scheduling/identity-state-store.js';

/**
 * 过期租约 field 筛选纯函数边界单测（harden-dispatch-state-machine tasks.md 8.3）：
 * expireAt === nowMs 判过期、未来时间保留、NaN/非数字不删。
 */

const NOW = 1_700_000_000_000;

describe('collectExpiredFields（D5 惰性清理筛选）', () => {
  it('expireAt === nowMs 判过期（等于 now 即到期，全仓到期比较口径）', () => {
    const expired = collectExpiredFields({ 'lease-a': String(NOW) }, NOW);
    expect(expired).toEqual(['lease-a']);
  });

  it('expireAt < nowMs 判过期，未来时间保留', () => {
    const expired = collectExpiredFields(
      { past: String(NOW - 1), future: String(NOW + 60_000) },
      NOW
    );
    expect(expired).toEqual(['past']);
  });

  it('损坏值（NaN/非数字）不删；空串经 Number() 归零按过期回收（与 hashNumberOrNull 口径一致）', () => {
    const expired = collectExpiredFields(
      { nan: 'NaN', text: 'not-a-number', corrupt: '12x3' },
      NOW
    );
    expect(expired).toEqual([]);
    // Number('') === 0：空串不是损坏值，0 <= now 判过期，惰性回收无害（活租约恒为数字）。
    const withEmpty = collectExpiredFields({ empty: '' }, NOW);
    expect(withEmpty).toEqual(['empty']);
  });

  it('混合场景只筛出过期 field，顺序与输入一致', () => {
    const expired = collectExpiredFields(
      {
        'lease-1': String(NOW - 100),
        'lease-2': String(NOW + 100),
        'lease-3': String(NOW),
        'lease-4': 'broken',
      },
      NOW
    );
    expect(expired).toEqual(['lease-1', 'lease-3']);
  });

  it('空 HASH 无待删 field', () => {
    expect(collectExpiredFields({}, NOW)).toEqual([]);
  });
});
