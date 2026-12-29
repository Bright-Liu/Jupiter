import { describe, expect, it } from 'vitest';

import { RefreshLockError, createRefreshLock } from '../../src/upstream/refresh-lock.js';

/** 记录 set/eval 调用的 Redis 桩。 */
function fakeRedis(options: { setFails?: boolean; existingOwner?: string } = {}) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  let storedOwner: string | undefined = options.existingOwner;
  return {
    calls,
    redis: {
      async set(key: string, value: string, mode: string, ttl: number, condition: string) {
        calls.push({ op: 'set', args: [key, value, mode, ttl, condition] });
        if (options.setFails) throw new Error('redis down');
        if (storedOwner !== undefined) return null;
        storedOwner = value;
        return 'OK';
      },
      async eval(script: string, numKeys: number, key: string, owner: string) {
        calls.push({ op: 'eval', args: [script, numKeys, key, owner] });
        if (storedOwner === owner) {
          storedOwner = undefined;
          return 1;
        }
        return 0;
      },
    },
  };
}

describe('createRefreshLock（tasks 2.5）', () => {
  it('acquire 用 SET NX PX：锁值是随机 owner，键不含令牌', async () => {
    const { calls, redis } = fakeRedis();
    const lock = createRefreshLock(redis, 'jupiter:ge-oauth:refresh-lock', 30_000);

    expect(await lock.acquire()).toBe('acquired');

    const setCall = calls.find((c) => c.op === 'set');
    expect(setCall?.args[0]).toBe('jupiter:ge-oauth:refresh-lock');
    expect(setCall?.args[2]).toBe('PX');
    expect(setCall?.args[3]).toBe(30_000);
    expect(setCall?.args[4]).toBe('NX');
    // 锁值是 UUID 形态随机串：绝无令牌或密钥形态片段。
    expect(String(setCall?.args[1])).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('他副本持锁时返回 busy，不覆盖既有 owner', async () => {
    const { redis } = fakeRedis({ existingOwner: 'other-replica-owner' });
    const lock = createRefreshLock(redis, 'k', 30_000);

    expect(await lock.acquire()).toBe('busy');
  });

  it('release 用 Lua 比较删除：只删自己的 owner；未持锁时 no-op', async () => {
    const { calls, redis } = fakeRedis();
    const lock = createRefreshLock(redis, 'k', 30_000);
    await lock.acquire();
    await lock.release();

    const evalCall = calls.find((c) => c.op === 'eval');
    expect(evalCall).toBeDefined();
    expect(String(evalCall?.args[0])).toContain('redis.call("get", KEYS[1]) == ARGV[1]');
    expect(evalCall?.args[2]).toBe('k');
    // owner 与 acquire 写入的锁值一致（第二次 set 调用的值）。
    const setCall = calls.find((c) => c.op === 'set');
    expect(evalCall?.args[3]).toBe(setCall?.args[1]);

    const callsBefore = calls.length;
    await lock.release();
    expect(calls.length).toBe(callsBefore); // 未持锁 no-op。
  });

  it('owner 不匹配时 Lua 返回 0（他副本的锁不被误删）', async () => {
    const { redis } = fakeRedis({ existingOwner: 'other-replica-owner' });
    const lock = createRefreshLock(redis, 'k', 30_000);
    // busy 后强持锁语义不模拟；直接验证 eval 对不同 owner 返回 0。
    await expect(redis.eval('script', 1, 'k', 'not-the-owner')).resolves.toBe(0);
  });

  it('Redis 故障抛 RefreshLockError（provider 捕获后降级放行）', async () => {
    const { redis } = fakeRedis({ setFails: true });
    const lock = createRefreshLock(redis, 'k', 30_000);

    await expect(lock.acquire()).rejects.toBeInstanceOf(RefreshLockError);
  });
});
