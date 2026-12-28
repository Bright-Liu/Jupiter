import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';

import {
  BudgetStore,
  PAYG_DAY_TTL_SECONDS,
  PAYG_KEY_PREFIX,
  PAYG_RESERVE_TTL_MS,
  type ReserveOutcome,
} from '../../src/payg/budget-store.js';
import { DEFAULT_REDIS_URL } from './support.js';

/**
 * PAYG 预算跨副本集成测试（tasks.md 4.1 Lua 原子性 + 4.2 双副本并发压满）。
 *
 * 执行惯例（2026-12-28 本地资源裁定，沿仓内 DEFERRED 同款口径的 skip 形态）：
 * 本文件需要真实 Redis（scripts 里的 Lua 语义只有真实 Redis 能执行）。模块加载时
 * 先探活 `REDIS_URL`（缺省 localhost:6379，与 compose.yaml 凭据一致）；探活失败时
 * 整组用例 skip（用例名保留，不删除），CI/有 Redis 环境自动执行。
 *
 * 覆盖（design 6.2 逐条 + tasks 4.2 验收句）：
 * - 预留-结算回环、幂等重入（预留与结算两侧）、日/月/请求分别超限、近限告警去重、
 *   键 TTL、kill switch 读写；
 * - 双副本并发：同一 Redis、两个 BudgetStore（两条独立 ioredis 连接，装配铁律
 *   「一 store 一连接」）并发预留压满上限，断言「在途预留 + 已结算」不超过
 *   上限 + 单请求预留上界，且被拒请求不产生付费调用（provider 桩计数）。
 *
 * 红线钉子：拒绝分支不写任何计数（快照恒零）；attemptId 全部用 contracts 形态
 * `att_<uuid>`（服务端生成语义，本文件不构造非法形态）。
 */

/** 探活结果：模块级一次，决定整组 skip 或执行。 */
async function probeRedis(): Promise<boolean> {
  const url = process.env.REDIS_URL?.trim() ?? DEFAULT_REDIS_URL;
  const client = new Redis(url, { lazyConnect: true, retryStrategy: () => null, maxRetriesPerRequest: 1 });
  client.on('error', () => undefined); // 探活失败是预期分支，静默（close 后客户端即丢弃）。
  try {
    await client.connect();
    await client.ping();
    return true;
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

const redisAvailable = await probeRedis();
const describeRedis = redisAvailable ? describe : describe.skip;

/** contracts 形态的 attemptId（att_<uuid>）；并发用例按序号派生唯一值。 */
function attemptId(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `att_00000000-0000-4000-8000-${hex}`;
}

/** SCAN 遍历删除全部 payg:* 键（共享键空间，任一连接删即可），用例间从空键空间开始。 */
async function deletePaygKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${PAYG_KEY_PREFIX}*`, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

describeRedis('PAYG 预算存储（真实 Redis：Lua 原子性/幂等/TTL）', () => {
  const REDIS_URL = process.env.REDIS_URL?.trim() ?? DEFAULT_REDIS_URL;
  let redisA: Redis;
  let storeA: BudgetStore;

  beforeAll(async () => {
    redisA = new Redis(REDIS_URL);
    storeA = new BudgetStore({ redis: redisA });
  });

  beforeEach(async () => {
    await deletePaygKeys(redisA);
  });

  afterAll(async () => {
    await redisA?.quit();
  });

  it('预留-结算回环：预留计入 reserved/requests，结算 actual 进 used 并释放 reserved', async () => {
    const outcome = await storeA.reserve({
      policyId: 'pol-loop',
      attemptId: attemptId(1),
      estTokens: 200,
      dayTokenLimit: 1000,
      monthTokenLimit: 10_000,
      dayRequestLimit: 10,
      alertThresholdPct: 80,
    });
    expect(outcome).toEqual({ granted: true, reentry: false, nearLimit: [] });

    // 预留后：两窗口 reserved=200、requests=1、used=0。
    let snapshot = await storeA.getSnapshot('pol-loop');
    expect(snapshot.day).toMatchObject({ usedTokens: 0, reservedTokens: 200, requests: 1 });
    expect(snapshot.month).toMatchObject({ usedTokens: 0, reservedTokens: 200, requests: 1 });

    // 结算 actual=150：used=150、reserved 回落 0（预留键 DEL，幂等标记消失）。
    await expect(
      storeA.settle({ policyId: 'pol-loop', attemptId: attemptId(1), reservedTokens: 200, usedTokens: 150 })
    ).resolves.toEqual({ settled: true });
    snapshot = await storeA.getSnapshot('pol-loop');
    expect(snapshot.day).toMatchObject({ usedTokens: 150, reservedTokens: 0, requests: 1 });
    expect(snapshot.month).toMatchObject({ usedTokens: 150, reservedTokens: 0, requests: 1 });

    // 重复结算 → 幂等 no-op：used 不二次累加。
    await expect(
      storeA.settle({ policyId: 'pol-loop', attemptId: attemptId(1), reservedTokens: 200, usedTokens: 150 })
    ).resolves.toEqual({ settled: false, reason: 'no_reservation' });
    snapshot = await storeA.getSnapshot('pol-loop');
    expect(snapshot.day).toMatchObject({ usedTokens: 150, reservedTokens: 0 });
  });

  it('预留幂等重入：同一 attemptId 二次 reserve → reentry=true 且不重复计数', async () => {
    const base = {
      policyId: 'pol-reentry',
      attemptId: attemptId(2),
      estTokens: 50,
      dayTokenLimit: 100,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    };
    await expect(storeA.reserve(base)).resolves.toEqual({ granted: true, reentry: false, nearLimit: [] });
    await expect(storeA.reserve(base)).resolves.toEqual({ granted: true, reentry: true, nearLimit: [] });

    const snapshot = await storeA.getSnapshot('pol-reentry');
    expect(snapshot.day).toMatchObject({ reservedTokens: 50, requests: 1 });
  });

  it('结算幂等按预留键：结算后再次 reserve 同一 attemptId 视为新预留（键已 DEL）', async () => {
    const base = {
      policyId: 'pol-relife',
      attemptId: attemptId(3),
      estTokens: 50,
      dayTokenLimit: 100,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    };
    await storeA.reserve(base);
    await storeA.settle({ policyId: 'pol-relife', attemptId: attemptId(3), reservedTokens: 50, usedTokens: 40 });
    // 结算释放预留键后，同 attemptId 的再次预留是新一次调用（计数重新走一遍）。
    // nearLimit=['day']：结算后 used=40，本预留 est=50，40+50=90 ≥ 80%×100 日阈值。
    await expect(storeA.reserve(base)).resolves.toEqual({ granted: true, reentry: false, nearLimit: ['day'] });
    const snapshot = await storeA.getSnapshot('pol-relife');
    expect(snapshot.day).toMatchObject({ usedTokens: 40, reservedTokens: 50, requests: 2 });
  });

  it('日上限拒绝：est 超过 dayTokenLimit → day_tokens 且不写任何计数', async () => {
    const outcome = await storeA.reserve({
      policyId: 'pol-daydeny',
      attemptId: attemptId(4),
      estTokens: 150,
      dayTokenLimit: 100,
      monthTokenLimit: 10_000,
      dayRequestLimit: 10,
      alertThresholdPct: 80,
    });
    expect(outcome).toEqual({ granted: false, reason: 'day_tokens', hardStop: ['day'] });
    const snapshot = await storeA.getSnapshot('pol-daydeny');
    expect(snapshot.day).toMatchObject({ usedTokens: 0, reservedTokens: 0, requests: 0 });
    expect(snapshot.month).toMatchObject({ usedTokens: 0, reservedTokens: 0, requests: 0 });
  });

  it('dayTokenLimit=0 → 恒拒绝（0=拒绝全部语义）', async () => {
    const outcome = await storeA.reserve({
      policyId: 'pol-zero',
      attemptId: attemptId(5),
      estTokens: 1,
      dayTokenLimit: 0,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    });
    expect(outcome).toEqual({ granted: false, reason: 'day_tokens', hardStop: ['day'] });
  });

  it('月上限拒绝：日上限宽、月上限窄 → month_tokens', async () => {
    const outcome = await storeA.reserve({
      policyId: 'pol-monthdeny',
      attemptId: attemptId(6),
      estTokens: 60,
      dayTokenLimit: 1000,
      monthTokenLimit: 50,
      dayRequestLimit: 10,
      alertThresholdPct: 80,
    });
    expect(outcome).toEqual({ granted: false, reason: 'month_tokens', hardStop: ['month'] });
    const snapshot = await storeA.getSnapshot('pol-monthdeny');
    expect(snapshot.day).toMatchObject({ reservedTokens: 0, requests: 0 });
  });

  it('月上限 null → 月窗口用量不限（日窗口独立判定）', async () => {
    // 月窗口预置大量用量（绕过 store 直接写 hash 语义等价于已结算历史）。
    const snapshot = await storeA.getSnapshot('pol-monthnull');
    const monthKey = `payg:budget:pol-monthnull:month:${snapshot.month.windowKey}`;
    await redisA.hset(monthKey, 'used_tokens', '999999');
    const outcome = await storeA.reserve({
      policyId: 'pol-monthnull',
      attemptId: attemptId(7),
      estTokens: 10,
      dayTokenLimit: 1000,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    });
    expect(outcome).toEqual({ granted: true, reentry: false, nearLimit: [] });
  });

  it('请求上限拒绝：dayRequestLimit=1 → 第二次 requests 拒绝', async () => {
    const base = {
      policyId: 'pol-reqdeny',
      dayTokenLimit: 10_000,
      monthTokenLimit: null,
      dayRequestLimit: 1,
      alertThresholdPct: 80,
    };
    await expect(storeA.reserve({ ...base, attemptId: attemptId(8), estTokens: 10 })).resolves.toMatchObject({
      granted: true,
    });
    const denied = await storeA.reserve({ ...base, attemptId: attemptId(9), estTokens: 10 });
    expect(denied).toEqual({ granted: false, reason: 'requests', hardStop: [] });
  });

  it('近限告警：预留后首次跨阈值 → nearLimit=[day]；同窗口第二次跨阈值被 SET NX 去重', async () => {
    const base = {
      policyId: 'pol-alert',
      dayTokenLimit: 100,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    };
    const first = (await storeA.reserve({ ...base, attemptId: attemptId(10), estTokens: 90 })) as Extract<
      ReserveOutcome,
      { granted: true }
    >;
    expect(first.nearLimit).toEqual(['day']);
    // 去重键已写（TTL 到窗口结束）。
    const snapshot = await storeA.getSnapshot('pol-alert');
    const alertKey = `payg:alert:pol-alert:day:${snapshot.day.windowKey}:near_limit`;
    expect(await redisA.get(alertKey)).toBe('1');
    expect(await redisA.ttl(alertKey)).toBeGreaterThan(0);

    // 结算清账后再预留同样跨阈值，但去重键仍在 → 不再触发（每窗口每级别一次）。
    await storeA.settle({ policyId: 'pol-alert', attemptId: attemptId(10), reservedTokens: 90, usedTokens: 0 });
    const second = (await storeA.reserve({ ...base, attemptId: attemptId(11), estTokens: 90 })) as Extract<
      ReserveOutcome,
      { granted: true }
    >;
    expect(second.nearLimit).toEqual([]);

    // 月窗口独立判定：月上限触发时 nearLimit 含 month。
    const monthBase = {
      policyId: 'pol-alert-month',
      dayTokenLimit: 1000,
      monthTokenLimit: 100,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    };
    const monthAlert = (await storeA.reserve({ ...monthBase, attemptId: attemptId(12), estTokens: 85 })) as Extract<
      ReserveOutcome,
      { granted: true }
    >;
    expect(monthAlert.nearLimit).toEqual(['month']);
  });

  it('硬停告警去重（tasks 4.4）：首次 day_tokens 拒绝 hardStop=[day]；同窗口再拒 hardStop=[]；请求上限拒绝不产硬停', async () => {
    const base = {
      policyId: 'pol-hardstop',
      attemptId: attemptId(13),
      estTokens: 60,
      dayTokenLimit: 50,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    };
    // 首次硬停：est 60 > day 50 → day_tokens 且 hardStop 含 day（NX 首胜）。
    const first = await storeA.reserve(base);
    expect(first).toEqual({ granted: false, reason: 'day_tokens', hardStop: ['day'] });
    const snapshot = await storeA.getSnapshot('pol-hardstop');
    const hardKey = `payg:alert:pol-hardstop:day:${snapshot.day.windowKey}:hard_stop`;
    expect(await redisA.get(hardKey)).toBe('1');
    expect(await redisA.ttl(hardKey)).toBeGreaterThan(0);

    // 同窗口第二次拒绝：去重键已在 → hardStop=[]（事件每窗口每级别至多一条）。
    const second = await storeA.reserve({ ...base, attemptId: attemptId(14) });
    expect(second).toEqual({ granted: false, reason: 'day_tokens', hardStop: [] });

    // 请求上限拒绝不产硬停（token 预算维度才有硬停事件）。
    const requestBase = {
      policyId: 'pol-hardstop-req',
      attemptId: attemptId(15),
      estTokens: 1,
      dayTokenLimit: 10_000,
      monthTokenLimit: null,
      dayRequestLimit: 1,
      alertThresholdPct: 80,
    };
    await storeA.reserve(requestBase);
    const requestDeny = await storeA.reserve({ ...requestBase, attemptId: attemptId(16) });
    expect(requestDeny).toEqual({ granted: false, reason: 'requests', hardStop: [] });
  });

  it('键 TTL：日键 ≤48h、预留键 ≤10 分钟、告警键 ≤窗口剩余（design 6.1）', async () => {
    await storeA.reserve({
      policyId: 'pol-ttl',
      attemptId: attemptId(13),
      estTokens: 90,
      dayTokenLimit: 100,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    });
    const snapshot = await storeA.getSnapshot('pol-ttl');
    const dayPttl = await redisA.pttl(`payg:budget:pol-ttl:day:${snapshot.day.windowKey}`);
    const monthPttl = await redisA.pttl(`payg:budget:pol-ttl:month:${snapshot.month.windowKey}`);
    const reservePttl = await redisA.pttl(`payg:reserve:${attemptId(13)}`);
    const alertPttl = await redisA.pttl(`payg:alert:pol-ttl:day:${snapshot.day.windowKey}:near_limit`);

    expect(dayPttl).toBeGreaterThan(0);
    expect(dayPttl).toBeLessThanOrEqual(PAYG_DAY_TTL_SECONDS * 1000);
    expect(monthPttl).toBeGreaterThan(0);
    expect(monthPttl).toBeLessThanOrEqual(37 * 24 * 3600 * 1000);
    expect(reservePttl).toBeGreaterThan(0);
    expect(reservePttl).toBeLessThanOrEqual(PAYG_RESERVE_TTL_MS);
    // 告警键 TTL ≤ 到窗口结束的毫秒数（+1s 取整余量）。
    const dayRemainingMs = Date.parse(snapshot.day.resetsAt) - Date.now();
    expect(alertPttl).toBeGreaterThan(0);
    expect(alertPttl).toBeLessThanOrEqual(dayRemainingMs + 1000);
  });

  it('kill switch：setKill → active 带 reason；clearKill → inactive', async () => {
    await storeA.setKill('integration drill');
    await expect(storeA.getKill()).resolves.toMatchObject({
      active: true,
      reason: 'integration drill',
    });
    await storeA.clearKill();
    await expect(storeA.getKill()).resolves.toEqual({ active: false, reason: null, setAtMs: null });
  });

  it('快照 resetsAt 是 UTC 次日/次月 00:00 的 ISO 串', async () => {
    const snapshot = await storeA.getSnapshot('pol-reset');
    expect(snapshot.day.resetsAt).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    expect(snapshot.month.resetsAt).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/);
    expect(Date.parse(snapshot.day.resetsAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(snapshot.month.resetsAt)).toBeGreaterThan(Date.now());
  });
});

describeRedis('双副本并发压满上限（tasks 4.2：两个 BudgetStore 两条连接共享同一 Redis）', () => {
  const REDIS_URL = process.env.REDIS_URL?.trim() ?? DEFAULT_REDIS_URL;
  let redisA: Redis;
  let redisB: Redis;
  let storeA: BudgetStore;
  let storeB: BudgetStore;

  beforeAll(async () => {
    // 一 store 一连接（identity-state-store 确立的装配铁律；跨连接并发正是生产形态）。
    redisA = new Redis(REDIS_URL);
    redisB = new Redis(REDIS_URL);
    storeA = new BudgetStore({ redis: redisA });
    storeB = new BudgetStore({ redis: redisB });
  });

  beforeEach(async () => {
    await deletePaygKeys(redisA);
  });

  afterAll(async () => {
    await redisA?.quit();
    await redisB?.quit();
  });

  it('两副本并发预留 10 个名额：恰 10 笔 granted，10 笔 denied，被拒请求零 provider 调用', async () => {
    const LIMIT = 100;
    const EST = 10;
    const TOTAL = 20; // 20 笔并发抢 10 个名额（10×10=100 恰好压满）。
    const policyId = 'pol-race';

    // provider 桩：编排器语义——granted 才发起付费调用（计数 +1），denied 不调用。
    const providerCalls = new Map<string, number>();
    const reserveOn = async (store: BudgetStore, n: number): Promise<ReserveOutcome> => {
      const outcome = await store.reserve({
        policyId,
        attemptId: attemptId(n),
        estTokens: EST,
        dayTokenLimit: LIMIT,
        monthTokenLimit: null,
        dayRequestLimit: null,
        alertThresholdPct: 80,
      });
      if (outcome.granted) providerCalls.set(attemptId(n), (providerCalls.get(attemptId(n)) ?? 0) + 1);
      return outcome;
    };

    // 两副本各 10 笔同时开跑（跨连接并发由 Lua 脚本原子性保护）。
    const results = await Promise.all(
      Array.from({ length: TOTAL }, (_, i) => reserveOn(i % 2 === 0 ? storeA : storeB, i))
    );

    const granted = results.filter((r): r is Extract<ReserveOutcome, { granted: true }> => r.granted);
    const denied = results.filter((r): r is Extract<ReserveOutcome, { granted: false }> => !r.granted);
    // 原子性核心断言：上限 100 / est 10 → 恰好 10 笔成功（绝不超发）。
    expect(granted).toHaveLength(10);
    expect(denied).toHaveLength(10);
    for (const d of denied) {
      expect(d.reason).toBe('day_tokens');
    }
    // 被拒请求不产生 provider 调用（桩计数为零）；获准请求恰好一次调用。
    expect(providerCalls.size).toBe(10);
    for (const [attempt, calls] of providerCalls) {
      expect(calls, attempt).toBe(1);
    }

    // 在途预留总量 = 100（≤ 上限 + 单请求预留上界 10 的不变量成立）。
    let snapshotA = await storeA.getSnapshot(policyId);
    let snapshotB = await storeB.getSnapshot(policyId);
    expect(snapshotA.day.usedTokens + snapshotA.day.reservedTokens).toBeLessThanOrEqual(LIMIT + EST);
    expect(snapshotA.day.usedTokens + snapshotA.day.reservedTokens).toBe(LIMIT);
    // 跨连接视图一致：副本 B 读到的计数与副本 A 相同。
    expect(snapshotB.day).toEqual(snapshotA.day);

    // 全部以 actual=5 结算：预留全部释放、used=50；不变量继续成立（已结算 50 ≤ 上限+上界）。
    // reserve 结果不携带 attemptId，用「预留键仍在」的集合反查获准请求逐笔结算。
    const liveReserveKeys = await redisA.keys(`${PAYG_KEY_PREFIX}reserve:*`);
    const liveAttemptIds = liveReserveKeys.map((key) => key.replace(`${PAYG_KEY_PREFIX}reserve:`, ''));
    expect(liveAttemptIds).toHaveLength(10);
    await Promise.all(
      liveAttemptIds.map((id) => storeA.settle({ policyId, attemptId: id, reservedTokens: EST, usedTokens: 5 }))
    );

    snapshotA = await storeA.getSnapshot(policyId);
    expect(snapshotA.day).toMatchObject({ usedTokens: 50, reservedTokens: 0, requests: 10 });
    expect(snapshotA.day.usedTokens + snapshotA.day.reservedTokens).toBeLessThanOrEqual(LIMIT + EST);
    snapshotB = await storeB.getSnapshot(policyId);
    expect(snapshotB.day).toEqual(snapshotA.day);
  });

  it('跨副本幂等重入：副本 A 预留后副本 B 用同 attemptId 预留 → reentry=true', async () => {
    const base = {
      policyId: 'pol-cross-reentry',
      attemptId: attemptId(50),
      estTokens: 20,
      dayTokenLimit: 100,
      monthTokenLimit: null,
      dayRequestLimit: null,
      alertThresholdPct: 80,
    };
    await expect(storeA.reserve(base)).resolves.toMatchObject({ granted: true, reentry: false });
    await expect(storeB.reserve(base)).resolves.toMatchObject({ granted: true, reentry: true });
    const snapshot = await storeA.getSnapshot('pol-cross-reentry');
    expect(snapshot.day).toMatchObject({ reservedTokens: 20, requests: 1 });
  });
});
