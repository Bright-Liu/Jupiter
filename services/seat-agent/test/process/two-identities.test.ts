// Task 7 Step 4（tasks.md 3.1）：两身份并行进程隔离测试。
//
// 场景：seat-agent 以 allocateIdentityDir 建出两个身份目录，再各拉起一个完全独立的
// agy-shell 子进程（entryPath 指向 services/agy-shell/dist/main.js，AGY_BIN 用
// fake-agy 夹具），各发一条非流式回合。
//
// 简报 4 点澄清的落地口径（本测试的取舍）：
// 1. 「两实例 MCP 会话令牌互用被拒」在黑盒 HTTP 面不可直接演练：agy-shell 的回环
//    MCP 桥令牌只在进程内部使用，不出网，拿 A 的桥令牌打 B 的桥无法从外部构造。
//    因此隔离断言落在「状态与目录隔离」上——同名 sessionKey（x-agy-session 同值）
//    在两实例各自产生独立会话（各自恰好一次 session/new），两实例日志与轨迹库
//    分属各自身份目录，/healthz identity_id 互不串。
// 2. fake-agy 的 AGY_STATE_DIR 由本测试构造，指到各自身份 geminiDir 下的
//    antigravity-cli（真实 agy 的状态目录形态）。夹具把启动 argv 追加写进
//    AGY_STATE_DIR/argv.log、session/* RPC 追加写进 AGY_STATE_DIR/rpc.log，
//    据此断言两实例注入的 --gemini-dir/--app-data-dir 与会话记录互不串目录。
//    AGY_STATE_DIR 是测试专用变量，不属于 seat-agent→agy-shell 环境契约。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import { allocateIdentityDir, type IdentityDir } from '../../src/identity-dirs.ts';
import { spawnShellProcess, type ShellProcess } from '../../src/shell-process.ts';
import { metrics } from '../../src/metrics.ts';
import { ShaMismatchError, writeReceipt } from '../../src/version-pin.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVICES_ROOT = path.join(HERE, '..', '..', '..');
const AGY_SHELL_ENTRY = path.join(SERVICES_ROOT, 'agy-shell', 'dist', 'main.js');
const FAKE_AGY = path.join(SERVICES_ROOT, 'agy-shell', 'fixtures', 'fake-agy.mjs');

const spawned: ShellProcess[] = [];
afterAll(async () => {
  for (const shell of spawned) {
    await shell.kill().catch(() => {});
  }
});

/** 组装 seat-agent→agy-shell 环境契约 + 测试专用的 AGY_STATE_DIR。 */
function shellEnv(identity: IdentityDir, readyFile: string, stateDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    AGY_SHELL_IDENTITY_ID: identity.identityId,
    AGY_SHELL_IDENTITY_ROOT: identity.root,
    AGY_SHELL_READY_FILE: readyFile,
    AGY_BIN: FAKE_AGY,
    AGY_STATE_DIR: stateDir,
  };
}

/** 读身份目录里的 argv.log，返回 serving（acp --stdio）调用的 argv 数组。 */
function readServingArgv(stateDir: string): string[] {
  const raw = fs.readFileSync(path.join(stateDir, 'argv.log'), 'utf8');
  const lines = raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as string[]);
  const serving = lines.find((argv) => argv.includes('acp') && argv.includes('--stdio'));
  expect(serving, `argv.log 应含 acp --stdio 调用行：${raw}`).toBeDefined();
  return serving as string[];
}

function argvValue(argv: string[], flag: string): string | undefined {
  return argv[argv.indexOf(flag) + 1];
}

/** 读 metrics 快照面里 sha_mismatch 启动失败计数（Task 9 迁移后的读数口）。 */
function readStartFailures(): number {
  return (
    metrics.snapshot().find((m) => m.name === 'jupiter_agy_process_start_failures_total' && m.labels['reason'] === 'sha_mismatch')?.value ?? 0
  );
}

test('两身份并行：端口/身份互不串，目录与会话各自独立，kill 正常退出', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-two-id-'));
  const idA = allocateIdentityDir(root, 'agy-a');
  const idB = allocateIdentityDir(root, 'agy-b');
  // AGY_STATE_DIR 落在身份 geminiDir 内：fake-agy 的日志与轨迹库随之进身份目录。
  // （生产 env 组装必须先过 sanitizeShellEnv 剔除它；测试夹具直传属白名单用法。）
  const stateA = path.join(idA.geminiDir, 'antigravity-cli');
  const stateB = path.join(idB.geminiDir, 'antigravity-cli');

  // Task 8：healthy 版本可正常启动——spawn 前对 AGY_BIN（fake-agy 发布物）做收据
  // 校验，ok 路径走真实 spawn 链路（两实例共用同一份发布物收据）。
  const receiptPath = path.join(root, 'agy-receipt.json');
  await writeReceipt(FAKE_AGY, receiptPath);

  const shellA = await spawnShellProcess({
    entryPath: AGY_SHELL_ENTRY,
    env: shellEnv(idA, path.join(root, 'ready-a.json'), stateA),
    readyTimeoutMs: 20_000,
    verify: { mode: 'required', binaryPath: FAKE_AGY, receiptPath },
  });
  spawned.push(shellA);
  const shellB = await spawnShellProcess({
    entryPath: AGY_SHELL_ENTRY,
    env: shellEnv(idB, path.join(root, 'ready-b.json'), stateB),
    readyTimeoutMs: 20_000,
    verify: { mode: 'required', binaryPath: FAKE_AGY, receiptPath },
  });
  spawned.push(shellB);

  // 两实例均就绪且完全独立：内核各分各的端口，进程各是各的 pid。
  expect(shellA.port).toBeGreaterThan(0);
  expect(shellB.port).toBeGreaterThan(0);
  expect(shellA.port).not.toBe(shellB.port);
  expect(shellA.pid).not.toBe(shellB.pid);

  const health = async (port: number): Promise<Record<string, unknown>> => {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  const healthA = await health(shellA.port);
  const healthB = await health(shellB.port);
  expect(healthA['identity_id']).toBe('agy-a');
  expect(healthB['identity_id']).toBe('agy-b');

  // 各发一条非流式回合，两实例用同名 sessionKey（x-agy-session 同值）。
  const sessionKey = 'sk-two-identities-shared';
  const round = async (port: number): Promise<void> => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agy-session': sessionKey,
        'x-jupiter-correlation-id': 'req-two-identities',
        'x-jupiter-attempt-id': `att_${randomUUID()}`,
      },
      body: JSON.stringify({
        model: 'gemini-4-carbon-medium',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    expect(json.choices?.[0]?.message?.content).toBeTruthy();
  };
  await round(shellA.port);
  await round(shellB.port);

  // a) fake-agy 收到的目录参数分属各自身份目录：A 的 argv 指向 A 的 gemini/app-data，
  //    B 同理；两份 argv.log 物理上就在各自身份的 geminiDir 内。
  const argvA = readServingArgv(stateA);
  const argvB = readServingArgv(stateB);
  expect(argvValue(argvA, '--gemini-dir')).toBe(idA.geminiDir);
  expect(argvValue(argvA, '--app-data-dir')).toBe(idA.appDataDir);
  expect(argvValue(argvB, '--gemini-dir')).toBe(idB.geminiDir);
  expect(argvValue(argvB, '--app-data-dir')).toBe(idB.appDataDir);
  expect(path.dirname(path.join(stateA, 'argv.log'))).toBe(stateA);
  expect(path.dirname(path.join(stateB, 'argv.log'))).toBe(stateB);

  // b) 同名 sessionKey 在两实例各自产生独立会话：各记恰好一次 session/new，
  //    fake-agy 轨迹库（conversations/*.db）也是各一份、各在各的身份目录里。
  const countSessionNew = (stateDir: string): number => {
    const rpc = fs.readFileSync(path.join(stateDir, 'rpc.log'), 'utf8');
    return rpc.split('session/new').length - 1;
  };
  expect(countSessionNew(stateA)).toBe(1);
  expect(countSessionNew(stateB)).toBe(1);
  expect(fs.readdirSync(path.join(stateA, 'conversations'))).toHaveLength(1);
  expect(fs.readdirSync(path.join(stateB, 'conversations'))).toHaveLength(1);

  // c) kill 后 waitExit 返回且 child.killed；A 停服不影响 B。
  await shellA.kill();
  expect(shellA.child.killed).toBe(true);
  const exit = await shellA.waitExit();
  expect(exit.code === 0 || exit.signal === 'SIGTERM').toBe(true);
  expect(shellA.child.exitCode !== null || shellA.child.signalCode !== null).toBe(true);
  await expect(fetch(`http://127.0.0.1:${shellA.port}/healthz`)).rejects.toThrow();
  const healthBAfter = await health(shellB.port);
  expect(healthBAfter['identity_id']).toBe('agy-b');

  await shellB.kill();
  expect(shellB.child.killed).toBe(true);
  await shellB.waitExit();
});

// Review Focus 3 的防泄漏回归：就绪超时路径 throw 前必须先杀已 spawn 的子进程。
// 用一个只睡不写的假入口模拟「进程活着但永远不出就绪文件」的场景，
// 断言 spawnShellProcess 超时抛错后子进程已被终止，不残留。
test('就绪超时：抛错且已 spawn 的子进程被终止（防泄漏）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-ready-timeout-'));
  // 假入口：注册一个不会触发的长定时器保持进程存活，但从不写就绪文件。
  const sleeper = path.join(root, 'sleep-forever.mjs');
  fs.writeFileSync(sleeper, 'setTimeout(() => {}, 1 << 30);\n');

  await expect(
    spawnShellProcess({
      entryPath: sleeper,
      env: { ...process.env, AGY_SHELL_READY_FILE: path.join(root, 'never.json') },
      readyTimeoutMs: 400,
      // 假入口不是发布物，无可校验摘要：显式 opt-out（修复轮 1 后 verify 必填）。
      verify: { mode: 'skip' },
    }),
  ).rejects.toThrow(/等待 agy-shell 就绪文件超时/);

  // 直接查进程表：超时路径结束后不允许残留挂着假入口的 node 进程。
  const leftover = spawnSync('pgrep', ['-f', 'seat-agent-ready-timeout-.*sleep-forever'], { encoding: 'utf8' });
  expect(leftover.status, `不应残留假入口进程：${leftover.stdout}`).toBe(1);
});

// 修复轮 1：忽略 SIGTERM 的子进程在宽限期后必须被 SIGKILL 升级终止，不允许带活遗留。
// 夹具进程注册空 SIGTERM 处理器保持存活，就绪文件永不出现 → 走失败路径 terminateChild；
// killGraceMs 调短到 300ms，断言抛错后进程表无残留——夹具对 SIGTERM 免疫，能死只能靠
// SIGKILL 升级路径生效（旧实现的定时器在返回前被 clearTimeout，升级永不触发，本测试红）。
test('忽略 SIGTERM 的子进程在宽限期后被 SIGKILL 升级终止（修复轮 1）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-sigkill-'));
  const stubborn = path.join(root, 'ignore-sigterm.mjs');
  fs.writeFileSync(stubborn, "process.on('SIGTERM', () => {});\nsetInterval(() => {}, 1 << 30);\n");

  await expect(
    spawnShellProcess({
      entryPath: stubborn,
      env: { ...process.env, AGY_SHELL_READY_FILE: path.join(root, 'never.json') },
      readyTimeoutMs: 400,
      killGraceMs: 300,
      // 假入口不是发布物，无可校验摘要：显式 opt-out（修复轮 1 后 verify 必填）。
      verify: { mode: 'skip' },
    }),
  ).rejects.toThrow(/等待 agy-shell 就绪文件超时/);

  // 查进程表：对 SIGTERM 免疫的进程已被升级 SIGKILL 干掉。
  const leftover = spawnSync('pgrep', ['-f', 'seat-agent-sigkill-.*ignore-sigterm'], { encoding: 'utf8' });
  expect(leftover.status, `不应残留假入口进程：${leftover.stdout}`).toBe(1);
});

// Task 8 Step 4（tasks.md 3.2）：错误收据下 spawn 被拒且无新进程。
// 收据是正确发布物的，被校验对象是篡改副本（复制 fake-agy 后追加一行）→
// receipt-mismatch：不 spawn、抛 ShaMismatchError、sha_mismatch 失败计数 +1、
// 进程表无任何挂本测试临时目录条目的进程。
test('错误收据：spawn 被拒（ShaMismatchError）且无新进程', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-agent-sha-mismatch-'));
  const receiptPath = path.join(root, 'receipt.json');
  await writeReceipt(FAKE_AGY, receiptPath);
  const tampered = path.join(root, 'tampered-agy.mjs');
  fs.copyFileSync(FAKE_AGY, tampered);
  fs.appendFileSync(tampered, '// tampered\n');
  // 只睡不写的假入口：实现若错误地先 spawn 再校验，会以就绪超时失败，被 instanceof 拦下。
  const sleeper = path.join(root, 'sleep-forever.mjs');
  fs.writeFileSync(sleeper, 'setTimeout(() => {}, 1 << 30);\n');

  const before = readStartFailures();
  const err: unknown = await spawnShellProcess({
    entryPath: sleeper,
    env: { ...process.env, AGY_SHELL_READY_FILE: path.join(root, 'never.json') },
    readyTimeoutMs: 20_000,
    verify: { mode: 'required', binaryPath: tampered, receiptPath },
  }).catch((e: unknown) => e);

  expect(err).toBeInstanceOf(ShaMismatchError);
  expect((err as ShaMismatchError).result.reason).toBe('receipt-mismatch');
  expect(readStartFailures()).toBe(before + 1);

  // 进程表断言：无任何命令行含本测试临时目录名的进程（没有任何子进程被拉起过）。
  const leftover = spawnSync('pgrep', ['-f', 'seat-agent-sha-mismatch-'], { encoding: 'utf8' });
  expect(leftover.status, `不应残留本场景子进程：${leftover.stdout}`).toBe(1);
});

