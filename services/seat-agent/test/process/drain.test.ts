// Task 11 Step 1（tasks.md 4.1）：优雅排空与超时未完成清单进程级测试。
//
// a) 排空等在途：慢流回合进行中 drain(timeout 8s) → 排空期间实例 draining、
//    新 rounds 请求 503（identity_unavailable_local）；回合自然结束后 drain
//    completed:true、实例 stopped，agy-shell 与 fake-agy 子进程均退出。
// b) 超时不完成：agy-shell 回合超时不在测试窗口内触发 + drain(timeout 300ms) →
//    completed:false、unfinished 含该身份且 roundIds 恰为在途那一条、
//    agy-shell 与 fake-agy 子进程仍存活（不强杀，Review Focus 3），随后显式 stop 清场。
// c) drain 中 cancel：对在途回合发 cancel → 登记注销、活跃计数归零 → drain
//    completed:true（本实现语义：cancel 即回合事实终止，排空照常收敛）、实例 stopped。
// d) SSE 客户端断开全链路（Task 10 在 server.ts 留的注释口）：SSE 回合进行中客户端
//    断开 → 上游 agy-shell 取消回合（fake-agy 停止产出新分片、session/cancel 送达）、
//    seat-agent 回合结算（登记注销 → cancel 404、activeRounds 归零回 ready）。
//
// 进程真实链路：createServer + 真实 instanceFactory（IdentityInstance → spawn
// services/agy-shell/dist/main.js，AGY_BIN 用 fake-agy 夹具），drain 经 opts.drain
// 注入 src/drain.ts 的真实实现（与 main.ts 同一接线）。
//
// 观测口径：
// - fake-agy 是 agy-shell 的直接子进程（pgrep -P + ps command 过滤 fake-agy 定位 PID），
//   存活断言用 kill(pid, 0) 探活（与 lifecycle.test.ts 同款）。
// - fake-agy 的 cwd 由 agy-shell 的 AcpWorkerClient 分配（dsh-agy-native-* 临时目录），
//   SIMULATE_SLOW_STREAM 的 slow-stream.log 写在该目录；测试用「拉起前后目录差集」定位。
// - session/cancel 送达证据：AGY_STATE_DIR 由测试经 spawnShell 包装注入（夹具白名单
//   用法，见 two-identities.test.ts），rpc.log 的 session/cancel 行即取消已到上游。
//
// 防挂纪律：测试侧所有 fetch 带 AbortSignal.timeout 上限；在途回合 promise 统一登记，
// afterAll 先等回合收敛（上游已停则立即返回）、停实例、再限时关 server——避免任何
// 无界等待把进程测试拖死。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { drain } from '../../src/drain.ts';
import { loadConfig, type SeatAgentConfig } from '../../src/config.ts';
import { IdentityInstance, InstanceRegistry } from '../../src/instance.ts';
import { createServer } from '../../src/server.ts';
import { spawnShellProcess } from '../../src/shell-process.ts';
import { writeReceipt } from '../../src/version-pin.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_ROOT = path.join(HERE, '..', '..', '..');
const AGY_SHELL_ENTRY = path.join(SERVICES_ROOT, 'agy-shell', 'dist', 'main.js');
const FAKE_AGY = path.join(SERVICES_ROOT, 'agy-shell', 'fixtures', 'fake-agy.mjs');

const created: IdentityInstance[] = [];
const apps: FastifyInstance[] = [];
/** 全部在途/已结算的回合请求：清场前统一等收敛（带各自的超时信号，有界）。 */
const pendingRounds: Array<Promise<unknown>> = [];

afterAll(async () => {
  // 1) 等在途回合收敛（全部带超时信号，有界）；2) 停实例（杀 agy-shell，转发随上游
  // 断开收敛）；3) 限时关 server。任一步失败不阻断后续清理。
  await Promise.allSettled(pendingRounds);
  for (const inst of created) await inst.stop().catch(() => {});
  for (const app of apps) await Promise.race([app.close().catch(() => {}), delay(3_000)]);
}, 30_000);

/** PID 存活探测（kill 0 信号）。 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 直接子进程 PID 列表（pgrep -P）；父进程已退出或无子进程返回空。 */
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
    // 只认 --stdio 的 serving 进程：transport 打开前的 acp --help 探针也是 fake-agy
    // 子进程，但存活仅数百 ms，误捕会让「仍存活」断言落在瞬时探针上。
    if ((probe.stdout ?? '').includes('fake-agy') && (probe.stdout ?? '').includes('--stdio')) return pid;
  }
  return undefined;
}

/** 事件等待：轮询谓词（可异步）直到成立或超时。 */
async function waitFor(what: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) {
      throw new Error(`等待超时（${timeoutMs}ms）：${what}`);
    }
    await delay(25);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 指向 fake-agy 的最小 config（临时身份根 + 真实收据），同 lifecycle.test.ts。 */
function makeConfig(root: string, receiptPath: string): SeatAgentConfig {
  return loadConfig({
    AGENT_IDENTITY_ROOT: root,
    AGY_AGENT_AGY_BIN: FAKE_AGY,
    AGY_AGENT_SHELL_ENTRY: AGY_SHELL_ENTRY,
    AGY_AGENT_RECEIPT_PATH: receiptPath,
  });
}

interface AgentHandle {
  base: string;
  registry: InstanceRegistry;
  /** 按 identityId 取已创建实例（直连句柄：绕过路由做清场 stop）。 */
  instance(identityId: string): IdentityInstance | undefined;
  close: () => Promise<void>;
}

/**
 * 拉起一套真实链路的 seat-agent：createServer + 真实 instanceFactory + drain.ts 注入
 * （与 main.ts 同一接线）。extraShellEnv 经 spawnShell 包装追加进 agy-shell 子进程
 * 环境（AGY_SHELL_* 契约键由 instance 组装，此处只做测试注入的追加）。
 */
async function startAgent(extraShellEnv: NodeJS.ProcessEnv = {}): Promise<AgentHandle> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-drain-'));
  const receiptPath = path.join(root, 'receipt.json');
  await writeReceipt(FAKE_AGY, receiptPath);
  const config = makeConfig(root, receiptPath);

  const registry = new InstanceRegistry();
  const byId = new Map<string, IdentityInstance>();
  const app = createServer(registry, {
    instanceFactory: async (identityId) => {
      const inst = new IdentityInstance({
        identityId,
        config,
        deps: Object.keys(extraShellEnv).length > 0
          ? {
              spawnShell: async (spawnOpts) =>
                spawnShellProcess({ ...spawnOpts, env: { ...spawnOpts.env, ...extraShellEnv } }),
            }
          : undefined,
      });
      created.push(inst);
      byId.set(identityId, inst);
      await inst.start();
      return inst;
    },
    drain: (drainOpts, drainCtx) => drain(registry, drainOpts, drainCtx),
  });
  apps.push(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    base,
    registry,
    instance: (identityId) => byId.get(identityId),
    close: async () => {
      await Promise.allSettled(pendingRounds);
      for (const inst of byId.values()) await inst.stop().catch(() => {});
      await Promise.race([app.close().catch(() => {}), delay(3_000)]);
    },
  };
}

/** 经内部接口拉起身份并等 ready，返回健康面（含 pid）。 */
async function startIdentity(base: string, identityId: string): Promise<{ pid: number; state: string; activeRounds: number }> {
  const start = await fetch(`${base}/v1/identities/${identityId}/start`, { method: 'POST', signal: AbortSignal.timeout(30_000) });
  expect(start.status).toBe(202);
  const health = (await (await fetch(`${base}/v1/identities/${identityId}`, { signal: AbortSignal.timeout(5_000) })).json()) as {
    pid: number;
    state: string;
    activeRounds: number;
  };
  expect(health.state).toBe('ready');
  expect(health.pid).toBeGreaterThan(0);
  return health;
}

/** 读取实例健康面。 */
async function health(base: string, identityId: string): Promise<{ pid?: number; state: string; activeRounds: number }> {
  const res = await fetch(`${base}/v1/identities/${identityId}`, { signal: AbortSignal.timeout(5_000) });
  expect(res.status).toBe(200);
  return (await res.json()) as { pid?: number; state: string; activeRounds: number };
}

/** 发一条慢流回合（SIMULATE_SLOW_STREAM：5 分片 × 300ms ≈ 1.5s）。 */
function slowRound(base: string, identityId: string, attemptId: string, stream = false): Promise<Response> {
  const promise = fetch(`${base}/v1/identities/${identityId}/rounds`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      correlation_id: `req-drain-${randomUUID()}`,
      attempt_id: attemptId,
      session_key: `sess-drain-${identityId}`,
      model: 'gemini-4-carbon-medium',
      messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
      ...(stream ? { stream: true } : {}),
    }),
  });
  pendingRounds.push(promise.catch(() => undefined));
  return promise;
}

/** 触发 drain 请求（timeout_ms 毫秒）。 */
function requestDrain(base: string, timeoutMs: number): Promise<Response> {
  return fetch(`${base}/v1/drain`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ timeout_ms: timeoutMs }),
  });
}

describe('优雅排空与超时未完成清单（进程级）', () => {
  test('a) 排空等在途：draining 中拒新回合，回合结束后 completed 且两进程退出', async () => {
    const agent = await startAgent();
    const identityId = 'agy-drain-a';
    await startIdentity(agent.base, identityId);

    const attemptId = `att_${randomUUID()}`;
    const roundPromise = slowRound(agent.base, identityId, attemptId);
    // 回合转发在 markBusy 的同一同步段登记 attempt_id：busy 即登记可见。
    await waitFor('实例转 busy', async () => (await health(agent.base, identityId)).state === 'busy');
    const shellPid = (await health(agent.base, identityId)).pid as number;
    await waitFor('fake-agy 子进程出现', () => findFakeAgyPid(shellPid) !== undefined);
    const fakeAgyPid = findFakeAgyPid(shellPid) as number;

    const drainPromise = requestDrain(agent.base, 8_000);
    // 排空开始：busy 实例被推入 draining。
    await waitFor('实例转 draining', async () => (await health(agent.base, identityId)).state === 'draining');

    // 排空期间新回合一律 503 identity_unavailable_local。
    const rejected = await slowRound(agent.base, identityId, `att_${randomUUID()}`);
    expect(rejected.status).toBe(503);
    expect(await rejected.json()).toMatchObject({ error: { code: 'identity_unavailable_local' } });

    const drainRes = await drainPromise;
    expect(drainRes.status).toBe(200);
    expect(await drainRes.json()).toEqual({ completed: true, unfinished: [] });

    // 回合自然结束 → 排空完成 → 实例 stopped 并从注册表注销（2.4 停止注销）：
    // GET /v1/identities/:id 不再回 stopped 而是回 404 identity_not_found；
    // 直连句柄确认真实停止语义。
    const roundRes = await roundPromise;
    expect(roundRes.status).toBe(200);
    const gone = await fetch(`${agent.base}/v1/identities/${identityId}`, { signal: AbortSignal.timeout(5_000) });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toMatchObject({ error: { code: 'identity_not_found' } });
    const finalInst = agent.instance(identityId);
    expect(finalInst?.state).toBe('stopped');

    // 子进程均退出：agy-shell 与 fake-agy 都不允许残留（僵尸进程纪律）。
    await waitFor('agy-shell 进程退出', () => !pidAlive(shellPid));
    await waitFor('fake-agy 进程退出', () => !pidAlive(fakeAgyPid));
    await agent.close();
  });

  test('b) 超时不完成：completed:false 且 roundIds 恰一条，子进程仍存活（不强杀）', async () => {
    // agy-shell 回合超时必须在测试窗口外：显式设 600s 钉住「窗口内不触发」语义。
    // 简报字面建议设 0（关闭），但 agy-shell 配置校验要求 >0，设 0 会拒绝启动——
    // 以远超测试时长的大值等价落本场景（默认 300000 同样够用，显式化以便审读）。
    const agent = await startAgent({ AGY_SHELL_ROUND_TIMEOUT_MS: '600000' });
    const identityId = 'agy-drain-b';
    await startIdentity(agent.base, identityId);

    const attemptId = `att_${randomUUID()}`;
    const roundPromise = slowRound(agent.base, identityId, attemptId);
    await waitFor('实例转 busy', async () => (await health(agent.base, identityId)).state === 'busy');
    const shellPid = (await health(agent.base, identityId)).pid as number;
    await waitFor('fake-agy 子进程出现', () => findFakeAgyPid(shellPid) !== undefined);
    const fakeAgyPid = findFakeAgyPid(shellPid) as number;

    // 排空窗口 300ms << 回合时长 1.5s：必然超时返回未完成清单。
    const drainRes = await requestDrain(agent.base, 300);
    expect(drainRes.status).toBe(200);
    expect(await drainRes.json()).toEqual({
      completed: false,
      unfinished: [{ identityId, roundIds: [attemptId] }],
    });

    // 超时不强杀：实例停在 draining、两个子进程都仍存活（Review Focus 3）。
    expect((await health(agent.base, identityId)).state).toBe('draining');
    expect(pidAlive(shellPid), `agy-shell PID ${shellPid} 应仍存活`).toBe(true);
    expect(pidAlive(fakeAgyPid), `fake-agy PID ${fakeAgyPid} 应仍存活`).toBe(true);

    // 清场：回合自然结束后经路由显式 stop（在途回合已结算归零，409 守卫不再拦截）；
    // stop 成功即注销注册表（2.4 停止注销），GET 随后 404。
    const roundRes = await roundPromise;
    expect(roundRes.status).toBe(200);
    const stopRes = await fetch(`${agent.base}/v1/identities/${identityId}/stop`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    });
    expect(stopRes.status).toBe(202);
    expect(await stopRes.json()).toEqual({ state: 'stopped' });
    const gone = await fetch(`${agent.base}/v1/identities/${identityId}`, { signal: AbortSignal.timeout(5_000) });
    expect(gone.status).toBe(404);
    await waitFor('agy-shell 进程退出', () => !pidAlive(shellPid));
    await waitFor('fake-agy 进程退出', () => !pidAlive(fakeAgyPid));
    await agent.close();
  });

  test('c) drain 中 cancel：登记注销、活跃计数归零，排空按完成收敛并停实例', async () => {
    const agent = await startAgent();
    const identityId = 'agy-drain-c';
    await startIdentity(agent.base, identityId);

    const attemptId = `att_${randomUUID()}`;
    // 回合应答不作为断言面：cancel 后排空可能先停实例再截断应答（cancel 即登记注销的
    // 冻结语义），本场景钉的是排空收敛与进程清场。
    void slowRound(agent.base, identityId, attemptId).catch(() => undefined);
    await waitFor('实例转 busy', async () => (await health(agent.base, identityId)).state === 'busy');

    const drainPromise = requestDrain(agent.base, 8_000);
    await waitFor('实例转 draining', async () => (await health(agent.base, identityId)).state === 'draining');

    // 排空中取消在途回合：透传 agy-shell（其应答体只有 {cancelled:true}），登记随即注销。
    const cancelRes = await fetch(`${agent.base}/v1/rounds/${attemptId}/cancel`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ cancelled: true });

    // 活跃计数归零（回合事实终止）；drain 随即收敛为完成并停实例。
    await waitFor(
      '活跃计数归零',
      async () => {
        const h = await health(agent.base, identityId);
        return h.activeRounds === 0 || h.state === 'stopped';
      },
    );
    const drainRes = await drainPromise;
    expect(drainRes.status).toBe(200);
    expect(await drainRes.json()).toEqual({ completed: true, unfinished: [] });

    // 排空完成 → 实例 stopped 且注销注册表（2.4）：GET → 404，直连句柄确认 stopped。
    const gone = await fetch(`${agent.base}/v1/identities/${identityId}`, { signal: AbortSignal.timeout(5_000) });
    expect(gone.status).toBe(404);
    const finalInst = agent.instance(identityId);
    expect(finalInst?.state).toBe('stopped');
    await agent.close();
  });

  test('d) SSE 客户端断开全链路：上游取消（停产 + session/cancel）、回合结算回 ready', async () => {
    // rpc.log 观测需要 AGY_STATE_DIR：夹具白名单直传（见文件头观测口径）。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-drain-d-'));
    const agent = await startAgent({ AGY_STATE_DIR: path.join(root, 'state') });
    const identityId = 'agy-drain-d';
    await startIdentity(agent.base, identityId);
    const stateDir = path.join(root, 'state');

    // fake-agy 的 cwd（slow-stream.log 落点）由 agy-shell 在首个回合打开 ACP 传输时
    // 分配：拉起后快照 dsh-agy-native-* 目录，回合启动后的新增目录即本实例的 cwd。
    const knownBefore = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('dsh-agy-native-')));

    const attemptId = `att_${randomUUID()}`;
    const controller = new AbortController();
    const roundPromise = fetch(`${agent.base}/v1/identities/${identityId}/rounds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 读取有界：测试主动 abort 或 30s 兜底，二者任一先到。
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      body: JSON.stringify({
        correlation_id: `req-drain-${randomUUID()}`,
        attempt_id: attemptId,
        session_key: `sess-drain-${identityId}`,
        model: 'gemini-4-carbon-medium',
        messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
        stream: true,
      }),
    });
    pendingRounds.push(roundPromise.catch(() => undefined));
    await waitFor('实例转 busy', async () => (await health(agent.base, identityId)).state === 'busy');

    // 定位 fake-agy cwd：等新增临时目录出现（传输随本回合打开）。
    let fakeCwd = '';
    await waitFor('fake-agy 临时 cwd 出现', () => {
      const fresh = fs
        .readdirSync(os.tmpdir())
        .filter((name) => name.startsWith('dsh-agy-native-') && !knownBefore.has(name));
      if (fresh.length > 0) {
        fakeCwd = path.join(os.tmpdir(), fresh[0] ?? '');
        return true;
      }
      return false;
    });
    const shellPid = (await health(agent.base, identityId)).pid as number;
    await waitFor('fake-agy 子进程出现', () => findFakeAgyPid(shellPid) !== undefined);

    // 读到首个内容分片即断开：SSE 链路已建立且上游已产出。
    const res = await roundPromise;
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let seen = '';
    for (let i = 0; i < 20; i++) {
      const chunk = await Promise.race([reader?.read(), delay(5_000).then(() => ({ done: true, value: undefined }))]);
      if (!chunk || chunk.done) break;
      seen += decoder.decode(chunk.value);
      if (seen.includes('slow-chunk-1')) break;
    }
    expect(seen).toContain('slow-chunk-1');
    controller.abort();

    // 断开传播到上游：fake-agy 停止产出（分片数 <5）且出现 cancelled 终止行。
    const slowLog = path.join(fakeCwd, 'slow-stream.log');
    let slowLines: string[] = [];
    await waitFor('fake-agy 停止产出并记录 cancelled 终止行', () => {
      slowLines = fs.existsSync(slowLog) ? fs.readFileSync(slowLog, 'utf8').split('\n').filter(Boolean) : [];
      return slowLines.some((line) => line.startsWith('stopped:cancelled'));
    });
    const chunkCount = slowLines.filter((line) => line.startsWith('chunk:')).length;
    expect(chunkCount, `slow-stream.log：${slowLines.join(' | ')}`).toBeLessThan(5);

    // session/cancel 已送达上游（rpc.log 由夹具写入 AGY_STATE_DIR）。
    await waitFor('rpc.log 记录 session/cancel', () => {
      const rpcLog = path.join(stateDir, 'rpc.log');
      return fs.existsSync(rpcLog) && fs.readFileSync(rpcLog, 'utf8').includes('session/cancel');
    });

    // seat-agent 侧结算：登记注销（再 cancel → 404 round_not_found）、活跃计数归零回 ready。
    await waitFor('回合结算（登记注销）', async () => {
      const again = await fetch(`${agent.base}/v1/rounds/${attemptId}/cancel`, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
      });
      return again.status === 404;
    });
    const settled = await health(agent.base, identityId);
    expect(settled.state).toBe('ready');
    expect(settled.activeRounds).toBe(0);

    // 无排空参与：断开只终结回合，agy-shell 与 fake-agy 进程不受影响（对照 a/b/c）。
    expect(pidAlive(shellPid), `agy-shell PID ${shellPid} 应仍存活`).toBe(true);
    await agent.close();
  });
});
