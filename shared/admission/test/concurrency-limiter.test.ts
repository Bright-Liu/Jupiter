import { describe, expect, it } from 'vitest';

import { ConcurrencyLimiter, type AdmissionRedis, type LimiterEventLogger } from '@jupiter/admission';

/**
 * ConcurrencyLimiter 键构造与租约语义的假 Redis 打桩测试（brief Task 4 交付项）。
 *
 * 用纯内存异步函数模拟 scripts/concurrency.lua 与 concurrency-renew.lua 的真实语义
 * （清理过期 field → HLEN → 超限拒绝不写入 → HSET+PEXPIRE；HEXISTS 守卫续约），不需要
 * 真实 Redis 容器；脚本字节内容由 lua-scripts.test.ts 锚定，存储层行为由 seat-router
 * 集成套覆盖。本文件只钉纯逻辑事实：
 * 1. 键构造：`seat:conc:{callerId}`，hash field 是服务端生成的 leaseId（UUID 形态）；
 * 2. 失败语义：脚本失败快速重试一次且复用同一 leaseId；release 幂等不抛、失败只 warn；
 * 3. 心跳：续期返回 0（租约已不存在）即停止，绝不复活已释放租约。
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface AcquireCall {
  key: string;
  nowMs: number;
  ttlMs: number;
  limit: number;
  leaseId: string;
}

interface RenewCall {
  key: string;
  leaseId: string;
  newExpireAt: number;
  ttlMs: number;
}

interface HdelCall {
  key: string;
  field: string;
}

interface CapturedWarn {
  obj: object;
  msg: string;
}

function captureWarns(): { logger: LimiterEventLogger; warns: CapturedWarn[] } {
  const warns: CapturedWarn[] = [];
  return {
    warns,
    logger: {
      warn(obj: object, msg: string): void {
        warns.push({ obj, msg });
      },
    },
  };
}

/** 假 Redis：HASH 内存实现 + 调用登记；failNextAcquire 注入快速重试路径，hdelShouldThrow 注入释放失败路径。 */
function createFakeConcurrencyRedis(
  options: { failNextAcquire?: number; hdelShouldThrow?: boolean } = {}
) {
  const acquireCalls: AcquireCall[] = [];
  const renewCalls: RenewCall[] = [];
  const hdelCalls: HdelCall[] = [];
  /** key → (field=leaseId → value=过期毫秒时间)，与脚本约定一致。 */
  const hashes = new Map<string, Map<string, number>>();
  let failNext = options.failNextAcquire ?? 0;

  const redis = {
    async concurrencyAcquire(
      key: string,
      nowMs: number,
      ttlMs: number,
      limit: number,
      leaseId: string
    ): Promise<[number, number]> {
      acquireCalls.push({ key, nowMs, ttlMs, limit, leaseId });
      if (failNext > 0) {
        failNext -= 1;
        throw new Error('fake redis command timeout');
      }
      // 模拟 concurrency.lua：清理过期 field（value <= now）→ HLEN → 超限拒绝且不写入 → HSET。
      const hash = hashes.get(key) ?? new Map<string, number>();
      for (const [field, expireAt] of [...hash]) {
        if (expireAt <= nowMs) hash.delete(field);
      }
      if (hash.size >= limit) {
        const earliest = Math.min(...hash.values());
        hashes.set(key, hash);
        return [0, Math.max(1, Math.ceil((earliest - nowMs) / 1000))];
      }
      hash.set(leaseId, nowMs + ttlMs);
      hashes.set(key, hash);
      return [1, 0];
    },
    async concurrencyRenew(
      key: string,
      leaseId: string,
      newExpireAt: number,
      ttlMs: number
    ): Promise<number> {
      renewCalls.push({ key, leaseId, newExpireAt, ttlMs });
      // 模拟 concurrency-renew.lua：HEXISTS 守卫，release 之后的续期绝不复活租约。
      const hash = hashes.get(key);
      if (!hash?.has(leaseId)) return 0;
      hash.set(leaseId, newExpireAt);
      return 1;
    },
    async hdel(key: string, field: string): Promise<number> {
      hdelCalls.push({ key, field });
      if (options.hdelShouldThrow) throw new Error('fake redis connection lost');
      return hashes.get(key)?.delete(field) ? 1 : 0;
    },
  };

  return {
    redis: redis as Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'>,
    acquireCalls,
    renewCalls,
    hdelCalls,
    hashes,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition not met in time');
    await sleep(5);
  }
}

describe('ConcurrencyLimiter 键构造与租约语义（假 Redis 桩）', () => {
  it('键构造为 seat:conc:{callerId}，hash field 是服务端生成的 UUID 形态 leaseId', async () => {
    const { redis, acquireCalls, hashes } = createFakeConcurrencyRedis();
    const limiter = new ConcurrencyLimiter({ redis });

    const result = await limiter.acquire('caller-a', 5, 1_000_000);

    expect(result.allowed).toBe(true);
    if (!result.allowed) throw new Error('unreachable');
    expect(acquireCalls).toHaveLength(1);
    expect(acquireCalls[0]?.key).toBe('seat:conc:caller-a');
    expect(acquireCalls[0]?.limit).toBe(5);
    // field 由限制器内部生成（不可预测 UUID），绝不接受调用方传入。
    expect(result.leaseId).toMatch(UUID_PATTERN);
    const hash = hashes.get('seat:conc:caller-a');
    expect([...(hash?.keys() ?? [])]).toEqual([result.leaseId]);
    // value = 过期毫秒时间（now + TTL）。
    expect(hash?.get(result.leaseId)).toBe(1_000_000 + 900_000);
  });

  it('不同 caller 的 acquire 使用不同键与不同 leaseId', async () => {
    const { redis, acquireCalls } = createFakeConcurrencyRedis();
    const limiter = new ConcurrencyLimiter({ redis });

    const first = await limiter.acquire('caller-a', 5, 1_000_000);
    const second = await limiter.acquire('caller-b', 5, 1_000_000);

    expect(first.allowed && second.allowed).toBe(true);
    if (first.allowed && second.allowed) {
      expect(first.leaseId).not.toBe(second.leaseId);
    }
    expect(acquireCalls.map((call) => call.key)).toEqual(['seat:conc:caller-a', 'seat:conc:caller-b']);
  });

  it('超限拒绝携带秒级 retryAfter，被拒 acquire 不写入 field', async () => {
    const { redis, acquireCalls, hashes } = createFakeConcurrencyRedis();
    // 短 TTL 注入只为让 retryAfter 数值确定（默认 15 分钟同样可算，但数字大）。
    const limiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 60_000 });
    const t0 = 1_000_000;

    const first = await limiter.acquire('caller-a', 1, t0);
    const rejected = await limiter.acquire('caller-a', 1, t0 + 1_000);

    expect(first.allowed).toBe(true);
    // 最早租约过期时间 = t0 + 60000，retry = ceil((t0+60000 - (t0+1000)) / 1000) = 59。
    expect(rejected).toEqual({ allowed: false, retryAfter: 59 });
    expect(hashes.get('seat:conc:caller-a')?.size).toBe(1);
    expect(acquireCalls).toHaveLength(2);
  });

  it('脚本失败快速重试一次且复用同一 leaseId（两次尝试幂等重写同一 field）', async () => {
    const { redis, acquireCalls, hashes } = createFakeConcurrencyRedis({ failNextAcquire: 1 });
    const limiter = new ConcurrencyLimiter({ redis });

    const result = await limiter.acquire('caller-a', 5, 1_000_000);

    expect(result.allowed).toBe(true);
    expect(acquireCalls).toHaveLength(2);
    expect(acquireCalls[0]?.leaseId).toBe(acquireCalls[1]?.leaseId);
    expect(acquireCalls[0]?.key).toBe(acquireCalls[1]?.key);
    expect(hashes.get('seat:conc:caller-a')?.size).toBe(1);
  });

  it('release 幂等不抛：重复 HDEL 同一 field，第二次删除不存在的 field 也不报错', async () => {
    const { redis, hdelCalls, hashes } = createFakeConcurrencyRedis();
    const limiter = new ConcurrencyLimiter({ redis });
    const acquired = await limiter.acquire('caller-a', 5, 1_000_000);
    if (!acquired.allowed) throw new Error('unreachable');

    await expect(limiter.release('caller-a', acquired.leaseId)).resolves.toBeUndefined();
    await expect(limiter.release('caller-a', acquired.leaseId)).resolves.toBeUndefined();

    expect(hdelCalls).toEqual([
      { key: 'seat:conc:caller-a', field: acquired.leaseId },
      { key: 'seat:conc:caller-a', field: acquired.leaseId },
    ]);
    expect(hashes.get('seat:conc:caller-a')?.size).toBe(0);
  });

  it('release 失败不向调用方抛错：重试后放弃并记录 warn（漏释放由 TTL 兜底）', async () => {
    const { redis, hdelCalls } = createFakeConcurrencyRedis({ hdelShouldThrow: true });
    const { logger, warns } = captureWarns();
    const limiter = new ConcurrencyLimiter({ redis, logger });

    await expect(limiter.release('caller-a', 'lease-1')).resolves.toBeUndefined();

    // 快速重试一次后放弃：两次 HDEL 尝试，一条 warn 结构化登记（含 caller_id 与 lease_id）。
    expect(hdelCalls).toHaveLength(2);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toMatchObject({ caller_id: 'caller-a', lease_id: 'lease-1' });
  });

  it('心跳续期返回 0（租约已不存在）时自行停止，绝不复活租约', async () => {
    const { redis, renewCalls } = createFakeConcurrencyRedis();
    const limiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 1_000, renewIntervalMs: 10 });

    const stop = limiter.startHeartbeat('caller-a', 'already-released-lease');
    // 第一次续期命中 HEXISTS 守卫返回 0 → 心跳停止。
    await waitFor(() => renewCalls.length >= 1);
    expect(renewCalls[0]?.key).toBe('seat:conc:caller-a');
    expect(renewCalls[0]?.leaseId).toBe('already-released-lease');
    expect(renewCalls[0]?.ttlMs).toBe(1_000);

    await sleep(120);
    expect(renewCalls.length).toBe(1);
    stop();
  });

  it('续期成功（返回 1）时心跳持续运行，stop 后停止且 stop 幂等', async () => {
    const { redis, renewCalls, hashes } = createFakeConcurrencyRedis();
    const limiter = new ConcurrencyLimiter({ redis, leaseTtlMs: 1_000, renewIntervalMs: 10 });
    const acquired = await limiter.acquire('caller-a', 5, Date.now());
    if (!acquired.allowed) throw new Error('unreachable');

    const stop = limiter.startHeartbeat('caller-a', acquired.leaseId);
    await waitFor(() => renewCalls.length >= 3);
    stop();
    stop(); // 幂等：重复调用不抛错。
    const countAtStop = renewCalls.length;
    await sleep(80);
    expect(renewCalls.length).toBe(countAtStop);
    // 续期重写 value（新的过期毫秒时间），键级 TTL 同步刷新由脚本内 PEXPIRE 承担。
    const hash = hashes.get('seat:conc:caller-a');
    expect(hash?.get(acquired.leaseId)).toBe(renewCalls.at(-1)?.newExpireAt);
  });
});
