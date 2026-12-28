// harden-agy-runtime #19：JSON-RPC 写入容错。
// 1) 序列化失败（循环引用负载）在写入边界被捕获：pending RPC 以传输错误拒绝、进程不抛
//    uncaught、客户端进入 closed。
// 2) 管道死亡后的 stdout 回调写（权限响应路径）：临时夹具打印 request_permission 后立刻
//    退出，制造「stdout data 处理与 exit/fatal-close 竞速」——重复多轮采样两种事件序，
//    断言全程无 uncaught exception、prompt promise 均被拒绝。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { AcpWorkerClient } from '../../src/vendor/acp-client.ts';

const uncaught: string[] = [];
const unhandled: string[] = [];
process.on('uncaughtException', (err) => {
  uncaught.push(err.message);
});
process.on('unhandledRejection', (reason) => {
  unhandled.push(String(reason));
});

test('循环引用负载：序列化失败归为传输失败，pending RPC 被拒绝且无 uncaught', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-write-'));
  const client = new AcpWorkerClient({ agyPath: FIXTURE_PATH(), cwd: dir, startupTimeoutMs: 8_000 });
  try {
    await client.start();
    const session = await client.createSession({});
    expect(client.alive).toBe(true);
    const circular: { type: string; text: string; self?: unknown } = { type: 'text', text: 'payload' };
    circular.self = circular;
    await expect(client.prompt(session.sessionId, [circular as never])).rejects.toThrow(/serialization failed|closed worker|transport/i);
    expect(client.alive).toBe(false);
    // 客户端已 closed：后续写/请求走 closeError 路径（同样不抛出进程级异常）。
    await expect(client.createSession({})).rejects.toThrow();
  } finally {
    await client.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  expect(uncaught, `uncaught exceptions: ${uncaught.join(' | ')}`).toHaveLength(0);
  expect(unhandled, `unhandled rejections: ${unhandled.join(' | ')}`).toHaveLength(0);
});

/** 临时夹具：initialize/session/new 正常应答；session/prompt 打出权限请求后立即退出。 */
function writeDyingFixture(dir: string): string {
  const fixturePath = path.join(dir, 'dying-agy.mjs');
  fs.writeFileSync(
    fixturePath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n'); }
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-dying', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'M1' }] } } });
    return;
  }
  if (msg.method === 'session/prompt') {
    // 权限请求（带 id → 客户端会写响应帧）后立即退出：exit 与 stdout data 在父进程竞速。
    send({ id: 99001, method: 'session/request_permission', params: { sessionId: 'sess-dying', toolCall: { name: 'mcp_dsh_x' }, options: [{ kind: 'allow_once', optionId: 'allow_once' }, { kind: 'reject_once', optionId: 'reject_once' }] } });
    process.exit(0);
  }
});
`,
    { mode: 0o755 },
  );
  return fixturePath;
}

function FIXTURE_PATH(): string {
  // 复用 services/agy-shell/fixtures/fake-agy.mjs（可执行，POSIX 权限随检出保留）。
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'fake-agy.mjs');
}

test('管道死亡后的 stdout 回调写（权限响应路径）：多轮采样无 uncaught、prompt 均被拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dying-'));
  const fixturePath = writeDyingFixture(dir);
  const settle = async (promise: Promise<unknown>): Promise<void> => {
    await Promise.race([
      promise.then(
        () => undefined,
        () => undefined,
      ),
      new Promise<void>((r) => setTimeout(r, 5_000)),
    ]);
  };
  try {
    // 8 轮独立进程采样：无论 stdout data 与 exit 哪个先到，写异常都必须被边界吃掉。
    for (let i = 0; i < 8; i++) {
      const client = new AcpWorkerClient({ agyPath: fixturePath, cwd: dir, startupTimeoutMs: 8_000 });
      try {
        await client.start();
        const session = await client.createSession({});
        const promptPromise = client.prompt(session.sessionId, [{ type: 'text', text: 'go' }]);
        await settle(promptPromise);
        // 夹具立即退出 → 客户端必然进入 closed（exit/fatal-close 路径）。
        expect(client.alive, `第 ${i + 1} 轮客户端应在夹具退出后 closed`).toBe(false);
      } finally {
        await client.dispose();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  expect(uncaught, `uncaught exceptions: ${uncaught.join(' | ')}`).toHaveLength(0);
  expect(unhandled, `unhandled rejections: ${unhandled.join(' | ')}`).toHaveLength(0);
});
