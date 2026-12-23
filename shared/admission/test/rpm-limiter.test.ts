import { describe, expect, it } from 'vitest';

import { RpmLimiter, type AdmissionRedis } from '@jupiter/admission';

/**
 * RpmLimiter 键构造与重试语义的假 Redis 打桩测试（brief Task 4 交付项）。
 *
 * 用纯内存异步函数模拟 scripts/rpm.lua 的真实语义（清窗 → ZCARD → 超限拒绝不写入 →
 * ZADD），不需要真实 Redis 容器；真正的脚本字节内容由 lua-scripts.test.ts 锚定，
 * 滑动窗口的存储层行为由 seat-router 集成套覆盖。本文件只钉两件纯逻辑事实：
 * 1. 键构造：`seat:rpm:{callerId}`（callerId 进键，member 不含任何客户端输入）；
 * 2. 失败语义：脚本失败快速重试一次且复用同一 member（两次尝试是同一次消费），
 *    被拒绝的请求不计入窗口并携带秒级 retryAfter。
 */

/** 与 src/admission/rpm-limiter.ts 的私有常量 WINDOW_MS 一致（60 秒滑动窗口）。 */
const WINDOW_MS = 60_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RpmCall {
  key: string;
  nowMs: number;
  windowMs: number;
  limit: number;
  member: string;
}

/** 假 Redis：ZSET 内存实现 + 调用登记；failNextCalls 模拟命令超时注入快速重试路径。 */
function createFakeRpmRedis(options: { failNextCalls?: number } = {}) {
  const calls: RpmCall[] = [];
  const windows = new Map<string, { member: string; score: number }[]>();
  let failNext = options.failNextCalls ?? 0;

  const redis = {
    // 签名与 AdmissionRedis['rpmConsume'] 一致：(key, now, window, limit, member) → [allowed, retryAfter]
    async rpmConsume(
      key: string,
      nowMs: number,
      windowMs: number,
      limit: number,
      member: string
    ): Promise<[number, number]> {
      calls.push({ key, nowMs, windowMs, limit, member });
      if (failNext > 0) {
        failNext -= 1;
        throw new Error('fake redis command timeout');
      }
      // 模拟 rpm.lua：清理窗口外成员（ZREMRANGEBYSCORE）→ ZCARD → 超限拒绝且不写入 → ZADD。
      const entries = (windows.get(key) ?? []).filter((entry) => entry.score > nowMs - windowMs);
      if (entries.length >= limit) {
        const earliest = entries.reduce((min, entry) => Math.min(min, entry.score), Infinity);
        windows.set(key, entries);
        return [0, Math.max(1, Math.ceil((earliest + windowMs - nowMs) / 1000))];
      }
      entries.push({ member, score: nowMs });
      windows.set(key, entries);
      return [1, 0];
    },
  };

  return { redis: redis as Pick<AdmissionRedis, 'rpmConsume'>, calls, windows };
}

describe('RpmLimiter 键构造与重试语义（假 Redis 桩）', () => {
  it('键构造为 seat:rpm:{callerId}，member 是服务端生成的 UUID（客户端可控输入不进键）', async () => {
    const { redis, calls } = createFakeRpmRedis();
    const limiter = new RpmLimiter({ redis });

    const result = await limiter.consume('caller-a', 10, 1_000_000);

    expect(result).toEqual({ allowed: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.key).toBe('seat:rpm:caller-a');
    expect(calls[0]?.windowMs).toBe(WINDOW_MS);
    expect(calls[0]?.limit).toBe(10);
    expect(calls[0]?.member).toMatch(UUID_PATTERN);
  });

  it('不同 caller 使用不同键（键内含 callerId 实现 caller 间隔离）', async () => {
    const { redis, calls, windows } = createFakeRpmRedis();
    const limiter = new RpmLimiter({ redis });

    await limiter.consume('caller-a', 10, 1_000_000);
    await limiter.consume('caller-b', 10, 1_000_000);

    expect(calls.map((call) => call.key)).toEqual(['seat:rpm:caller-a', 'seat:rpm:caller-b']);
    expect(windows.get('seat:rpm:caller-a')).toHaveLength(1);
    expect(windows.get('seat:rpm:caller-b')).toHaveLength(1);
  });

  it('超限拒绝携带秒级 retryAfter（按最早成员距窗口释放计算），被拒请求不计入窗口', async () => {
    const { redis, calls, windows } = createFakeRpmRedis();
    const limiter = new RpmLimiter({ redis });
    const t0 = 1_000_000;

    expect(await limiter.consume('caller-a', 2, t0)).toEqual({ allowed: true });
    expect(await limiter.consume('caller-a', 2, t0 + 1_000)).toEqual({ allowed: true });

    const rejected = await limiter.consume('caller-a', 2, t0 + 2_000);
    // 最早成员 score=t0，retry = ceil((t0 + 60000 - (t0+2000)) / 1000) = 58。
    expect(rejected).toEqual({ allowed: false, retryAfter: 58 });
    // 拒绝路径不写入：窗口内仍只有前两次请求，被拒 member 未进窗口。
    expect(windows.get('seat:rpm:caller-a')).toHaveLength(2);
    expect(calls).toHaveLength(3);
  });

  it('脚本失败快速重试一次且复用同一 member（两次尝试语义上是同一次消费）', async () => {
    const { redis, calls, windows } = createFakeRpmRedis({ failNextCalls: 1 });
    const limiter = new RpmLimiter({ redis });

    const result = await limiter.consume('caller-a', 10, 1_000_000);

    expect(result).toEqual({ allowed: true });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.member).toBe(calls[1]?.member);
    expect(calls[0]?.key).toBe(calls[1]?.key);
    // 重试成功后窗口内只有一条：同 member 幂等，不重复占用名额。
    expect(windows.get('seat:rpm:caller-a')).toHaveLength(1);
  });
});
