// harden-agy-runtime tasks 2.7（#29 服务内 SIGTERM 排空）进程级测试。
//
// spawn 编译后的 dist/main.js（真实入口进程，与生产同一关停编排），agy-shell 链路用
// fake-agy 夹具（与 drain/lifecycle 测试同款）。场景：
// a) 无在途回合：SIGTERM 后 <5s 内 exit 0（排空零等待收敛）；
// b) 在途回合等待完成：慢流回合（SIMULATE_SLOW_STREAM ≈1.5s）进行中 SIGTERM，
//    回合自然结束 → exit 0；
// c) 超时非零退出：AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS=300 + 慢流未完（agy-shell 回合
//    超时设 600s 使窗口内必不结束）→ exit 1，且 agy-shell 与 fake-agy 子进程均被杀
//    （stopOnTimeout=true，design D4「无论是否超时都 stop」，子进程不泄漏）；
// d) 重复信号幂等：连发两次 SIGTERM 只走一轮关停（seat_agent_shutdown 日志恰一条），
//    exit 0 不崩。
//
// 前置：spawn 前必须 npm run build（dist 在 worktree 内；agy-shell dist 预构建）。
// 防挂纪律：所有 fetch 带 AbortSignal.timeout；exit 等待有界；afterAll 兜底 SIGKILL
// 残留进程。
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { writeReceipt } from '../../src/version-pin.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_ROOT = path.join(HERE, '..', '..', '..');
const AGY_SHELL_ENTRY = path.join(SERVICES_ROOT, 'agy-shell', 'dist', 'main.js');
const FAKE_AGY = path.join(SERVICES_ROOT, 'agy-shell', 'fixtures', 'fake-agy.mjs');
const DIST_MAIN = path.join(SERVICES_ROOT, 'seat-agent', 'dist', 'main.js');

const tmpRoots: string[] = [];
const processes: ChildProcess[] = [];

afterAll(() => {
  // 兜底清理：测试失败时残留的入口进程与其子进程树一并 SIGKILL（有界，不等待）。
  for (const child of processes) {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) continue;
    for (const pid of childPids(child.pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已退出（ESRCH）：跳过。
      }
    }
    child.kill('SIGKILL');
  }
  for (const root of tmpRoots) fs.rmSync(root, { recursive: true, force: true });
}, 30_000);

/** 每场景独立的高位端口基座（随测试进程 pid 漂移，避免连跑端口冲突）。 */
const BASE_PORT = 20000 + (process.pid % 20000);

/** PID 存活探测（kill 0 信号）。 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 直接子进程 PID 列表（pgrep -P）。 */
function childPids(pid: number): number[] {
  const res = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
  if (res.status !== 0) return [];
  return (res.stdout ?? '')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(Number);
}

/** 在 agy-shell 的直接子进程里找 serving 的 fake-agy（acp --stdio 调用行）。 */
function findFakeAgyPid(shellPid: number): number | undefined {
  for (const pid of childPids(shellPid)) {
    const probe = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    if ((probe.stdout ?? '').includes('fake-agy') && (probe.stdout ?? '').includes('--stdio')) return pid;
  }
  return undefined;
}

/** 事件等待：轮询谓词直到成立或超时。 */
async function waitFor(what: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时（${timeoutMs}ms）：${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

interface AgentProcess {
  port: number;
  child: ChildProcess;
  stdout: () => string;
  /** 有界等待退出；超时返回 undefined（afterAll 兜底清理）。 */
  exitWithin(ms: number): Promise<{ code: number | null; signal: string | null } | undefined>;
}

/** 拉起真实入口进程：node dist/main.js（env 注入 fake-agy 链路与场景配置）。 */
async function startAgentProcess(port: number, extraEnv: NodeJS.ProcessEnv = {}): Promise<AgentProcess> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-shutdown-'));
  tmpRoots.push(root);
  const receiptPath = path.join(root, 'receipt.json');
  await writeReceipt(FAKE_AGY, receiptPath);
  const child = spawn(
    process.execPath,
    [DIST_MAIN],
    {
      cwd: SERVICES_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AGENT_IDENTITY_ROOT: path.join(root, 'identities'),
        AGY_AGENT_AGY_BIN: FAKE_AGY,
        AGY_AGENT_SHELL_ENTRY: AGY_SHELL_ENTRY,
        AGY_AGENT_RECEIPT_PATH: receiptPath,
        AGENT_PORT: String(port),
        ...extraEnv,
      },
    },
  );
  processes.push(child);
  let stdout = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  // exit 监听在 spawn 后立即挂上：关停很快（<100ms）时，晚挂监听会错过 exit 事件
  // （场景 d 连发两次 SIGTERM 曾因此永远等不到退出）。
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  // 等入口监听就绪（/healthz 可达，有界）。
  await waitFor('入口 /healthz 可达', async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1_000) });
      return res.ok;
    } catch {
      return false;
    }
  });

  return {
    port,
    child,
    stdout: () => stdout,
    /** 有界等待退出（exit 监听自 spawn 起已挂）；超时返回 undefined（afterAll 兜底清理）。 */
    exitWithin: (ms) => Promise.race([exited, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))]),
  };
}

/** 经入口进程拉起身份并等 ready，返回 agy-shell PID。 */
async function startIdentity(port: number, identityId: string): Promise<number> {
  const start = await fetch(`http://127.0.0.1:${port}/v1/identities/${identityId}/start`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
  });
  expect(start.status).toBe(202);
  await waitFor(
    `identity ${identityId} 转 ready`,
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/identities/${identityId}`, { signal: AbortSignal.timeout(2_000) });
      const body = (await res.json()) as { state?: string };
      return body.state === 'ready';
    },
  );
  const health = (await (
    await fetch(`http://127.0.0.1:${port}/v1/identities/${identityId}`, { signal: AbortSignal.timeout(5_000) })
  ).json()) as { pid: number };
  return health.pid;
}

/** 发慢流回合（SIMULATE_SLOW_STREAM：5 分片 × 300ms ≈ 1.5s）。 */
function slowRound(port: number, identityId: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/v1/identities/${identityId}/rounds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      correlation_id: `req-shutdown-${randomUUID()}`,
      attempt_id: `att_${randomUUID()}`,
      session_key: `sess-shutdown-${identityId}`,
      model: 'gemini-4-carbon-medium',
      messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
    }),
  });
}

describe('SIGTERM 关停编排（#29，进程级）', () => {
  test('a) 无在途回合：SIGTERM 后 <5s 内 exit 0', async () => {
    const agent = await startAgentProcess(BASE_PORT);
    await startIdentity(agent.port, 'agy-sd-a');
    const began = Date.now();
    agent.child.kill('SIGTERM');
    const exit = await agent.exitWithin(5_000);
    expect(exit, '进程 5s 内未退出').toBeDefined();
    expect(exit?.code).toBe(0);
    expect(Date.now() - began).toBeLessThan(5_000);
  }, 30_000);

  test('b) 在途回合等待完成：慢流回合自然结束 → exit 0', async () => {
    const agent = await startAgentProcess(BASE_PORT + 1);
    await startIdentity(agent.port, 'agy-sd-b');
    const roundPromise = slowRound(agent.port, 'agy-sd-b');
    await waitFor('实例转 busy', async () => {
      const res = await fetch(`http://127.0.0.1:${agent.port}/v1/identities/agy-sd-b`, { signal: AbortSignal.timeout(2_000) });
      return ((await res.json()) as { state?: string }).state === 'busy';
    });
    agent.child.kill('SIGTERM');
    // 回合应答正常收尾（排空等待其完成，不是掐断）。
    const roundRes = await roundPromise;
    expect(roundRes.status).toBe(200);
    const exit = await agent.exitWithin(15_000);
    expect(exit, '进程 15s 内未退出').toBeDefined();
    expect(exit?.code).toBe(0);
  }, 40_000);

  test('c) 超时非零退出：exit 1 且 agy-shell/fake-agy 子进程均被杀（不泄漏）', async () => {
    // 排空上限 300ms << 回合时长；agy-shell 回合超时设 600s 保证窗口内必不自然结束。
    const agent = await startAgentProcess(BASE_PORT + 2, {
      AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS: '300',
      AGY_SHELL_ROUND_TIMEOUT_MS: '600000',
    });
    await startIdentity(agent.port, 'agy-sd-c');
    const roundPromise = slowRound(agent.port, 'agy-sd-c');
    await waitFor('实例转 busy', async () => {
      const res = await fetch(`http://127.0.0.1:${agent.port}/v1/identities/agy-sd-c`, { signal: AbortSignal.timeout(2_000) });
      return ((await res.json()) as { state?: string }).state === 'busy';
    });
    const shellPid = (await (
      await fetch(`http://127.0.0.1:${agent.port}/v1/identities/agy-sd-c`, { signal: AbortSignal.timeout(5_000) })
    ).json() as { pid: number }).pid;
    await waitFor('fake-agy 子进程出现', () => findFakeAgyPid(shellPid) !== undefined);
    const fakeAgyPid = findFakeAgyPid(shellPid) as number;

    agent.child.kill('SIGTERM');
    const exit = await agent.exitWithin(30_000);
    expect(exit, '进程 30s 内未退出').toBeDefined();
    expect(exit?.code).toBe(1);
    // 客户端侧回合随上游停止而断开（fetch 可能成功收尾或 abort，不作为断言面）。
    roundPromise.catch(() => undefined);
    // 超时路径也必须杀干净：agy-shell 与 fake-agy 都不允许残留（stopOnTimeout=true）。
    await waitFor('agy-shell 进程退出', () => !pidAlive(shellPid));
    await waitFor('fake-agy 进程退出', () => !pidAlive(fakeAgyPid));
    // 超时证据进日志：seat_agent_shutdown_drain_timeout 事件 + 未完成清单。
    expect(agent.stdout()).toContain('seat_agent_shutdown_drain_timeout');
  }, 60_000);

  test('d) 重复信号幂等：连发两次 SIGTERM 只走一轮关停，exit 0', async () => {
    const agent = await startAgentProcess(BASE_PORT + 3);
    await startIdentity(agent.port, 'agy-sd-d');
    agent.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));
    agent.child.kill('SIGTERM');
    const exit = await agent.exitWithin(15_000);
    expect(exit, '进程 15s 内未退出').toBeDefined();
    expect(exit?.code).toBe(0);
    // 只走一轮关停：seat_agent_shutdown 事件恰一条（closing 守卫拦下重复信号）。
    const shutdownEvents = agent
      .stdout()
      .split('\n')
      .filter((line) => line.includes('"event":"seat_agent_shutdown"'));
    expect(shutdownEvents).toHaveLength(1);
  }, 40_000);
});
