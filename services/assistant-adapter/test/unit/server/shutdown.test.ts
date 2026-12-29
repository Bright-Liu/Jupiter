import { describe, expect, it, vi } from 'vitest';

import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

import { shutdownAdapter, type ShutdownTargets } from '../../../src/server/shutdown.js';

/**
 * 优雅关闭序列单元测试（spec 3.3、brief Task 8）。
 *
 * shutdownAdapter 是纯编排函数：用假 server/app/redis/pool 记录调用序列、
 * 注入单步故障，断言顺序（server.close → app.close → redis.close → pool.end）
 * 与「单步失败不阻断后续步骤」。真实资源的关闭语义由各资源自身保证：
 * closeAdmissionRedis 的 quit/disconnect 分支在共享包测试覆盖，这里只钉
 * 它被第 3 步调用的位置；Fastify app.close 与 pg Pool.end 的行为由各自上游保证。
 */

/** 记录调用序列的假目标集合。 */
interface FakeTargets {
  targets: ShutdownTargets;
  /** 按发生顺序记录的步骤名。 */
  calls: string[];
}

/** 构造全部成功的假件；可用 overrides 替换某一步的行为或注入故障。 */
function createFakeTargets(overrides: {
  appClose?: (calls: string[]) => Promise<void>;
  redisQuit?: () => Promise<void>;
  redisDisconnect?: () => void;
  poolEnd?: (calls: string[]) => Promise<void>;
  /** 注入台账 writer（tasks 2.4 的 ledger.close 步骤）及其可选故障。 */
  ledgerWriter?: { closeError?: Error };
  /** 注入 OAuth 刷新运行时（add-ge-credential-refresh tasks 2.6 的 oauth.close 步骤）。 */
  oauth?: { closeError?: Error };
} = {}): FakeTargets {
  const calls: string[] = [];
  const targets: ShutdownTargets = {
    server: {
      close(callback?: (err?: Error) => void): unknown {
        calls.push('server.close');
        callback?.();
        return undefined;
      },
    },
    app: {
      async close() {
        if (overrides.appClose) {
          await overrides.appClose(calls);
          return;
        }
        calls.push('app.close');
      },
    },
    ...(overrides.ledgerWriter !== undefined
      ? {
          ledgerWriter: {
            close: async () => {
              if (overrides.ledgerWriter?.closeError !== undefined) {
                throw overrides.ledgerWriter.closeError;
              }
              calls.push('ledger.close');
            },
          },
        }
      : {}),
    ...(overrides.oauth !== undefined
      ? {
          oauth: {
            close: async () => {
              if (overrides.oauth?.closeError !== undefined) {
                throw overrides.oauth.closeError;
              }
              calls.push('oauth.close');
            },
          },
        }
      : {}),
    redis: {
      quit: async () => {
        if (overrides.redisQuit) {
          await overrides.redisQuit();
          return;
        }
        calls.push('redis.close');
      },
      disconnect: (): void => {
        if (overrides.redisDisconnect) overrides.redisDisconnect();
      },
    } as unknown as Redis,
    pool: {
      async end() {
        if (overrides.poolEnd) {
          await overrides.poolEnd(calls);
          return;
        }
        calls.push('pool.end');
      },
    } as unknown as Pool,
  };
  return { targets, calls };
}

describe('shutdownAdapter 关闭序列（spec 3.3、brief Task 8）', () => {
  it('按固定顺序执行：server.close → app.close → redis.close → pool.end，全部成功', async () => {
    const { targets, calls } = createFakeTargets();

    const results = await shutdownAdapter(targets);

    expect(calls).toEqual(['server.close', 'app.close', 'redis.close', 'pool.end']);
    expect(results).toEqual([
      { step: 'server.close', ok: true },
      { step: 'app.close', ok: true },
      { step: 'redis.close', ok: true },
      { step: 'pool.end', ok: true },
    ]);
  });

  it('app.close 抛错不阻断后续：redis.close 与 pool.end 仍执行，该步结果 ok=false', async () => {
    const { targets, calls } = createFakeTargets({
      appClose: async () => {
        throw new Error('in-flight request hang');
      },
    });

    const results = await shutdownAdapter(targets);

    // 顺序保持：失败的一步也占据它的次序位置，后续步骤照常。
    expect(calls).toEqual(['server.close', 'redis.close', 'pool.end']);
    expect(results.find((r) => r.step === 'app.close')).toEqual({
      step: 'app.close',
      ok: false,
      error: 'in-flight request hang',
    });
    expect(results.find((r) => r.step === 'redis.close')?.ok).toBe(true);
    expect(results.find((r) => r.step === 'pool.end')?.ok).toBe(true);
  });

  it('server.close 回调错误 → 该步 ok=false，其余步骤照常（服务未在监听时也能走完序列）', async () => {
    const { targets, calls } = createFakeTargets();
    // 直接替换 close：回调收到「服务未在监听」形态的错误（ERR_SERVER_NOT_RUNNING 语义）。
    targets.server.close = (callback?: (err?: Error) => void): unknown => {
      calls.push('server.close');
      callback?.(new Error('Server is not running.'));
      return undefined;
    };

    const results = await shutdownAdapter(targets);

    expect(calls).toEqual(['server.close', 'app.close', 'redis.close', 'pool.end']);
    expect(results[0]).toEqual({ step: 'server.close', ok: false, error: 'Server is not running.' });
    expect(results[1]?.ok).toBe(true);
    expect(results[3]?.ok).toBe(true);
  });

  it('redis.quit 拒绝时走 closeAdmissionRedis 的 disconnect 分支且不阻断 pool.end', async () => {
    const disconnect = vi.fn();
    const { targets, calls } = createFakeTargets({
      redisQuit: () => Promise.reject(new Error('connection broken')),
      redisDisconnect: () => {
        disconnect();
        calls.push('redis.disconnect');
      },
    });

    const results = await shutdownAdapter(targets);

    // closeAdmissionRedis：quit 失败 → disconnect 兜底，第 3 步仍算完成。
    expect(calls).toEqual(['server.close', 'app.close', 'redis.disconnect', 'pool.end']);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(results.find((r) => r.step === 'redis.close')?.ok).toBe(true);
    expect(results.find((r) => r.step === 'pool.end')?.ok).toBe(true);
  });

  it('pool.end 抛错 → 最后一步 ok=false 且错误摘要经脱敏（凭证形态片段替换为 [REDACTED]）', async () => {
    const { targets } = createFakeTargets({
      poolEnd: async () => {
        throw new Error('pool end failed after Authorization: Bearer abcdef123456');
      },
    });

    const results = await shutdownAdapter(targets);

    const last = results[results.length - 1];
    expect(last?.step).toBe('pool.end');
    expect(last?.ok).toBe(false);
    expect(last?.error).toBe('pool end failed after [REDACTED]');
  });

  it('非 Error 抛出物也能收敛为字符串错误摘要（防御：关闭期异常不炸进程）', async () => {
    const { targets } = createFakeTargets({
      appClose: async () => {
        throw 'string-thrown';
      },
    });

    const results = await shutdownAdapter(targets);

    expect(results.find((r) => r.step === 'app.close')).toEqual({
      step: 'app.close',
      ok: false,
      error: 'string-thrown',
    });
  });
});

describe('shutdownAdapter 台账步骤（complete-ledger-pipeline tasks 2.4）', () => {
  it('注入 ledgerWriter：五步顺序 server → app → ledger → redis → pool', async () => {
    const { targets, calls } = createFakeTargets({ ledgerWriter: {} });

    const results = await shutdownAdapter(targets);

    expect(calls).toEqual(['server.close', 'app.close', 'ledger.close', 'redis.close', 'pool.end']);
    expect(results.map((r) => r.step)).toEqual([
      'server.close',
      'app.close',
      'ledger.close',
      'redis.close',
      'pool.end',
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it('ledger.close 抛错不阻断后续：redis 与 pool 照常关闭', async () => {
    const { targets, calls } = createFakeTargets({
      ledgerWriter: { closeError: new Error('ledger drain timeout') },
    });

    const results = await shutdownAdapter(targets);

    expect(calls).toEqual(['server.close', 'app.close', 'redis.close', 'pool.end']);
    expect(results.find((r) => r.step === 'ledger.close')).toEqual({
      step: 'ledger.close',
      ok: false,
      error: 'ledger drain timeout',
    });
    expect(results.find((r) => r.step === 'redis.close')?.ok).toBe(true);
    expect(results.find((r) => r.step === 'pool.end')?.ok).toBe(true);
  });
});

describe('shutdownAdapter OAuth 停机步骤（add-ge-credential-refresh tasks 2.6）', () => {
  it('注入 oauth：六步顺序 server → app → ledger → oauth → redis → pool（oauth 在 redis 之前）', async () => {
    const { targets, calls } = createFakeTargets({ ledgerWriter: {}, oauth: {} });

    const results = await shutdownAdapter(targets);

    expect(calls).toEqual([
      'server.close',
      'app.close',
      'ledger.close',
      'oauth.close',
      'redis.close',
      'pool.end',
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it('oauth.close 抛错不阻断后续：redis 与 pool 照常关闭，该步 ok=false', async () => {
    const { targets, calls } = createFakeTargets({
      oauth: { closeError: new Error('provider close failed') },
    });

    const results = await shutdownAdapter(targets);

    expect(calls).toEqual(['server.close', 'app.close', 'redis.close', 'pool.end']);
    expect(results.find((r) => r.step === 'oauth.close')).toEqual({
      step: 'oauth.close',
      ok: false,
      error: 'provider close failed',
    });
    expect(results.find((r) => r.step === 'redis.close')?.ok).toBe(true);
    expect(results.find((r) => r.step === 'pool.end')?.ok).toBe(true);
  });
});
