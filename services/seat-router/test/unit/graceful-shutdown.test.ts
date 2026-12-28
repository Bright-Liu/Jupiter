import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Pool } from 'pg';

import { createShutdownRunner, registerShutdownSignals } from '../../src/server.js';
import type { SchedulingBackgroundComponents, ShutdownComponents } from '../../src/server.js';

/**
 * 优雅停机单测：不拉真实端口与真实存储，全部用注入桩。
 * 覆盖关停顺序（app → 两条 Redis → pool）、单条 Redis quit 失败不阻断、
 * 幂等（二次调用不重复执行）与 SIGTERM/SIGINT 信号挂载（触发一次、自摘监听）。
 */

interface Harness {
  components: ShutdownComponents;
  /** 各桩被调用的先后顺序，供顺序断言。 */
  calls: string[];
  /** 关停过程中的 warn 日志（Redis quit 失败路径断言用）。 */
  warn: ReturnType<typeof vi.fn>;
}

/** 派发栈后台运行时桩：stop 记录调用，可配 redis（quit 可编程失败）。 */
function makeSchedulingBackground(
  calls: string[],
  options: { failBackgroundRedisQuit?: boolean } = {}
): SchedulingBackgroundComponents {
  return {
    stop: () => {
      calls.push('scheduling-background.stop');
    },
    redis: {
      quit: async () => {
        if (options.failBackgroundRedisQuit) throw new Error('connection broken');
        calls.push('scheduling-background.redis.quit');
        return 'OK';
      },
      disconnect: () => {
        calls.push('scheduling-background.redis.disconnect');
      },
    },
  };
}

/** 组装注入桩：默认全部成功；failAdmissionRedisQuit 让准入 Redis 的 quit 抛错（连接已坏形态）。 */
function makeHarness(options: {
  failAdmissionRedisQuit?: boolean;
  failBackgroundRedisQuit?: boolean;
  withBackground?: boolean;
  withSchedulingRedis?: boolean;
  withCapacityMetricsStop?: boolean;
} = {}): Harness {
  const calls: string[] = [];
  const warn = vi.fn();
  const components: ShutdownComponents = {
    app: {
      close: async () => {
        calls.push('app.close');
      },
    },
    ...(options.withCapacityMetricsStop
      ? {
          stopCapacityMetrics: () => {
            calls.push('capacity-metrics.stop');
          },
        }
      : {}),
    admissionRedis: {
      quit: async () => {
        if (options.failAdmissionRedisQuit) throw new Error('connection broken');
        calls.push('admission-redis.quit');
        return 'OK';
      },
      disconnect: () => {
        calls.push('admission-redis.disconnect');
      },
    },
    capacityRedis: {
      quit: async () => {
        calls.push('capacity-redis.quit');
        return 'OK';
      },
      disconnect: () => {
        calls.push('capacity-redis.disconnect');
      },
    },
    ...(options.withSchedulingRedis
      ? {
          schedulingRedis: {
            quit: async () => {
              calls.push('scheduling-redis.quit');
              return 'OK';
            },
            disconnect: () => {
              calls.push('scheduling-redis.disconnect');
            },
          },
        }
      : {}),
    ...(options.withBackground ? { schedulingBackground: makeSchedulingBackground(calls, options) } : {}),
    pool: {
      end: async () => {
        calls.push('pool.end');
      },
    } as unknown as Pool,
    logger: { warn },
  };
  return { components, calls, warn };
}

describe('createShutdownRunner', () => {
  it('shuts down in order: app close, admission redis, capacity redis, pool end', async () => {
    const { components, calls } = makeHarness();

    await createShutdownRunner(components)();

    expect(calls).toEqual(['app.close', 'admission-redis.quit', 'capacity-redis.quit', 'pool.end']);
  });

  it('continues shutdown when a redis quit rejects: warns, disconnects, then closes the rest', async () => {
    const { components, calls, warn } = makeHarness({ failAdmissionRedisQuit: true });

    await expect(createShutdownRunner(components)()).resolves.toBeUndefined();

    expect(calls).toEqual([
      'app.close',
      'admission-redis.disconnect',
      'capacity-redis.quit',
      'pool.end',
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ err: expect.any(Error) });
  });

  it('is idempotent: a second call performs nothing', async () => {
    const { components, calls } = makeHarness();
    const runShutdown = createShutdownRunner(components);

    await runShutdown();
    await runShutdown();

    expect(calls).toEqual(['app.close', 'admission-redis.quit', 'capacity-redis.quit', 'pool.end']);
  });

  it('stops scheduling background timers then closes the dispatch redis and background redis (tasks.md 5.2)', async () => {
    const { components, calls } = makeHarness({ withBackground: true, withSchedulingRedis: true });

    await createShutdownRunner(components)();

    // 后台定时器 clearInterval 在两条既有 Redis quit 之后、后台 Redis quit 之前；
    // app.close 先排空在途（续期定时器挂在回合终态，不受后台 stop 影响）。
    expect(calls).toEqual([
      'app.close',
      'scheduling-background.stop',
      'admission-redis.quit',
      'capacity-redis.quit',
      'scheduling-redis.quit',
      'scheduling-background.redis.quit',
      'pool.end',
    ]);
  });

  it('stops capacity metrics collection after app.close and before any redis quit (complete-capacity-runtime D5)', async () => {
    const { components, calls } = makeHarness({
      withBackground: true,
      withSchedulingRedis: true,
      withCapacityMetricsStop: true,
    });

    await createShutdownRunner(components)();

    // 容量指标 clearInterval 在 app.close（在途排空）之后、任一 Redis quit 之前：
    // 关停中不再产生新的快照采集，tick 不会撞到已关闭的连接池。
    expect(calls).toEqual([
      'app.close',
      'scheduling-background.stop',
      'capacity-metrics.stop',
      'admission-redis.quit',
      'capacity-redis.quit',
      'scheduling-redis.quit',
      'scheduling-background.redis.quit',
      'pool.end',
    ]);
  });

  it('continues shutdown when the background redis quit rejects: warns, disconnects, closes pool', async () => {
    const { components, calls, warn } = makeHarness({
      withBackground: true,
      failBackgroundRedisQuit: true,
    });

    await expect(createShutdownRunner(components)()).resolves.toBeUndefined();

    expect(calls).toEqual([
      'app.close',
      'scheduling-background.stop',
      'admission-redis.quit',
      'capacity-redis.quit',
      'scheduling-background.redis.disconnect',
      'pool.end',
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ err: expect.any(Error) });
  });
});

describe('registerShutdownSignals', () => {
  /** 每个用例结束后解挂本用例注册的信号监听，避免污染同进程其他用例。 */
  const disposers: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
  });

  it('triggers the shutdown sequence exactly once on SIGTERM and unhooks itself', () => {
    const before = process.listenerCount('SIGTERM');
    const shutdown = vi.fn(() => Promise.resolve());
    disposers.push(registerShutdownSignals(shutdown));
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);

    process.emit('SIGTERM');
    expect(process.listenerCount('SIGTERM')).toBe(before);
    expect(shutdown).toHaveBeenCalledTimes(1);

    // 自摘监听：再次 SIGTERM 不再进入关停序列
    process.emit('SIGTERM');
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('routes SIGINT to the same shutdown sequence', () => {
    const shutdown = vi.fn(() => Promise.resolve());
    disposers.push(registerShutdownSignals(shutdown));

    process.emit('SIGINT');

    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('runs the real idempotent sequence once when SIGTERM arrives', async () => {
    const { components, calls } = makeHarness();
    disposers.push(registerShutdownSignals(createShutdownRunner(components)));

    process.emit('SIGTERM');
    // setImmediate 等 runShutdown 的 await 链排空
    await new Promise((resolve) => setImmediate(resolve));

    expect(calls).toEqual(['app.close', 'admission-redis.quit', 'capacity-redis.quit', 'pool.end']);
  });
});
