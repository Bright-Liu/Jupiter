/**
 * 跨副本刷新互斥锁（add-ge-credential-refresh tasks 2.5 / design D4）。
 *
 * SET NX PX 取锁 + Lua 比较持有者删除释放。锁值是随机 owner 标识（crypto 随机），
 * 键与值都不含任何令牌（ADR-007 红线：Redis 不存 OAuth 明文/refresh token）。
 * 双副本同用一个 refresh_token 轮换会互踩 invalid_grant；持锁副本刷新+回写期间，
 * 非持锁副本等待（见 provider 的 waitForHolder）。
 *
 * 复用准入限流的同一 Redis 实例（ioredis）；这里只依赖 set/eval 两个命令的
 * 结构类型，测试注入桩即可，不需要真 Redis。Redis 故障抛 RefreshLockError，
 * provider 侧降级为无锁继续（回写侧 resourceVersion CAS 兜底）。
 */

import { randomUUID } from 'node:crypto';

/** provider 持锁等待所需的 Redis 命令子集（结构类型，ioredis 实例天然满足）。 */
export interface LockRedisCommands {
  set(key: string, value: string, mode: 'PX', ttlMs: number, condition: 'NX'): Promise<'OK' | null>;
  eval(script: string, numKeys: number, key: string, owner: string): Promise<number>;
}

/** Redis 故障：调用方（provider）捕获后降级放行。 */
export class RefreshLockError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'RefreshLockError';
  }
}

/** 释放锁的 Lua：只删自己的锁（owner 不匹配不删，防误删他副本持锁）。 */
const RELEASE_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

export interface RefreshLockHandle {
  release(): Promise<void>;
}

export interface RefreshLock {
  acquire(): Promise<'acquired' | 'busy'>;
  release(): Promise<void>;
}

/** 锁键名（design D4 固定值；不含命名空间以外的身份维度——v1 单身份）。 */
export const GE_REFRESH_LOCK_KEY = 'jupiter:ge-oauth:refresh-lock';

export function createRefreshLock(redis: LockRedisCommands, key: string, ttlMs: number): RefreshLock {
  let owner: string | null = null;

  return {
    async acquire(): Promise<'acquired' | 'busy'> {
      owner = randomUUID();
      let result: 'OK' | null;
      try {
        result = await redis.set(key, owner, 'PX', ttlMs, 'NX');
      } catch (error: unknown) {
        owner = null;
        throw new RefreshLockError(
          `redis set nx failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      }
      if (result !== 'OK') {
        owner = null;
        return 'busy';
      }
      return 'acquired';
    },

    async release(): Promise<void> {
      const current = owner;
      owner = null;
      if (current === null) return;
      try {
        await redis.eval(RELEASE_SCRIPT, 1, key, current);
      } catch {
        // 释放失败只影响锁提前过期的时间窗（TTL 兜底），不抛出中断刷新流程。
      }
    },
  };
}
