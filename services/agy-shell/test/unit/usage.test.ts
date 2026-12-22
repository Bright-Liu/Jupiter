// Task 5（tasks.md 2.2）：usage 提取与两代 input 口径归一失败测试。
//
// 归一口径（简报 a) 数值示例钉死，实现写入 src/usage.ts 函数文档注释）：
// inputTokens+cachedReadTokens+cachedWriteTokens 与 totalTokens 一致（组合+output+thought
// === total）时按组合取 prompt；不一致（旧代 input 已含缓存读，组合重复计入）时以
// totalTokens 为准：prompt = total − output − thought，缓存读不重复计入。
//
// d) 集成断言口径：SIMULATE_USAGE_UPDATE 流式回合结束后，end 事件 usage 深等于
// session/prompt 最终 usage（fixture 钉死六字段）的归一结果恰好一次。usage_update 的
// 水位字段名是 used/size，断言 end 事件 usage 序列化后不含这两个键；注意水位值 4096
// 与合法 inputTokens=4096 数值巧合，不能按数值字符串断言缺席。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { normalizeUsage } from '../../src/usage.ts';
import type { RoundEndEvent } from '../../src/round-registry.ts';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';
import type { ShellServer } from '../../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');

const CATALOG = [
  { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
];

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-usage-'));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = stateDir;
  process.env.AGY_SHELL_IDENTITY_ID = 'it-usage';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  process.env.AGY_SHELL_QUOTATYPE = 'arjuna';
  delete process.env.AGY_SHELL_ROUND_TIMEOUT_MS;
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  const server = await startShellServer(cfg);
  return { server, dir };
}

async function chat(port: number, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

/** 收集 roundEvents 的 sink；返回带等待能力的包装（与 rounds.test.ts 同款）。 */
function collectRoundEvents(server: ShellServer) {
  const events: RoundEndEvent[] = [];
  const waiters: Array<{ match: (e: RoundEndEvent) => boolean; resolve: (e: RoundEndEvent) => void }> = [];
  server.roundEvents.push((event) => {
    events.push(event);
    const idx = waiters.findIndex((w) => w.match(event));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      w.resolve(event);
    }
  });
  return {
    events,
    wait: (match: (e: RoundEndEvent) => boolean, timeoutMs: number) =>
      new Promise<RoundEndEvent>((resolve, reject) => {
        const found = events.find(match);
        if (found) { resolve(found); return; }
        const timer = setTimeout(() => reject(new Error(`round event not seen within ${timeoutMs}ms; got ${JSON.stringify(events)}`)), timeoutMs);
        waiters.push({
          match: (e) => { clearTimeout(timer); return match(e); },
          resolve,
        });
      }),
  };
}

test('a) prompt usage 入账：组合与 total 一致时按组合归一，raw 原样保留', () => {
  const raw = { inputTokens: 100, outputTokens: 50, thoughtTokens: 10, cachedReadTokens: 20, totalTokens: 180 };
  const r = normalizeUsage(raw, { quotatype: 'arjuna' });
  expect(r.status).toBe('ok');
  // 180 − 50 − 10 = 120 = input 100 + cachedRead 20 + cachedWrite 0（组合口径自洽）。
  expect(r.normalized).toEqual({
    prompt_tokens: 120,
    candidates_tokens: 50,
    thoughts_tokens: 10,
    cached_tokens: 20,
    total_tokens: 180,
    quotatype: 'arjuna',
  });
  expect(r.raw).toEqual(raw);
});

test('b) 缺 usage：undefined 与空对象 → status missing、reason 非空、normalized 不填零', () => {
  for (const raw of [undefined, {}] as const) {
    const m = normalizeUsage(raw, { quotatype: 'arjuna' });
    expect(m.status).toBe('missing');
    expect(typeof m.reason).toBe('string');
    expect(m.reason!.length).toBeGreaterThan(0);
    expect(m.normalized).toBeUndefined();
  }
});

test('c) 两代差异：旧代 input 已含缓存读（组合超出 total）→ 以 totalTokens 为准，缓存读不重复计入', () => {
  // 旧代口径：inputTokens=1400 已包含缓存读 400，totalTokens = input + output = 1450。
  // 新代组合 input+cachedRead+cachedWrite+output+thought = 1850 ≠ 1450（组合重复计入），
  // 判定不一致 → 以 totalTokens 为准：prompt = 1450 − 50 − 0 = 1400（= input，未叠加缓存读）。
  const r = normalizeUsage(
    { inputTokens: 1400, outputTokens: 50, thoughtTokens: 0, cachedReadTokens: 400, cachedWriteTokens: 0, totalTokens: 1450 },
    { quotatype: 'arjuna' },
  );
  expect(r.status).toBe('ok');
  expect(r.normalized).toEqual({
    prompt_tokens: 1400,
    candidates_tokens: 50,
    thoughts_tokens: 0,
    cached_tokens: 400,
    total_tokens: 1450,
    quotatype: 'arjuna',
  });
  // 归一后自洽：prompt + candidates + thoughts === total。
  expect(r.normalized!.prompt_tokens + r.normalized!.candidates_tokens + r.normalized!.thoughts_tokens)
    .toBe(r.normalized!.total_tokens);
});

test('d) usage_update 不入账：SIMULATE_USAGE_UPDATE 流式回合 end 事件 usage 只含 session/prompt 最终 usage 一次', async () => {
  const { server } = await startServer();
  const sink = collectRoundEvents(server);
  try {
    const r = await chat(server.port, {
      model: 'gemini-4-carbon',
      stream: true,
      messages: [{ role: 'user', content: 'SIMULATE_USAGE_UPDATE' }],
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain('usage-notified');
    expect(r.text).toContain('data: [DONE]');

    const end = await sink.wait((e) => e.reason === 'completed', 5_000);
    expect(end.kind).toBe('end');
    // 该回合恰好一个 end 事件：usage 只入账一次。
    expect(sink.events.length).toBe(1);
    // fixture 最终 session/prompt usage：input 4096 / output 64 / cachedRead 128 /
    // cachedWrite 0 / thought 0 / total 4288。归一：组合 4096+128+0 与 total 自洽
    // （4224+64+0 === 4288）→ prompt_tokens = 4224。
    expect(end.usage).toEqual({
      status: 'ok',
      normalized: {
        prompt_tokens: 4224,
        candidates_tokens: 64,
        thoughts_tokens: 0,
        cached_tokens: 128,
        total_tokens: 4288,
        quotatype: 'arjuna',
      },
      raw: {
        inputTokens: 4096,
        outputTokens: 64,
        cachedReadTokens: 128,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 4288,
      },
    });
    // usage_update 通知的字段形态是 used/size 水位键：end 事件 usage 不得出现。
    // （水位值 4096 与 inputTokens=4096 数值巧合，按数值断言会误伤合法入账值。）
    const serialized = JSON.stringify(end.usage);
    expect(serialized).not.toContain('"used"');
    expect(serialized).not.toContain('"size"');
  } finally {
    await server.close();
  }
});
