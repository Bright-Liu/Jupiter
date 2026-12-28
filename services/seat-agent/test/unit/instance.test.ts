// Task 9 Step 3（tasks.md 3.3）：实例包装层单测（不 spawn 真实进程的面）。
//
// - start() 守卫：AGY_AGENT_RECEIPT_PATH 与 AGY_AGENT_EXPECTED_SHA256 两者都没配 →
//   启动失败（ledger 绑定事项 1）：抛 StartConfigError、状态 starting→unhealthy、
//   jupiter_agy_process_start_failures_total{reason=config_missing} +1、无子进程。
// - markBusy/markIdle 计数接口（澄清 2）：activeRounds 驱动 ready↔busy，接口留给
//   Task 10 的回合转发接线。
// - health() 形态：{ identityId, state, activeRounds, lastActivityAt, pid? }（简报逐字）。
// - stop()：starting/ready/idle/unhealthy/draining 直停合法、幂等；busy 下调用被拒
//   （必须先 draining，spec 优雅排空）。
// - 重启判定开启路径（澄清 1）：unhealthy→starting 重新拉起，注入 fake spawn 验证
//   start() 被再次调用并回到 ready（进程级只覆盖关闭时不重启，见 lifecycle.test.ts）。
// - InstanceRegistry：get/list/podHealth（healthy=ready|busy|idle 计数、unhealthy id 列表、
//   七态零填充计数）。
// - loadConfig 缺省值（ledger 绑定事项 1 的配置面）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { metrics } from '../../src/metrics.ts';
import { IllegalTransitionError, type InstanceState } from '../../src/instance-state.ts';
import { IdentityInstance, InstanceRegistry, StartConfigError, type InstanceLike, type ShellHealth } from '../../src/instance.ts';
import { loadConfig, type SeatAgentConfig } from '../../src/config.ts';
import type { ShellProcess } from '../../src/shell-process.ts';

function makeTempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-instance-unit-'));
}

/** 无收据/无期望摘要的 config（触发启动守卫）。agyBin 用裸名（#28 显式路径才做文件校验）。 */
function configWithoutVerifySource(root: string): SeatAgentConfig {
  return loadConfig({ AGENT_IDENTITY_ROOT: root, AGY_AGENT_AGY_BIN: 'agy' });
}

/** 带 verify 来源（期望摘要）的 config：fake spawn 不做真校验，值合法即可。 */
function configForFakeSpawn(root: string, overrides: Partial<SeatAgentConfig> = {}): SeatAgentConfig {
  return {
    ...loadConfig({ AGENT_IDENTITY_ROOT: root, AGY_AGENT_AGY_BIN: 'agy' }),
    expectedSha256: 'a'.repeat(64),
    ...overrides,
  };
}

/** fake spawn：不做任何真实动作，返回可控 ShellProcess 桩。 */
interface FakeShell extends ShellProcess {
  emitExit(info: { code: number | null; signal: string | null }): void;
}

function makeFakeShell(pid: number): FakeShell {
  let settle!: (info: { code: number | null; signal: string | null }) => void;
  const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    settle = resolve;
  });
  return {
    pid,
    port: 40000 + pid,
    child: { killed: false, exitCode: null, signalCode: null } as ShellProcess['child'],
    waitExit: () => exitPromise,
    kill: async () => {
      settle({ code: 0, signal: null });
    },
    emitExit: settle,
  };
}

/** 带注入依赖的实例：spawn 走 fake，健康轮询走 canned 数据。 */
function makeInstanceWithFakeSpawn(
  identityId: string,
  root: string,
  overrides: Partial<SeatAgentConfig> = {},
): { inst: IdentityInstance; spawned: FakeShell[] } {
  const spawned: FakeShell[] = [];
  const inst = new IdentityInstance({
    identityId,
    config: configForFakeSpawn(root, overrides),
    deps: {
      spawnShell: async () => {
        const shell = makeFakeShell(100 + spawned.length);
        spawned.push(shell);
        return shell;
      },
      fetchHealth: async (): Promise<ShellHealth> => ({ identity_id: identityId, active_rounds: 0, last_activity_at: null }),
    },
  });
  return { inst, spawned };
}

describe('IdentityInstance.start() 的 verify 来源守卫（两者都没配 → 启动失败）', () => {
  test('收据与期望摘要都没配：抛 StartConfigError、转 unhealthy、计数 +1、无子进程', async () => {
    const root = makeTempRoot();
    const config = configWithoutVerifySource(root);
    expect(config.receiptPath).toBeUndefined();
    expect(config.expectedSha256).toBeUndefined();

    const inst = new IdentityInstance({ identityId: 'agy-noverify', config });
    const before =
      metrics.snapshot().find((m) => m.name === 'jupiter_agy_process_start_failures_total' && m.labels['reason'] === 'config_missing')?.value ?? 0;

    await expect(inst.start()).rejects.toBeInstanceOf(StartConfigError);
    expect(inst.state).toBe('unhealthy');
    expect(inst.shell).toBeUndefined();
    expect(inst.health().pid).toBeUndefined();
    const after =
      metrics.snapshot().find((m) => m.name === 'jupiter_agy_process_start_failures_total' && m.labels['reason'] === 'config_missing')?.value ?? 0;
    expect(after).toBe(before + 1);
  });
});

describe('markBusy/markIdle 计数接口（busy 判定，Task 10 接线）', () => {
  test('markBusy 递增并在 ready 时转 busy；归零后回 ready', async () => {
    const { inst } = makeInstanceWithFakeSpawn('agy-counts', makeTempRoot());
    await inst.start();
    expect(inst.health().activeRounds).toBe(0);
    expect(inst.state).toBe('ready');

    inst.markBusy();
    expect(inst.state).toBe('busy');
    expect(inst.health().activeRounds).toBe(1);
    inst.markBusy();
    expect(inst.health().activeRounds).toBe(2);
    expect(inst.state).toBe('busy');
    inst.markIdle();
    expect(inst.health().activeRounds).toBe(1);
    expect(inst.state).toBe('busy');
    inst.markIdle();
    expect(inst.health().activeRounds).toBe(0);
    expect(inst.state).toBe('ready');
  });

  test('多余 markIdle 不产生负计数', async () => {
    const { inst } = makeInstanceWithFakeSpawn('agy-counts-guard', makeTempRoot());
    await inst.start();
    expect(() => inst.markIdle()).not.toThrow();
    expect(inst.health().activeRounds).toBe(0);
    expect(inst.state).toBe('ready');
  });
});

describe('markDraining 排空推态（busy→draining，Task 11 接线）', () => {
  test('busy 推入 draining：activeRounds 保留，markIdle 只减计数不回 ready，终态归 stop', async () => {
    const { inst } = makeInstanceWithFakeSpawn('agy-drain-state', makeTempRoot());
    await inst.start();
    inst.markBusy();
    expect(inst.state).toBe('busy');

    inst.markDraining();
    expect(inst.state).toBe('draining');
    expect(inst.health().activeRounds).toBe(1);

    // 排空期间在途回合结算：计数归零但 draining 不回 ready（D5：排空后只能 stopped）。
    inst.markIdle();
    expect(inst.health().activeRounds).toBe(0);
    expect(inst.state).toBe('draining');

    // draining→stopped 合法：stop() 幂等收尾。
    await expect(inst.stop()).resolves.toBeUndefined();
    expect(inst.state).toBe('stopped');
  });

  test('非 busy 态无排空边：ready/idle 调用抛 IllegalTransitionError', async () => {
    const { inst } = makeInstanceWithFakeSpawn('agy-drain-guard', makeTempRoot());
    await inst.start();
    expect(inst.state).toBe('ready');
    expect(() => inst.markDraining()).toThrow(IllegalTransitionError);

    inst.markIdleCandidate();
    expect(inst.state).toBe('idle');
    expect(() => inst.markDraining()).toThrow(IllegalTransitionError);
    expect(inst.state).toBe('idle');
  });
});

describe('health() 形态与 stop() 语义', () => {
  test('新实例：starting、无 pid、lastActivityAt null', () => {
    const inst = new IdentityInstance({ identityId: 'agy-fresh', config: configWithoutVerifySource(makeTempRoot()) });
    expect(inst.health()).toEqual({ identityId: 'agy-fresh', state: 'starting', activeRounds: 0, lastActivityAt: null });
  });

  test('starting 直停合法且幂等；busy 无直停边（必须先排空）', async () => {
    const root = makeTempRoot();
    const inst = new IdentityInstance({ identityId: 'agy-stop', config: configWithoutVerifySource(root) });
    await inst.stop();
    expect(inst.state).toBe('stopped');
    await expect(inst.stop()).resolves.toBeUndefined();

    const { inst: busy } = makeInstanceWithFakeSpawn('agy-stop-busy', root);
    await busy.start();
    busy.markBusy();
    // stop() 是异步方法：busy 直停在 promise 拒绝路径抛 IllegalTransitionError。
    await expect(busy.stop()).rejects.toThrow(IllegalTransitionError);
    expect(busy.state).toBe('busy');
    busy.markIdle();
    await expect(busy.stop()).resolves.toBeUndefined();
    expect(busy.state).toBe('stopped');
  });
});

describe('重启判定开启路径（restartOnCrash: true）', () => {
  test('进程退出后 unhealthy→starting 重新拉起并回到 ready', async () => {
    const { inst, spawned } = makeInstanceWithFakeSpawn('agy-restart', makeTempRoot(), { restartOnCrash: true });
    await inst.start();
    expect(spawned).toHaveLength(1);

    spawned[0]?.emitExit({ code: 1, signal: null });
    await expect.poll(() => spawned.length, { timeout: 2_000 }).toBe(2);
    expect(inst.state).toBe('ready');
    expect(inst.health().pid).toBe(101);
    expect(inst.shell).toBe(spawned[1]);
  });
});

describe('start()/stop() 并发竞态（修复轮 1：stop 落在 spawn 等待窗口）', () => {
  /** 门控 spawn：spawnShell 挂起在等待期，直到测试放行（resolve 句柄或 reject 错误）。 */
  function makeGatedSpawn(identityId: string): {
    inst: IdentityInstance;
    release: (shell: FakeShell) => void;
    fail: (err: Error) => void;
  } {
    let release!: (shell: FakeShell) => void;
    let fail!: (err: Error) => void;
    const gate = new Promise<FakeShell>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    const inst = new IdentityInstance({
      identityId,
      config: configForFakeSpawn(makeTempRoot()),
      deps: {
        spawnShell: () => gate,
        fetchHealth: async (): Promise<ShellHealth> => ({ identity_id: identityId, active_rounds: 0, last_activity_at: null }),
      },
    });
    return { inst, release, fail };
  }

  test('spawn 等待期间 stop()：刚拉起的子进程被立即 kill，不赋值 #shell、不再 setState，start 正常返回', async () => {
    const { inst, release } = makeGatedSpawn('agy-race-stop');

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      unhandled.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const startPromise = inst.start();
      // spawnShell 仍挂起、#shell 尚未赋值：stop() 走 starting→stopped，此刻无进程可杀。
      await inst.stop();
      expect(inst.state).toBe('stopped');

      // 此刻 spawn 返回存活子进程：修复后必须立即回收，不赋值 #shell、不转 ready。
      const raced = makeFakeShell(777);
      let killCalled = false;
      const baseKill = raced.kill.bind(raced);
      raced.kill = async () => {
        killCalled = true;
        await baseKill();
      };
      release(raced);

      // 修复前：startPromise 以 IllegalTransitionError（stopped→ready）拒绝。
      await expect(startPromise).resolves.toBeUndefined();
      expect(inst.state).toBe('stopped');
      expect(inst.shell).toBeUndefined();
      expect(inst.health().pid).toBeUndefined();
      expect(killCalled).toBe(true);
      // 微任务冲刷后无未处理异常。
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('spawn 等待期间 stop() 且 spawn 随后失败：抛原始错误、状态保持 stopped（catch 不二次 setState）', async () => {
    const { inst, fail } = makeGatedSpawn('agy-race-fail');
    const startPromise = inst.start();
    await inst.stop();
    expect(inst.state).toBe('stopped');

    // 修复前：catch 里 setState('unhealthy') 在 stopped 态抛 IllegalTransitionError，掩盖原始错误。
    fail(new Error('agy 就绪超时（模拟）'));
    await expect(startPromise).rejects.toThrow('agy 就绪超时（模拟）');
    expect(inst.state).toBe('stopped');
  });
});

describe('InstanceRegistry 健康聚合', () => {
  test('get/list/podHealth：healthy 计数、unhealthy id 列表、七态零填充', () => {
    const make = (identityId: string, state: InstanceState): InstanceLike => ({
      identityId,
      state,
      health: () => ({ identityId, state, activeRounds: 0, lastActivityAt: null }),
    });
    const registry = new InstanceRegistry([
      make('agy-a', 'ready'),
      make('agy-b', 'busy'),
      make('agy-c', 'idle'),
      make('agy-d', 'unhealthy'),
      make('agy-e', 'draining'),
      make('agy-f', 'stopped'),
      make('agy-g', 'starting'),
    ]);
    expect(registry.get('agy-a')?.identityId).toBe('agy-a');
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.list()).toHaveLength(7);
    const pod = registry.podHealth();
    expect(pod.healthy).toBe(3);
    expect(pod.unhealthy).toEqual(['agy-d']);
    expect(pod.states).toEqual({
      starting: 1,
      ready: 1,
      busy: 1,
      idle: 1,
      unhealthy: 1,
      draining: 1,
      stopped: 1,
    });
  });
});

describe('健康熔断缓存（#18，harden-agy-runtime 2.2：recordHealthObservation / healthDegraded）', () => {
  /** 带可控 canned 健康体的实例：canned===null 时 fetchHealth 抛错（pollHealth 归 null）。 */
  function makeHealthCachingInstance(identityId: string): { inst: IdentityInstance; setCanned: (h: ShellHealth | null) => void } {
    let canned: ShellHealth | null = null;
    const inst = new IdentityInstance({
      identityId,
      config: configForFakeSpawn(makeTempRoot()),
      deps: {
        spawnShell: async () => makeFakeShell(200),
        fetchHealth: async (): Promise<ShellHealth> => {
          if (canned === null) throw new Error('轮询失败（模拟）');
          return canned;
        },
      },
    });
    return { inst, setCanned: (h) => (canned = h) };
  }

  test('ok:false → healthDegraded 命中 degraded_reason；null 观测保持旧缓存；ok:true 翻回正常', async () => {
    const { inst, setCanned } = makeHealthCachingInstance('agy-gate-unit');
    await inst.start();

    // 首次观测即失败（null）：缓存保持未知，不拦截，但观测时刻已记录。
    expect(await inst.pollHealth()).toBeNull();
    inst.recordHealthObservation(await inst.pollHealth());
    expect(inst.healthDegraded()).toBeUndefined();
    expect(inst.lastHealthPollAt).toBeDefined();

    // ok:false + degraded_reason：缓存翻转，healthDegraded 命中。
    setCanned({ ok: false, status: 'degraded', degraded_reason: 'channel_frozen', identity_id: 'agy-gate-unit', active_rounds: 0, last_activity_at: null });
    inst.recordHealthObservation(await inst.pollHealth());
    expect(inst.healthDegraded()).toEqual({ reason: 'channel_frozen' });

    // 轮询再次失败（null）：缓存不翻转（spec「不凭猜测翻转状态」），仍 degraded。
    setCanned(null);
    inst.recordHealthObservation(await inst.pollHealth());
    expect(inst.healthDegraded()).toEqual({ reason: 'channel_frozen' });

    // ok:true：翻回未降级；缺 degraded_reason 的 ok:false 回退 'unknown'。
    setCanned({ ok: true, identity_id: 'agy-gate-unit', active_rounds: 0, last_activity_at: null });
    inst.recordHealthObservation(await inst.pollHealth());
    expect(inst.healthDegraded()).toBeUndefined();
    setCanned({ ok: false, identity_id: 'agy-gate-unit', active_rounds: 0, last_activity_at: null });
    inst.recordHealthObservation(await inst.pollHealth());
    expect(inst.healthDegraded()).toEqual({ reason: 'unknown' });
  });

  test('podHealth 追加 degraded 聚合（存活实例命中），healthy/unhealthy/states 口径不变', () => {
    const make = (identityId: string, state: InstanceState, degraded?: { reason: string }): InstanceLike => ({
      identityId,
      state,
      health: () => ({ identityId, state, activeRounds: 0, lastActivityAt: null }),
      ...(degraded !== undefined ? { healthDegraded: () => degraded } : {}),
    });
    const registry = new InstanceRegistry([
      make('agy-deg', 'ready', { reason: 'identity_cooldown' }),
      make('agy-ok', 'busy'),
      make('agy-un', 'unhealthy'),
    ]);
    const pod = registry.podHealth();
    // degraded 只含缓存命中的存活实例；unhealthy（进程已死）不在 degraded 列表。
    expect(pod.degraded).toEqual([{ identityId: 'agy-deg', reason: 'identity_cooldown' }]);
    expect(pod.healthy).toBe(2);
    expect(pod.unhealthy).toEqual(['agy-un']);
    expect(pod.states).toMatchObject({ ready: 1, busy: 1, unhealthy: 1 });
  });
});

describe('loadConfig 缺省值', () => {
  test('AGENT_IDENTITY_ROOT 缺失抛 ConfigError；其余取文档化缺省', () => {
    expect(() => loadConfig({})).toThrow();
    const cfg = loadConfig({ AGENT_IDENTITY_ROOT: '/tmp/identities' });
    expect(cfg.agyBin).toBe('agy');
    expect(cfg.restartOnCrash).toBe(false);
    expect(cfg.listenHost).toBe('127.0.0.1');
    expect(cfg.serviceToken).toBeUndefined();
    expect(cfg.idleTimeoutMs).toBe(900_000);
    expect(cfg.readyTimeoutMs).toBe(20_000);
    expect(cfg.reapIntervalMs).toBe(60_000);
    expect(cfg.port).toBe(8790);
    expect(cfg.receiptPath).toBeUndefined();
    expect(cfg.expectedSha256).toBeUndefined();
  });
});
