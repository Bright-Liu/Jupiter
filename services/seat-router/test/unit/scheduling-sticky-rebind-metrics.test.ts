import { describe, expect, it, vi } from 'vitest';

import { StickyManager } from '../../src/scheduling/sticky-manager.js';
import type { StickyBinding } from '../../src/scheduling/identity-state-store.js';

/**
 * StickyManager 重绑定埋点单元测试（add-seat-pool-scheduling tasks 6.2）。
 *
 * 口径：只有「替换已有绑定」（重绑定）才发指标；reason 在白名单内才进指标
 * （标签基数有界），未知 reason 照记 sticky_rebind 审计事件但不进指标；
 * 首次绑定不记事件、不发指标。白名单语义本身由 scheduling-metrics.test.ts 钉住。
 */

const KEY = { callerId: 'caller-a', sessionDigest: 'digest-1' } as const;

/** 构造带重绑定埋点桩的 StickyManager；existing 为 Redis 中的既有绑定（null=无）。 */
function buildFixture(existing: StickyBinding | null) {
  const inc = vi.fn();
  const appends = vi.fn().mockResolvedValue(undefined);
  const manager = new StickyManager({
    store: {
      getStickyBinding: async () => existing,
      setStickyBinding: async () => undefined,
    } as never,
    events: { append: appends } as never,
    metrics: { incStickyRebind: inc },
  });
  return { manager, inc, appends };
}

describe('StickyManager 重绑定埋点（tasks 6.2）', () => {
  it('替换已有绑定且 reason 在白名单内：事件照记 + 指标 +1', async () => {
    const { manager, inc, appends } = buildFixture({
      identityId: 'agy-old',
      upstreamSessionId: null,
      generation: 1,
      boundAtMs: 0,
    });

    await manager.bind(KEY, 'agy-new', null, { reason: 'quota_exhausted', callerId: KEY.callerId });

    expect(appends).toHaveBeenCalledTimes(1);
    expect(inc).toHaveBeenCalledTimes(1);
    expect(inc).toHaveBeenCalledWith('quota_exhausted');
  });

  it('reason 越界（非白名单词汇）：事件照记、指标不动', async () => {
    const { manager, inc, appends } = buildFixture({
      identityId: 'agy-old',
      upstreamSessionId: null,
      generation: 3,
      boundAtMs: 0,
    });

    await manager.bind(KEY, 'agy-new', null, { reason: 'weird_new_reason', callerId: KEY.callerId });

    expect(appends).toHaveBeenCalledTimes(1);
    expect(inc).not.toHaveBeenCalled();
  });

  it('首次绑定（无既有绑定）：不记事件、不发指标', async () => {
    const { manager, inc, appends } = buildFixture(null);

    await manager.bind(KEY, 'agy-new', null, { reason: 'first_dispatch', callerId: KEY.callerId });

    expect(appends).not.toHaveBeenCalled();
    expect(inc).not.toHaveBeenCalled();
  });
});
