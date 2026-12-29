import { describe, expect, it, vi } from 'vitest';

import { FaultHandler } from '../../src/scheduling/fault-handler.js';
import type { IdentityStateEntry } from '../../src/scheduling/identity-state-store.js';

/**
 * FaultHandler 冷却判入埋点单元测试（add-seat-pool-scheduling tasks 6.2）。
 *
 * 判入口径：配额类 429（quota_429）判入计一次 enter；限速类 429（rate_limit_429）
 * 仅窗口计数首次达到阈值（第 2 次）判入计 enter，第 3 次起的退避阶梯只是延长
 * 冷却截止，不重复计。数据面全部用桩（无 PG/Redis）；真实链路断言在
 * test/integration/scheduling-fault-handler-429.test.ts（DEFERRED，需本地容器）。
 */

/** 构造带冷却埋点桩的 FaultHandler；states/rate429 为内存数据面，cooldown 为埋点 spy。 */
function buildFixture() {
  const cooldown = vi.fn();
  const states = new Map<string, IdentityStateEntry>();
  const rate429Counts = new Map<string, number>();
  const handler = new FaultHandler({
    identities: {
      update: async (identityId: string, patch: Record<string, unknown>) => ({ identityId, ...patch }),
    } as never,
    store: {
      getState: async (identityId: string) => states.get(identityId) ?? null,
      setState: async (identityId: string, entry: IdentityStateEntry) => {
        states.set(identityId, entry);
      },
      recordRate429: async (identityId: string) => {
        const count = (rate429Counts.get(identityId) ?? 0) + 1;
        rate429Counts.set(identityId, count);
        return { count, cooldownUntilMs: null };
      },
      setRate429Cooldown: async () => undefined,
    } as never,
    events: { append: vi.fn().mockResolvedValue(undefined) } as never,
    cooldownMetrics: { incIdentityCooldown: cooldown },
  });
  return { handler, cooldown };
}

describe('FaultHandler 冷却判入埋点（tasks 6.2）', () => {
  it('配额类 429：判入计一次 enter', async () => {
    const { handler, cooldown } = buildFixture();

    const outcome = await handler.handle429('agy-a', 'quota_429', { correlationId: 'req-1', nowMs: 1_000 });

    expect(outcome).toBe('exhausted');
    expect(cooldown).toHaveBeenCalledTimes(1);
    expect(cooldown).toHaveBeenCalledWith('agy-a', 'enter');
  });

  it('限速类 429：第 1 次只计数不计指标，第 2 次判入计 enter，第 3 次退避延长不再计', async () => {
    const { handler, cooldown } = buildFixture();

    expect(await handler.handle429('agy-b', 'rate_limit_429', { nowMs: 1_000 })).toBe('recorded');
    expect(cooldown).not.toHaveBeenCalled();

    expect(await handler.handle429('agy-b', 'rate_limit_429', { nowMs: 2_000 })).toBe('rate_limited');
    expect(cooldown).toHaveBeenCalledTimes(1);
    expect(cooldown).toHaveBeenLastCalledWith('agy-b', 'enter');

    expect(await handler.handle429('agy-b', 'rate_limit_429', { nowMs: 3_000 })).toBe('rate_limited');
    expect(cooldown).toHaveBeenCalledTimes(1);
  });
});
