// Task 3 Step 2：回合接口生产化失败测试（简报 a–f 六场景）。
// 关联 ID 校验用 @jupiter/contracts 的 correlationIdSchema/attemptIdSchema 同一契约；
// 场景触发词沿用 fixtures/fake-agy.mjs 的 SIMULATE_ 前缀惯例。
//
// 观测口径说明（简报两点澄清的落地选择）：
// 1. b) 「fake-agy stdin 关闭、rpc.log 无后续分片」钉住的事实是「客户端 abort 后上游不再
//    产出新分片」。实测采用假上游输出观察点：SIMULATE_SLOW_STREAM 每产出一个分片向 cwd 的
//    slow-stream.log 追加一行标记，abort 后标记数停在 <5 且出现 stopped:cancelled 终止行。
// 2. e) 流式响应一旦冲刷过内容分片，HTTP 状态已提交 200，字面 502 无法再出现在同一连接上；
//    本测试用「响应以 upstream_error 错误帧收尾 + end 事件 reason=upstream_error +
//    同触发词非流式请求字面 502」钉住简报「响应以 502 结束」的同一事实。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { correlationIdSchema, attemptIdSchema } from '@jupiter/contracts';
import { loadShellConfig } from '../../src/shell-config.ts';
import { startShellServer } from '../../src/server.ts';
import type { RoundEndEvent } from '../../src/round-registry.ts';
import type { ShellServer } from '../../src/server.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '..', '..', 'fixtures', 'fake-agy.mjs');

const CATALOG = [
  { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
];

async function startServer(overrides: { roundTimeoutMs?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-rounds-'));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = stateDir;
  process.env.AGY_SHELL_IDENTITY_ID = 'it-rounds';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  if (overrides.roundTimeoutMs !== undefined) {
    process.env.AGY_SHELL_ROUND_TIMEOUT_MS = String(overrides.roundTimeoutMs);
  } else {
    delete process.env.AGY_SHELL_ROUND_TIMEOUT_MS;
  }
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  const server = await startShellServer(cfg);
  return { server, dir };
}

const base = (port: number) => `http://127.0.0.1:${port}`;

interface ChatResponse {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

async function chat(
  port: number,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<ChatResponse> {
  const res = await fetch(`${base(port)}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, headers: res.headers, text, json };
}

/** 收集 roundEvents 的 sink；返回带按 reason 等待能力的包装。 */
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

function parseSse(text: string): any[] {
  return text
    .split('\n\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)));
}

test('a) 正常完成：关联头回显 + end 事件（completed, totalMs>0），usage_update 通知不破坏回合', async () => {
  const { server, dir } = await startServer();
  const sink = collectRoundEvents(server);
  try {
    const attemptId = `att_${randomUUID()}`;
    expect(correlationIdSchema.safeParse('req_test12345678').success).toBe(true);
    expect(attemptIdSchema.safeParse(attemptId).success).toBe(true);
    const r = await chat(
      server.port,
      { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hello' }] },
      { 'x-jupiter-correlation-id': 'req_test12345678', 'x-jupiter-attempt-id': attemptId },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get('x-jupiter-correlation-id')).toBe('req_test12345678');
    expect(r.headers.get('x-jupiter-attempt-id')).toBe(attemptId);
    expect(r.headers.get('x-jupiter-round-id')).toBe(attemptId);

    // SIMULATE_USAGE_UPDATE：回合中先发 usage_update 通知，最终结果仍带 usage。
    const u = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'SIMULATE_USAGE_UPDATE' }],
    });
    expect(u.status).toBe(200);
    expect(u.json.usage.total_tokens).toBeGreaterThan(0);
    expect(u.json.choices[0].message.content).toContain('usage-notified');

    const end = await sink.wait(
      (e) => e.kind === 'end' && e.correlationId === 'req_test12345678',
      5_000,
    );
    expect(end.attemptId).toBe(attemptId);
    expect(end.reason).toBe('completed');
    expect(end.totalMs).toBeGreaterThan(0);
    // 每个回合恰好一个 end 事件（两次请求两个）。
    expect(sink.events.filter((e) => e.kind === 'end').length).toBe(2);
    expect(fs.existsSync(path.join(dir, 'slow-stream.log'))).toBe(false);
  } finally {
    await server.close();
  }
});

test('b) 中途断开：首片后 abort fetch → 500ms 内 end(client_disconnected)，上游停止产出新分片', async () => {
  const { server, dir } = await startServer();
  const sink = collectRoundEvents(server);
  try {
    const controller = new AbortController();
    const res = await fetch(`${base(server.port)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-carbon',
        stream: true,
        messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
      }),
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    // 首片可能被 TCP 分帧拆开（role 帧与首个 delta 分次到达），循环读到首个内容分片为止。
    const decoder = new TextDecoder();
    let firstText = '';
    for (let i = 0; i < 10; i++) {
      const read = await reader.read();
      if (read.done) break;
      firstText += decoder.decode(read.value);
      if (firstText.includes('slow-chunk-1')) break;
    }
    expect(firstText).toContain('slow-chunk-1');

    const abortAt = Date.now();
    controller.abort();
    await reader.read().catch(() => undefined);

    const end = await sink.wait((e) => e.reason === 'client_disconnected', 500);
    expect(end.kind).toBe('end');
    expect(end.totalMs).toBeGreaterThan(0);

    // 上游观察点（本测试选用的落地方式）：abort 后 fake-agy 停止产出新分片。
    // stopped:cancelled 终止行出现即上游已感知取消；完整慢流应有 5 个 chunk 标记。
    const logPath = path.join(dir, 'slow-stream.log');
    let lines: string[] = [];
    for (let i = 0; i < 40; i++) {
      lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean) : [];
      if (lines.some((l) => l.startsWith('stopped:cancelled'))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(lines.some((l) => l.startsWith('stopped:cancelled')), `slow-stream.log: ${lines.join(' | ')}`).toBe(true);
    const chunkCount = lines.filter((l) => l.startsWith('chunk:')).length;
    expect(chunkCount, `upstream must stop producing after abort; log: ${lines.join(' | ')}`).toBeLessThan(5);
    expect(Date.now() - abortAt).toBeLessThan(5_000);

    // rpc.log 同步佐证：session/cancel 已送达上游。
    const rpcLog = fs.readFileSync(path.join(dir, 'rpc.log'), 'utf8');
    expect(rpcLog).toContain('session/cancel');
  } finally {
    await server.close();
  }
});

test('c) 显式取消：/internal/rounds/:id/cancel → 200，回合以 502 upstream_error(cancelled) 终止；未知 roundId → 404', async () => {
  const { server } = await startServer();
  const sink = collectRoundEvents(server);
  try {
    const roundId = `att_${randomUUID()}`;
    const turnPromise = chat(
      server.port,
      {
        model: 'gemini-4-carbon',
        stream: true,
        messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
      },
      { 'x-jupiter-attempt-id': roundId },
    );

    // 慢流进行中（首个内容分片在 ~300ms，此时回合已登记且未冲刷内容）发起取消。
    await new Promise((r) => setTimeout(r, 80));
    const cancelRes = await fetch(`${base(server.port)}/internal/rounds/${roundId}/cancel`, { method: 'POST' });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ cancelled: true });

    const turn = await turnPromise;
    expect(turn.status).toBe(502);
    expect(turn.json.error.code).toBe('upstream_error');
    expect(turn.json.error.message).toContain('cancelled');

    const end = await sink.wait((e) => e.reason === 'cancelled', 2_000);
    expect(end.correlationId.length).toBeGreaterThan(0);
    expect(end.attemptId).toBe(roundId);
    expect(end.totalMs).toBeGreaterThan(0);

    // 不存在的 roundId → 404。
    const missing = await fetch(`${base(server.port)}/internal/rounds/att_${randomUUID()}/cancel`, { method: 'POST' });
    expect(missing.status).toBe(404);
  } finally {
    await server.close();
  }
});

test('d) 超时：roundTimeoutMs=200 发慢流 → 响应以 504 结束，end 事件 reason=timeout', async () => {
  const { server } = await startServer({ roundTimeoutMs: 200 });
  const sink = collectRoundEvents(server);
  try {
    const res = await fetch(`${base(server.port)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-4-carbon',
        stream: true,
        messages: [{ role: 'user', content: 'SIMULATE_SLOW_STREAM' }],
      }),
    });
    expect(res.status).toBe(504);
    const body = await res.json();
    expect(body.error.code).toBe('round_timeout');

    const end = await sink.wait((e) => e.reason === 'timeout', 2_000);
    expect(end.kind).toBe('end');
    expect(end.totalMs).toBeGreaterThanOrEqual(200);
    expect(end.totalMs).toBeLessThan(5_000);
  } finally {
    await server.close();
  }
});

test('e) 断流保留：MIDSTREAM_DROP 分片非空、响应以 upstream_error 收尾、不发起新身份重放', async () => {
  const { server, dir } = await startServer();
  const sink = collectRoundEvents(server);
  try {
    const res = await fetch(`${base(server.port)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agy-session': 'sk-drop' },
      body: JSON.stringify({
        model: 'gemini-4-carbon',
        stream: true,
        messages: [{ role: 'user', content: 'SIMULATE_MIDSTREAM_DROP' }],
      }),
    });
    const text = await res.text();
    // 已收到的分片内容非空：两个分片都抵达客户端。
    expect(text).toContain('drop-part-1;');
    expect(text).toContain('drop-part-2;');
    // 响应以 upstream_error 错误帧收尾（流式连接上 502 的等价事实，见文件头说明）。
    expect(text).toContain('"type":"upstream_error"');

    const end = await sink.wait((e) => e.reason === 'upstream_error', 5_000);
    expect(end.kind).toBe('end');

    // 不发起新身份重放：该会话 rpc.log 无第二次 session/new。
    const rpcLog = fs.readFileSync(path.join(dir, 'rpc.log'), 'utf8');
    const newSessions = rpcLog.split('\n').filter((line) => line.startsWith('session/new:')).length;
    expect(newSessions, `rpc.log:\n${rpcLog}`).toBe(1);

    // 同触发词非流式请求：字面 502 upstream_error（错误映射对断流生效）。
    const nonStream = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: 'SIMULATE_MIDSTREAM_DROP' }],
    }, { 'x-agy-session': 'sk-drop-2' });
    expect(nonStream.status).toBe(502);
    expect(nonStream.json.error.code).toBe('upstream_error');
  } finally {
    await server.close();
  }
});

test('f) 非法关联头 → 400；end 事件不产生（回合未登记）', async () => {
  const { server } = await startServer();
  const sink = collectRoundEvents(server);
  try {
    const badCorrelation = await chat(
      server.port,
      { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      { 'x-jupiter-correlation-id': 'bad id!' },
    );
    expect(badCorrelation.status).toBe(400);

    const badAttempt = await chat(
      server.port,
      { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] },
      { 'x-jupiter-attempt-id': 'att_not-a-uuid' },
    );
    expect(badAttempt.status).toBe(400);

    await new Promise((r) => setTimeout(r, 100));
    expect(sink.events.length).toBe(0);
  } finally {
    await server.close();
  }
});
