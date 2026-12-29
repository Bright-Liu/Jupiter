import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import {
  BudgetStore,
  PAYG_DAY_TTL_SECONDS,
  PAYG_MONTH_TTL_SECONDS,
  PAYG_RESERVE_SCRIPT,
  PAYG_RESERVE_TTL_MS,
  PAYG_SETTLE_SCRIPT,
  decideReserve,
  isNearLimit,
  paygDayWindow,
  paygMonthWindow,
  registerPaygBudgetScripts,
  windowUsageRatio,
  type BudgetWindowUsage,
  type ReserveLimits,
} from '../../../src/payg/budget-store.js';

/**
 * PAYG 预算存储单测（tasks.md 4.1：本地无 Redis 环境按「纯函数决策表 + fake Redis
 * 脚本加载路径」拆分；真实 Redis 的原子性/幂等/TTL/双副本并发见
 * test/integration/payg-budget-dual-replica.test.ts，无 Redis 时按惯例 skip）。
 *
 * 覆盖三层：
 * 1. decideReserve 决策表：日/月/请求三维度允许与拒绝、0=拒绝全部、null=不限制、边界相等；
 * 2. 窗口与阈值纯函数：UTC 键名段、窗口重置时刻、用量比与近限阈值判定；
 * 3. BudgetStore 与 fake Redis 的接缝：defineCommand 脚本注册、KEYS/ARGV 组装、
 *    脚本结果到 ReserveOutcome/SettleOutcome 的映射、键注入防线、Redis 抛错上抛、
 *    快照/kill 的读路径。
 */

/** 基准时刻：2026-12-28T10:00:00Z（周一；月内、非窗口边界，断言好算）。 */
const T0 = Date.UTC(2026, 11, 28, 10, 0, 0);

/** 跨窗口结算用结算时刻：次日 00:30 UTC（跨日/跨月，评审修复用例）。 */
const T1_NEXT_WINDOW = Date.UTC(2026, 11, 29, 0, 30, 0);

const POLICY = 'pol-test-policy';

/**
 * settle 现按预留键内的 atMs 还原窗口（评审修复）：测试需先种预留键。
 * 值形态与 reserve() 写入一致：{policyId, tokens, atMs}。
 */
async function seedReserve(
  fake: FakeBudgetRedis,
  attemptId: string,
  atMs: number,
  tokens = 100
): Promise<void> {
  await fake.set(`payg:reserve:${attemptId}`, JSON.stringify({ policyId: POLICY, tokens, atMs }));
}

// ---------------------------------------------------------------------------
// 决策表（decideReserve）
// ---------------------------------------------------------------------------

function usage(overrides: Partial<BudgetWindowUsage> = {}): BudgetWindowUsage {
  return { usedTokens: 0, reservedTokens: 0, requests: 0, ...overrides };
}

function limits(overrides: Partial<ReserveLimits> = {}): ReserveLimits {
  return { dayTokenLimit: 1000, monthTokenLimit: null, dayRequestLimit: null, ...overrides };
}

describe('decideReserve 决策表（design 6.2 步骤 2 的纯函数形态）', () => {
  it('预算内（三维度都在限内）→ 允许', () => {
    expect(
      decideReserve(
        { day: usage({ usedTokens: 400, reservedTokens: 100 }), month: usage({ usedTokens: 5000 }) },
        limits({ dayTokenLimit: 1000, monthTokenLimit: 10000, dayRequestLimit: 100 }),
        500
      )
    ).toEqual({ allowed: true });
  });

  it('日 token 超限：日现值+预估 > dayTokenLimit → day_tokens（第一优先）', () => {
    expect(
      decideReserve(
        { day: usage({ usedTokens: 601, reservedTokens: 100 }), month: usage() },
        limits({ dayTokenLimit: 700 }),
        1
      )
    ).toEqual({ allowed: false, reason: 'day_tokens' });
  });

  it('日 token 恰好等于上限 → 允许（边界相等不算超）', () => {
    // 决策表是纯函数：est=0 只是边界探针（est<=0 的入参拒绝在 reserve 入口，不在决策表）。
    expect(
      decideReserve(
        { day: usage({ usedTokens: 600, reservedTokens: 100 }), month: usage() },
        limits({ dayTokenLimit: 700 }),
        0
      )
    ).toEqual({ allowed: true });
  });

  it('dayTokenLimit=0 → 恒拒绝（0=拒绝全部，不用 0 表示无限）', () => {
    expect(decideReserve({ day: usage(), month: usage() }, limits({ dayTokenLimit: 0 }), 1)).toEqual({
      allowed: false,
      reason: 'day_tokens',
    });
  });

  it('monthTokenLimit=null → 月窗口用量再大也不限', () => {
    expect(
      decideReserve(
        { day: usage(), month: usage({ usedTokens: 999_999_999 }) },
        limits({ monthTokenLimit: null }),
        1
      )
    ).toEqual({ allowed: true });
  });

  it('月 token 超限 → month_tokens；月恰好等于上限 → 允许', () => {
    const monthUsage = { day: usage(), month: usage({ usedTokens: 699 }) };
    expect(decideReserve(monthUsage, limits({ monthTokenLimit: 700 }), 2)).toEqual({
      allowed: false,
      reason: 'month_tokens',
    });
    expect(decideReserve(monthUsage, limits({ monthTokenLimit: 700 }), 1)).toEqual({ allowed: true });
  });

  it('monthTokenLimit=0 → 恒拒绝 month_tokens', () => {
    expect(decideReserve({ day: usage(), month: usage() }, limits({ monthTokenLimit: 0 }), 1)).toEqual({
      allowed: false,
      reason: 'month_tokens',
    });
  });

  it('dayRequestLimit=null → 请求数不限', () => {
    expect(
      decideReserve({ day: usage({ requests: 999_999 }), month: usage() }, limits({ dayRequestLimit: null }), 1)
    ).toEqual({ allowed: true });
  });

  it('请求数超限：requests+1 > dayRequestLimit → requests；恰好等于 → 允许', () => {
    const dayRequests = usage({ requests: 5 });
    expect(decideReserve({ day: dayRequests, month: usage() }, limits({ dayRequestLimit: 5 }), 1)).toEqual({
      allowed: false,
      reason: 'requests',
    });
    expect(decideReserve({ day: dayRequests, month: usage() }, limits({ dayRequestLimit: 6 }), 1)).toEqual({
      allowed: true,
    });
  });

  it('dayRequestLimit=0 → 恒拒绝 requests', () => {
    expect(decideReserve({ day: usage(), month: usage() }, limits({ dayRequestLimit: 0 }), 1)).toEqual({
      allowed: false,
      reason: 'requests',
    });
  });

  it('判定顺序固定：日 token → 月 token → 请求（多维度同时超限报日 token）', () => {
    expect(
      decideReserve(
        { day: usage({ usedTokens: 2000, requests: 100 }), month: usage({ usedTokens: 2000 }) },
        limits({ dayTokenLimit: 1000, monthTokenLimit: 1000, dayRequestLimit: 10 }),
        1
      )
    ).toEqual({ allowed: false, reason: 'day_tokens' });
  });
});

// ---------------------------------------------------------------------------
// 用量比与阈值（design 6.2 步骤 4 的纯函数形态）
// ---------------------------------------------------------------------------

describe('windowUsageRatio / isNearLimit', () => {
  it('null 或 <=0 的上限不产比值（无限维度与零额维度都不算近限）', () => {
    expect(windowUsageRatio(500, null)).toBeNull();
    expect(windowUsageRatio(500, 0)).toBeNull();
  });

  it('比值=（已用+预留）/上限', () => {
    expect(windowUsageRatio(400, 1000)).toBe(0.4);
  });

  it('阈值判定：比值×100 >= 阈值即近限（80% 恰好触发，79.9% 不触发）', () => {
    expect(isNearLimit(0.8, 80)).toBe(true);
    expect(isNearLimit(799 / 1000, 80)).toBe(false);
    expect(isNearLimit(1, 100)).toBe(true);
    expect(isNearLimit(null, 80)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// UTC 窗口（design 6.3：键名显式 UTC 日期，避免副本时区差）
// ---------------------------------------------------------------------------

describe('paygDayWindow / paygMonthWindow（UTC 窗口滚动）', () => {
  it('日窗口键名段=UTC 日期，结束时刻=次日 00:00 UTC', () => {
    expect(paygDayWindow(T0)).toEqual({ windowKey: '2026-12-28', endsAtMs: Date.UTC(2026, 11, 29) });
    expect(paygDayWindow(Date.UTC(2026, 11, 28, 23, 59, 59, 999)).windowKey).toBe('2026-12-28');
    expect(paygDayWindow(Date.UTC(2026, 11, 29, 0, 0, 0)).windowKey).toBe('2026-12-29');
  });

  it('月窗口键名段=UTC 年月，结束时刻=次月 1 日 00:00 UTC（含跨年滚动）', () => {
    expect(paygMonthWindow(T0)).toEqual({ windowKey: '2026-12', endsAtMs: Date.UTC(2027, 0, 1) });
    expect(paygMonthWindow(Date.UTC(2026, 11, 31, 23, 59, 59)).windowKey).toBe('2026-12');
    expect(paygMonthWindow(Date.UTC(2027, 0, 1, 0, 0, 0)).windowKey).toBe('2027-01');
  });
});

// ---------------------------------------------------------------------------
// fake Redis：脚本注册、KEYS/ARGV 组装、结果映射、键注入防线、错误上抛
// ---------------------------------------------------------------------------

/** 脚本行为可编程的 fake：只模拟 BudgetStore 用到的命令面（defineCommand/get/set/del/hgetall）。 */
class FakeBudgetRedis {
  readonly definedCommands: { name: string; numberOfKeys: number; lua: string }[] = [];
  readonly paygReserveCalls: { keys: string[]; argv: (string | number)[] }[] = [];
  readonly paygSettleCalls: { keys: string[]; argv: (string | number)[] }[] = [];
  /** 下一脚本调用的返回值（测试按需改写）。 */
  reserveReturn: number[] = [1, 0, 0, 0, 0];
  settleReturn: number[] = [1];
  /** 下一脚本调用抛出的错误（测 Redis 抛错上抛）。 */
  reserveError: Error | null = null;
  settleError: Error | null = null;
  private readonly strings = new Map<string, string>();
  private readonly hashes = new Map<string, Record<string, string>>();

  defineCommand(name: string, options: { numberOfKeys: number; lua: string }): void {
    this.definedCommands.push({ name, numberOfKeys: options.numberOfKeys, lua: options.lua });
    const self = this;
    if (name === 'paygReserve') {
      (this as unknown as Record<string, unknown>).paygReserve = (...args: (string | number)[]) => {
        self.paygReserveCalls.push({ keys: args.slice(0, options.numberOfKeys) as string[], argv: args.slice(options.numberOfKeys) });
        if (self.reserveError) return Promise.reject(self.reserveError);
        return Promise.resolve(self.reserveReturn);
      };
    }
    if (name === 'paygSettle') {
      (this as unknown as Record<string, unknown>).paygSettle = (...args: (string | number)[]) => {
        self.paygSettleCalls.push({ keys: args.slice(0, options.numberOfKeys) as string[], argv: args.slice(options.numberOfKeys) });
        if (self.settleError) return Promise.reject(self.settleError);
        return Promise.resolve(self.settleReturn);
      };
    }
  }

  seedHash(key: string, entries: Record<string, string>): void {
    this.hashes.set(key, entries);
  }

  /** 读内部字符串键（kill 值断言用）。 */
  getString(key: string): string | null {
    return this.strings.get(key) ?? null;
  }

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<'OK'> {
    this.strings.set(key, value);
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.strings.delete(key) ? 1 : 0;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.hashes.get(key) ?? {};
  }
}

/** 构造已装配的 store 与 fake，返回两者便于断言。 */
function buildStore(): { store: BudgetStore; fake: FakeBudgetRedis } {
  const fake = new FakeBudgetRedis();
  const store = new BudgetStore({ redis: fake as unknown as Redis });
  return { store, fake };
}

describe('BudgetStore 脚本注册与 KEYS/ARGV 组装', () => {
  it('构造时经 defineCommand 注册 paygReserve(7 键)/paygSettle(3 键)，脚本正本即导出常量', () => {
    const { fake } = buildStore();
    expect(fake.definedCommands).toHaveLength(2);
    expect(fake.definedCommands[0]).toEqual({ name: 'paygReserve', numberOfKeys: 7, lua: PAYG_RESERVE_SCRIPT });
    expect(fake.definedCommands[1]).toEqual({ name: 'paygSettle', numberOfKeys: 3, lua: PAYG_SETTLE_SCRIPT });
  });

  it('同一客户端重复装配（registerPaygBudgetScripts 幂等守卫）不重复注册', () => {
    const fake = new FakeBudgetRedis();
    registerPaygBudgetScripts(fake as unknown as Redis);
    registerPaygBudgetScripts(fake as unknown as Redis);
    expect(fake.definedCommands).toHaveLength(2);
  });

  it('reserve 按 design 6.1 组装七键（窗口段=注入时刻的 UTC 日/月）与 11 个 ARGV', async () => {
    const { store, fake } = buildStore();
    const outcome = await store.reserve({
      policyId: POLICY,
      attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
      estTokens: 100,
      dayTokenLimit: 1000,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
      nowMs: T0,
    });
    expect(outcome).toEqual({ granted: true, reentry: false, nearLimit: [] });

    expect(fake.paygReserveCalls).toHaveLength(1);
    const { keys, argv } = fake.paygReserveCalls[0]!;
    // KEYS：日窗口、月窗口、预留去重、日/月 near_limit 去重、日/月 hard_stop 去重。
    expect(keys).toEqual([
      `payg:budget:${POLICY}:day:2026-12-28`,
      `payg:budget:${POLICY}:month:2026-12`,
      'payg:reserve:att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
      `payg:alert:${POLICY}:day:2026-12-28:near_limit`,
      `payg:alert:${POLICY}:month:2026-12:near_limit`,
      `payg:alert:${POLICY}:day:2026-12-28:hard_stop`,
      `payg:alert:${POLICY}:month:2026-12:hard_stop`,
    ]);
    // ARGV：est、日上限、月上限（null→-1 哨兵）、请求上限（null→-1）、阈值、预留 TTL、
    // 两窗口 TTL、两告警去重 TTL（到窗口结束）、预留值 JSON。
    expect(argv[0]).toBe(100);
    expect(argv[1]).toBe(1000);
    expect(argv[2]).toBe(-1);
    expect(argv[3]).toBe(-1);
    expect(argv[4]).toBe(80);
    expect(argv[5]).toBe(PAYG_RESERVE_TTL_MS);
    expect(argv[6]).toBe(PAYG_DAY_TTL_SECONDS);
    expect(argv[7]).toBe(PAYG_MONTH_TTL_SECONDS);
    // T0 距 2026-12-29T00:00Z 为 14 小时，距 2027-01-01T00:00Z 为 3 天 14 小时。
    expect(argv[8]).toBe(14 * 3600);
    expect(argv[9]).toBe((3 * 24 + 14) * 3600);
    expect(JSON.parse(String(argv[10]))).toEqual({
      policyId: POLICY,
      tokens: 100,
      atMs: T0,
    });
  });

  it('reserve 的可 null 上限传实际值（非哨兵）；告警触发映射进 nearLimit', async () => {
    const { store, fake } = buildStore();
    fake.reserveReturn = [1, 0, 1, 1, 0];
    const outcome = await store.reserve({
      policyId: POLICY,
      attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
      estTokens: 800,
      dayTokenLimit: 1000,
      monthTokenLimit: 5000,
      dayRequestLimit: 10,
      alertThresholdPct: 80,
      nowMs: T0,
    });
    expect(outcome).toEqual({ granted: true, reentry: false, nearLimit: ['day', 'month'] });
    const { argv } = fake.paygReserveCalls[0]!;
    expect(argv[2]).toBe(5000);
    expect(argv[3]).toBe(10);
  });

  it('幂等重入：脚本 reentry 标志映射为 reentry=true（不重复计数语义由脚本保证）', async () => {
    const { store, fake } = buildStore();
    fake.reserveReturn = [1, 0, 0, 0, 1];
    const outcome = await store.reserve({
      policyId: POLICY,
      attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
      estTokens: 10,
      dayTokenLimit: 100,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
      nowMs: T0,
    });
    expect(outcome).toEqual({ granted: true, reentry: true, nearLimit: [] });
  });

  it('拒绝映射：reasonCode 1/2/3 → day_tokens/month_tokens/requests', async () => {
    const { store, fake } = buildStore();
    const base = {
      policyId: POLICY,
      attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
      estTokens: 10,
      dayTokenLimit: 100,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
      nowMs: T0,
    };
    fake.reserveReturn = [0, 1, 0, 0, 0, 0, 0];
    await expect(store.reserve(base)).resolves.toEqual({ granted: false, reason: 'day_tokens', hardStop: [] });
    fake.reserveReturn = [0, 2, 0, 0, 0, 0, 0];
    await expect(store.reserve(base)).resolves.toEqual({ granted: false, reason: 'month_tokens', hardStop: [] });
    fake.reserveReturn = [0, 3, 0, 0, 0, 0, 0];
    await expect(store.reserve(base)).resolves.toEqual({ granted: false, reason: 'requests', hardStop: [] });
    fake.reserveReturn = [0, 1, 0, 0, 0, 1, 0];
    await expect(store.reserve(base)).resolves.toEqual({ granted: false, reason: 'day_tokens', hardStop: ['day'] });
    fake.reserveReturn = [0, 2, 0, 0, 0, 0, 1];
    await expect(store.reserve(base)).resolves.toEqual({ granted: false, reason: 'month_tokens', hardStop: ['month'] });
  });

  it('脚本返回未知 reasonCode → 抛错（不静默映射成 undefined）', async () => {
    const { store, fake } = buildStore();
    fake.reserveReturn = [0, 7, 0, 0, 0];
    await expect(
      store.reserve({
        policyId: POLICY,
        attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
        estTokens: 10,
        dayTokenLimit: 100,
        monthTokenLimit: null,
        dayRequestLimit: null,
        alertThresholdPct: 80,
        nowMs: T0,
      })
    ).rejects.toThrow(/unknown deny reason/);
  });

  it('settle 组装三键与 reserved/used/TTL ARGV；applied=1 → settled=true', async () => {
    const { store, fake } = buildStore();
    const attemptId = 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff';
    await seedReserve(fake, attemptId, T0);
    const outcome = await store.settle({ policyId: POLICY, attemptId, reservedTokens: 100, usedTokens: 77 }, T0);
    expect(outcome).toEqual({ settled: true });
    const { keys, argv } = fake.paygSettleCalls[0]!;
    expect(keys).toEqual([
      `payg:budget:${POLICY}:day:2026-12-28`,
      `payg:budget:${POLICY}:month:2026-12`,
      `payg:reserve:${attemptId}`,
    ]);
    expect(argv[0]).toBe(100);
    expect(argv[1]).toBe(77);
    expect(argv[2]).toBe(PAYG_DAY_TTL_SECONDS);
    expect(argv[3]).toBe(PAYG_MONTH_TTL_SECONDS);
  });

  it('跨窗口结算按预留时刻还原窗口键（评审修复）：23:59 预留、次日结算仍释放旧窗口', async () => {
    const { store, fake } = buildStore();
    const attemptId = 'att_1f1e2d3c-4b5a-6987-8899-aabbccddeeff';
    await seedReserve(fake, attemptId, T0);
    // 结算时刻已跨日/跨月：窗口键必须仍指向预留时的 2026-12-28 / 2026-12，
    // 否则释放钳制打在新窗口（release=0，旧窗口 reserved_tokens 残留到 TTL），
    // 用量还误记入新窗口。
    const outcome = await store.settle(
      { policyId: POLICY, attemptId, reservedTokens: 100, usedTokens: 90 },
      T1_NEXT_WINDOW
    );
    expect(outcome).toEqual({ settled: true });
    const { keys, argv } = fake.paygSettleCalls[0]!;
    expect(keys[0]).toBe(`payg:budget:${POLICY}:day:2026-12-28`);
    expect(keys[1]).toBe(`payg:budget:${POLICY}:month:2026-12`);
    expect(argv[0]).toBe(100);
    expect(argv[1]).toBe(90);
  });

  it('settle applied=0（预留键不存在：重复结算或已过期）→ 幂等 no-op 结果', async () => {
    const { store, fake } = buildStore();
    fake.settleReturn = [0];
    // 预留键已消失（GET 即空）：不进脚本，直接 no_reservation 幂等返回。
    await expect(
      store.settle(
        { policyId: POLICY, attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff', reservedTokens: 10, usedTokens: 0 },
        T0
      )
    ).resolves.toEqual({ settled: false, reason: 'no_reservation' });
    expect(fake.paygSettleCalls).toHaveLength(0);
  });

  it('attemptId 允许 contracts 形态与 design 5.3 派生 `-payg` 后缀形态', async () => {
    const { store, fake } = buildStore();
    const attemptId = 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff-payg';
    await seedReserve(fake, attemptId, T0, 1);
    await store.settle(
      { policyId: POLICY, attemptId, reservedTokens: 1, usedTokens: 0 },
      T0
    );
    expect(fake.paygSettleCalls[0]!.keys[2]).toBe('payg:reserve:att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff-payg');
  });
});

describe('BudgetStore 输入校验（防键注入第二道闸与入参边界）', () => {
  const base = {
    attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
    estTokens: 10,
    dayTokenLimit: 100,
    monthTokenLimit: null,
    dayRequestLimit: null,
    alertThresholdPct: 80,
    nowMs: T0,
  };

  it('policyId 不合形态（大写/下划线/前缀错/键注入）→ 抛错且不触达 Redis', async () => {
    const { store, fake } = buildStore();
    for (const bad of ['POL-UPPER', 'pol_underscore', 'policy-x', `pol-x:${POLICY}`, `${POLICY}:day:2026-01-01`, '']) {
      await expect(store.reserve({ ...base, policyId: bad })).rejects.toThrow(/policyId must match/);
      await expect(store.getSnapshot(bad, T0)).rejects.toThrow(/policyId must match/);
    }
    expect(fake.paygReserveCalls).toHaveLength(0);
  });

  it('attemptId 不合形态（att_ 前缀/uuid 段/冒号注入）→ 抛错且不触达 Redis', async () => {
    const { store, fake } = buildStore();
    for (const bad of ['attempt-1', 'att_not-a-uuid', 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff:extra', 'att_']) {
      await expect(store.reserve({ ...base, policyId: POLICY, attemptId: bad })).rejects.toThrow(
        /attemptId must match/
      );
    }
    expect(fake.paygReserveCalls).toHaveLength(0);
  });

  it('estTokens 必须 >0 整数；上限必须非负整数或 null；阈值必须 1..100 整数', async () => {
    const { store, fake } = buildStore();
    for (const est of [0, -5, 1.5, Number.NaN]) {
      await expect(store.reserve({ ...base, policyId: POLICY, estTokens: est })).rejects.toThrow(/estTokens/);
    }
    for (const limit of [-1, 2.5]) {
      await expect(store.reserve({ ...base, policyId: POLICY, dayTokenLimit: limit })).rejects.toThrow(
        /dayTokenLimit/
      );
      await expect(store.reserve({ ...base, policyId: POLICY, monthTokenLimit: limit })).rejects.toThrow(
        /monthTokenLimit/
      );
      await expect(store.reserve({ ...base, policyId: POLICY, dayRequestLimit: limit })).rejects.toThrow(
        /dayRequestLimit/
      );
    }
    for (const pct of [0, 101, 80.5]) {
      await expect(store.reserve({ ...base, policyId: POLICY, alertThresholdPct: pct })).rejects.toThrow(
        /alertThresholdPct/
      );
    }
    expect(fake.paygReserveCalls).toHaveLength(0);
  });

  it('settle 的 reserved/used 必须非负整数', async () => {
    const { store } = buildStore();
    await expect(
      store.settle({ policyId: POLICY, attemptId: base.attemptId, reservedTokens: -1, usedTokens: 0 }, T0)
    ).rejects.toThrow(/reservedTokens/);
    await expect(
      store.settle({ policyId: POLICY, attemptId: base.attemptId, reservedTokens: 10, usedTokens: 1.5 }, T0)
    ).rejects.toThrow(/usedTokens/);
  });

  it('setKill 的 reason 必须非空且 <=200 字符', async () => {
    const { store } = buildStore();
    await expect(store.setKill('')).rejects.toThrow(/reason/);
    await expect(store.setKill('   ')).rejects.toThrow(/reason/);
    await expect(store.setKill('r'.repeat(201))).rejects.toThrow(/reason/);
  });
});

describe('BudgetStore Redis 抛错不吞（design 6.4 fail closed 的存储层前提）', () => {
  const base = {
    policyId: POLICY,
    attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff',
    estTokens: 10,
    dayTokenLimit: 100,
    monthTokenLimit: null,
    dayRequestLimit: null,
    alertThresholdPct: 80,
    nowMs: T0,
  };

  it('reserve 脚本抛错 → 原样上抛', async () => {
    const { store, fake } = buildStore();
    fake.reserveError = new Error('redis down');
    await expect(store.reserve(base)).rejects.toThrow('redis down');
  });

  it('settle 脚本抛错 → 原样上抛', async () => {
    const { store, fake } = buildStore();
    fake.settleError = new Error('redis down');
    await seedReserve(fake, 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff', T0, 10);
    await expect(
      store.settle({ policyId: POLICY, attemptId: 'att_0f1e2d3c-4b5a-6987-8899-aabbccddeeff', reservedTokens: 10, usedTokens: 0 }, T0)
    ).rejects.toThrow('redis down');
  });

  it('getSnapshot 的 hgetall 抛错 → 原样上抛（管理面也不降级）', async () => {
    const broken = new FakeBudgetRedis();
    broken.hgetall = () => {
      throw new Error('redis down');
    };
    const brokenStore = new BudgetStore({ redis: broken as unknown as Redis });
    await expect(brokenStore.getSnapshot(POLICY, T0)).rejects.toThrow('redis down');
  });
});

// ---------------------------------------------------------------------------
// 快照读（管理 API 数据源）
// ---------------------------------------------------------------------------

describe('BudgetStore.getSnapshot（design 6.1 hash 结构 + 6.3 重置时刻）', () => {
  it('读当前 UTC 窗口键：三字段安全解析 + windowKey + resetsAt（UTC 次日/次月 00:00 ISO）', async () => {
    const { store, fake } = buildStore();
    fake.seedHash(`payg:budget:${POLICY}:day:2026-12-28`, {
      used_tokens: '400',
      reserved_tokens: '100',
      requests: '3',
    });
    fake.seedHash(`payg:budget:${POLICY}:month:2026-12`, {
      used_tokens: '4000',
      reserved_tokens: '100',
      requests: '30',
    });
    const snapshot = await store.getSnapshot(POLICY, T0);
    expect(snapshot.day).toEqual({
      usedTokens: 400,
      reservedTokens: 100,
      requests: 3,
      windowKey: '2026-12-28',
      resetsAt: '2026-12-29T00:00:00.000Z',
    });
    expect(snapshot.month).toEqual({
      usedTokens: 4000,
      reservedTokens: 100,
      requests: 30,
      windowKey: '2026-12',
      resetsAt: '2027-01-01T00:00:00.000Z',
    });
  });

  it('无数据的窗口返回零值（新窗口自然从 0 开始，design 6.3）', async () => {
    const { store } = buildStore();
    const snapshot = await store.getSnapshot(POLICY, T0);
    expect(snapshot.day.usedTokens).toBe(0);
    expect(snapshot.day.reservedTokens).toBe(0);
    expect(snapshot.day.requests).toBe(0);
    expect(snapshot.month.usedTokens).toBe(0);
  });

  it('hash 字段损坏（非数值）→ warn 后按 0，不炸读路径', async () => {
    const fake = new FakeBudgetRedis();
    const warn = vi.fn();
    const store = new BudgetStore({
      redis: fake as unknown as Redis,
      logger: { warn },
    });
    fake.seedHash(`payg:budget:${POLICY}:day:2026-12-28`, {
      used_tokens: 'not-a-number',
      reserved_tokens: '50',
      requests: '2',
    });
    const snapshot = await store.getSnapshot(POLICY, T0);
    expect(snapshot.day.usedTokens).toBe(0);
    expect(snapshot.day.reservedTokens).toBe(50);
    expect(snapshot.day.requests).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ field: 'used_tokens' });
  });
});

// ---------------------------------------------------------------------------
// kill switch（design 6.1：键存在即全停，无 TTL；6.4：强读不缓存）
// ---------------------------------------------------------------------------

describe('BudgetStore kill switch', () => {
  it('setKill 写 JSON（reason + 置位时刻）；getKill 解析为 active', async () => {
    const { store, fake } = buildStore();
    await store.setKill('operator emergency stop');
    const written = fake.getString('payg:kill');
    expect(written).not.toBeNull();
    expect(JSON.parse(written!)).toMatchObject({ reason: 'operator emergency stop' });
    expect(typeof JSON.parse(written!).atMs).toBe('number');

    const state = await store.getKill();
    expect(state).toMatchObject({ active: true, reason: 'operator emergency stop' });
    expect(typeof state.setAtMs).toBe('number');
  });

  it('无 kill 键 → inactive（reason/setAtMs 为 null）', async () => {
    const { store } = buildStore();
    await expect(store.getKill()).resolves.toEqual({ active: false, reason: null, setAtMs: null });
  });

  it('kill 值损坏 → 仍按 active 处理（宁紧勿松）并 warn', async () => {
    const fake = new FakeBudgetRedis();
    const warn = vi.fn();
    const store = new BudgetStore({ redis: fake as unknown as Redis, logger: { warn } });
    await fake.set('payg:kill', 'not-json');
    await expect(store.getKill()).resolves.toEqual({ active: true, reason: 'unreadable', setAtMs: null });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('clearKill 删除键后恢复 inactive（DEL 幂等）', async () => {
    const { store } = buildStore();
    await store.setKill('drill');
    await store.clearKill();
    await expect(store.getKill()).resolves.toEqual({ active: false, reason: null, setAtMs: null });
    await expect(store.clearKill()).resolves.toBeUndefined();
  });
});
