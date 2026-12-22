// Task 9 Step 3（tasks.md 3.3）：实例生命周期进程级测试。
//
// a) 异常退出：ready 实例的 agy-shell 子进程被外部 kill → 实例转 unhealthy，
//    podHealth().unhealthy 含该 id，jupiter_agy_health_failures_total +1，
//    重启开关关闭时不再拉起（不产生新 pid）。
// b) 空闲回收：idleTimeoutMs=300ms、agy-shell 无活动 → 1s 内实例转 stopped 且子进程退出。
// c) 在途回合阻止回收：慢流回合（SIMULATE_SLOW_STREAM，300ms×5 分片）进行中 reaper
//    不回收，回合结束后下一 tick 回收。
// d) RSS 指标：实例运行中 reaper 至少一次发出 jupiter_agy_process_rss_bytes
//    （labels identity_id，值 >0；采集用 ps -o rss= -p <pid>，macOS/Linux 通用）。
//
// 进程真实链路：entryPath 指向 services/agy-shell/dist/main.js，AGY_BIN 用 fake-agy
// 夹具，收据校验走 config（receiptPath），env 组装经 instance.start() 内的
// sanitizeShellEnv（ledger 绑定事项 1，AGY_STATE_DIR 不透传）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { metrics } from '../../src/metrics.ts';
import { IdentityInstance } from '../../src/instance.ts';
import { InstanceRegistry } from '../../src/instance.ts';
import { createReaper, type Reaper } from '../../src/reaper.ts';
import { loadConfig, type SeatAgentConfig } from '../../src/config.ts';
import { spawnShellProcess, type ShellProcess } from '../../src/shell-process.ts';
import { writeReceipt } from '../../src/version-pin.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_ROOT = path.join(HERE, '..', '..', '..');
const AGY_SHELL_ENTRY = path.join(SERVICES_ROOT, 'agy-shell', 'dist', 'main.js');
const FAKE_AGY = path.join(SERVICES_ROOT, 'agy-shell', 'fixtures', 'fake-agy.mjs');

const created: IdentityInstance[] = [];
const reapers: Reaper[] = [];

afterAll(async () => {
  for (const r of reapers) await r.stop();
  for (const inst of created) await inst.stop().catch(() => {});
});

/** 构造一份指向 fake-agy 的最小 config（临时身份根 + 真实收据）。 */
function makeConfig(root: string, receiptPath: string, overrides: Partial<SeatAgentConfig> = {}): SeatAgentConfig {
  const base = loadConfig({
    AGENT_IDENTITY_ROOT: root,
    AGY_AGENT_AGY_BIN: FAKE_AGY,
    AGY_AGENT_SHELL_ENTRY: AGY_SHELL_ENTRY,
    AGY_AGENT_RECEIPT_PATH: receiptPath,
  });
  return { ...base, ...overrides };
}

/** 建一个 ready 实例（真实 spawn fake-agy 链路）。 */
async function makeReadyInstance(config: SeatAgentConfig, identityId: string): Promise<IdentityInstance> {
  const inst = new IdentityInstance({ identityId, config });
  created.push(inst);
  await inst.start();
  expect(inst.state).toBe('ready');
  expect(inst.health().pid).toBeGreaterThan(0);
  return inst;
}

/** PID 存活探测（kill 0 信号）；已退出并被回收返回 false。 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 事件等待：轮询谓词直到成立或超时（进程级时序断言统一入口）。 */
async function waitFor(what: string, predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`等待超时（${timeoutMs}ms）：${what}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('实例生命周期（进程级）', () => {
  test('a) 异常退出：外部 kill 后转 unhealthy、健康失败计数 +1、不重启、不再可派单', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-lifecycle-crash-'));
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const config = makeConfig(root, receiptPath, { restartOnCrash: false });

    const registry = new InstanceRegistry();
    const inst = await makeReadyInstance(config, 'agy-crash');
    registry.add(inst);
    const pidBefore = inst.health().pid as number;
    const failuresBefore =
      metrics.snapshot().find((m) => m.name === 'jupiter_agy_health_failures_total' && m.labels['identity_id'] === 'agy-crash')?.value ?? 0;

    // 外部 SIGKILL：模拟 agy-shell 进程意外退出（非 stop() 计划内路径）。
    process.kill(pidBefore, 'SIGKILL');

    await waitFor('实例转 unhealthy', () => inst.state === 'unhealthy');
    expect(inst.health().state).toBe('unhealthy');
    expect(inst.health().pid).toBeUndefined();
    expect(registry.podHealth().unhealthy).toContain('agy-crash');
    const failuresAfter =
      metrics.snapshot().find((m) => m.name === 'jupiter_agy_health_failures_total' && m.labels['identity_id'] === 'agy-crash')?.value ?? 0;
    expect(failuresAfter).toBe(failuresBefore + 1);

    // 重启开关关闭：不重新拉起，短窗口后状态保持 unhealthy 且无新 pid。
    await new Promise((r) => setTimeout(r, 300));
    expect(inst.state).toBe('unhealthy');
    expect(inst.health().pid).toBeUndefined();
    expect(inst.shell).toBeUndefined();

    // 该身份不再被标为可派单：podHealth 的 healthy 计数不含它。
    expect(registry.podHealth().healthy).toBe(0);
  });

  test('b) 空闲回收：300ms 无活动 → 1s 内转 stopped 且子进程退出（PID 不存活）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-lifecycle-idle-'));
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const config = makeConfig(root, receiptPath);

    const inst = await makeReadyInstance(config, 'agy-idle');
    const pid = inst.health().pid as number;
    const reaper = createReaper(new InstanceRegistry([inst]), { idleTimeoutMs: 300, intervalMs: 100 });
    reapers.push(reaper);
    reaper.start();

    const startedAt = Date.now();
    // state==='stopped' 在 kill 完成前置位：谓词同时要求 PID 真死，避免转换与杀进程的竞态。
    await waitFor('实例被空闲回收为 stopped 且 PID 退出', () => inst.state === 'stopped' && !pidAlive(pid), 1_000);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    // 子进程已退出：句柄与 PID 双确认。
    expect(inst.shell).toBeUndefined();
    expect(inst.health().pid).toBeUndefined();
    const probe = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
    expect(probe.status === 1 || (probe.stdout ?? '').trim() === '', `PID ${pid} 仍存活：${probe.stdout}`).toBe(true);
  });

  test('c) 在途回合阻止回收：慢流回合中不回收，回合结束后下一 tick 回收', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-lifecycle-round-'));
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const config = makeConfig(root, receiptPath);

    const inst = await makeReadyInstance(config, 'agy-round');
    const pid = inst.health().pid as number;
    const reaper = createReaper(new InstanceRegistry([inst]), { idleTimeoutMs: 300, intervalMs: 100 });
    reapers.push(reaper);
    reaper.start();

    // 慢流回合：SIMULATE_SLOW_STREAM（5 分片 × 300ms ≈ 1.5s）。回合转发归 Task 10，
    // 本测试直接打 agy-shell 并以 markBusy/markIdle 模拟 Task 10 的计数接线。
    inst.markBusy();
    expect(inst.state).toBe('busy');
    const roundStarted = Date.now();
    const roundDone = fetch(`http://127.0.0.1:${inst.shell?.port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-jupiter-correlation-id': 'req-lifecycle-slow',
        'x-jupiter-attempt-id': `att_${randomUUID()}`,
      },
      body: JSON.stringify({
        model: 'gemini-4-carbon-medium',
        messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
      }),
    }).then(async (res) => {
      expect(res.status).toBe(200);
    });

    // 回合进行中（>2 个 tick）：实例必须仍是 busy，未被回收。
    await new Promise((r) => setTimeout(r, 700));
    expect(inst.state).toBe('busy');
    expect(Date.now() - roundStarted).toBeGreaterThan(600);

    await roundDone;
    inst.markIdle();
    expect(inst.state).toBe('ready');

    // 回合结束后：last_activity_at 已刷新，再过一个空闲阈值后下一 tick 回收。
    await waitFor('回合结束后实例被回收且 PID 退出', () => inst.state === 'stopped' && !pidAlive(pid), 4_000);
  });

  test('d) RSS 指标：reaper 至少一次发出 jupiter_agy_process_rss_bytes（值 >0）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-lifecycle-rss-'));
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const config = makeConfig(root, receiptPath);

    const inst = await makeReadyInstance(config, 'agy-rss');
    const rssBefore =
      metrics.snapshot().find((m) => m.name === 'jupiter_agy_process_rss_bytes' && m.labels['identity_id'] === 'agy-rss')?.value ?? 0;
    const reaper = createReaper(new InstanceRegistry([inst]), { idleTimeoutMs: 60_000, intervalMs: 100 });
    reapers.push(reaper);
    reaper.start();

    await waitFor('reaper 发出 RSS gauge', () => {
      const snap = metrics.snapshot().find((m) => m.name === 'jupiter_agy_process_rss_bytes' && m.labels['identity_id'] === 'agy-rss');
      return snap !== undefined && (snap.value ?? 0) > 0;
    });
    // RSS 采集自 ps -o rss=（KB）×1024：值应为正整数且与采集前无关（本测试新实例）。
    const snap = metrics.snapshot().find((m) => m.name === 'jupiter_agy_process_rss_bytes' && m.labels['identity_id'] === 'agy-rss');
    expect(snap?.type).toBe('gauge');
    expect((snap?.value ?? 0)).toBeGreaterThan(rssBefore);
  });

  test('e) start/stop 并发竞态：stop 落在 spawn 等待窗口，刚拉起的子进程被回收无泄漏', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-lifecycle-race-'));
    const receiptPath = path.join(root, 'receipt.json');
    await writeReceipt(FAKE_AGY, receiptPath);
    const config = makeConfig(root, receiptPath);

    // 真实 spawnShellProcess 外包一层记录句柄：竞态窗口关闭后核对子进程确实退出。
    const spawned: ShellProcess[] = [];
    const inst = new IdentityInstance({
      identityId: 'agy-race',
      config,
      deps: {
        spawnShell: async (opts) => {
          const shell = await spawnShellProcess(opts);
          spawned.push(shell);
          return shell;
        },
      },
    });
    created.push(inst);

    const startPromise = inst.start();
    // 真实子进程要数百 ms 才写就绪文件：此刻 stop() 必然落在 spawn 等待窗口
    // （starting→stopped 合法，#shell 尚未赋值，无进程可杀）。
    await inst.stop();
    expect(inst.state).toBe('stopped');

    // 修复前：spawn 完成后赋值 #shell 并 setState('ready') 抛 IllegalTransitionError，
    // catch 二次抛错掩盖原因，子进程成活泄漏。修复后：立即回收并正常返回。
    await expect(startPromise).resolves.toBeUndefined();
    expect(inst.state).toBe('stopped');
    expect(inst.shell).toBeUndefined();
    expect(inst.health().pid).toBeUndefined();

    // 刚拉起的子进程确实退出：kill() 等到真实退出才 resolve，句柄 exitCode/signalCode 非 null。
    const raced = spawned[0];
    expect(raced).toBeDefined();
    expect(raced?.child.exitCode !== null || raced?.child.signalCode !== null).toBe(true);
  });
});
