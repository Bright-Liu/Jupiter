// Task 6（tasks.md 2.3）：LedgerSink 与台账事件映射失败测试。
//
// 绑定口径（审查裁决三条的测试落点）：
// 1. raw 不入台账事件或日志：sink.events 与 logSink 输出的 JSON 串不含 usage.raw 的
//    inputTokens 等原始键；toChannel2LedgerEvent 映射只取 NormalizedUsage.normalized。
// 2. usageSource：tool_calls 收尾（ACP 挂起）的中间步估算标 'intermediate'，传给
//    toChannel2LedgerEvent 必须 throw（防双计入账）；正常 stop/length 终局标 'final'。
//    fake-agy 无法注入 tool_calls 收尾场景，该口径以 ledger-sink 单测直接构造事件覆盖。
// 3. errorClass：成功为 null；失败按 server 侧映射（超时 round_timeout 直取本地码）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { expect, test } from 'vitest';
import { channel2LedgerEventSchema } from '@jupiter/contracts';
import {
  IntermediateUsageError,
  UsageMissingError,
  createInMemorySink,
  createLogSink,
  toChannel2LedgerEvent,
  type AgyRuntimeEvent,
} from '../../src/ledger-sink.ts';
import type { RoundEndEvent } from '../../src/round-registry.ts';
import { createLogger, type Logger } from '../../src/logger.ts';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-ledger-'));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = stateDir;
  process.env.AGY_SHELL_IDENTITY_ID = 'it-ledger';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  delete process.env.AGY_SHELL_ROUND_TIMEOUT_MS;
  const cfg = loadShellConfig();
  cfg.agy.workingDirectory = dir;
  const server = await startShellServer(cfg);
  return { server, dir };
}

async function chat(port: number, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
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

/** 内存捕获 logger：逐行 JSON，供 logSink 输出断言。 */
function captureLogger(): { logger: Logger; lines: () => string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(c: Buffer, _enc, cb) { chunks.push(c.toString('utf8')); cb(); },
  });
  return { logger: createLogger({ destination: stream }), lines: () => chunks.join('').split('\n').filter(Boolean) };
}

/** 构造一个成功终局的 end 事件（六字段归一用量），供映射单测复用。 */
function successEndEvent(overrides: Partial<AgyRuntimeEvent> = {}): AgyRuntimeEvent {
  return {
    kind: 'end',
    channel: 'channel2',
    correlationId: 'req_ledger_unit_01',
    attemptId: `att_${randomUUID()}`,
    identityId: 'it-ledger',
    model: 'gemini-4-carbon',
    sessionKey: 'sk-unit',
    status: 'success',
    errorClass: null,
    firstChunkMs: 12,
    totalMs: 120,
    usage: {
      status: 'ok',
      normalized: {
        prompt_tokens: 120,
        candidates_tokens: 50,
        thoughts_tokens: 10,
        cached_tokens: 20,
        total_tokens: 180,
        quotatype: 'arjuna',
      },
    },
    receivedAt: '2026-12-22T00:00:00.000Z',
    startedAt: '2026-12-22T00:00:00.005Z',
    finishedAt: '2026-12-22T00:00:00.125Z',
    usageSource: 'final',
    ...overrides,
  };
}

test('a) 回合完成：inMemorySink 收到 start+end 两条，start 含关联组，end 含 success 与 final 用量', async () => {
  const { server } = await startServer();
  const sink = createInMemorySink();
  server.sinks.push(sink);
  const collector = collectRoundEvents(server);
  try {
    const attemptId = `att_${randomUUID()}`;
    const r = await chat(
      server.port,
      { model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hello' }] },
      { 'x-jupiter-correlation-id': 'req_ledger_case_a', 'x-jupiter-attempt-id': attemptId },
    );
    expect(r.status).toBe(200);
    await collector.wait((e) => e.correlationId === 'req_ledger_case_a', 5_000);

    const mine = sink.events.filter((e) => e.correlationId === 'req_ledger_case_a');
    expect(mine.map((e) => e.kind).sort()).toEqual(['end', 'start']);

    const start = mine.find((e) => e.kind === 'start')!;
    expect(start.correlationId).toBe('req_ledger_case_a');
    expect(start.attemptId).toBe(attemptId);
    expect(start.identityId).toBe('it-ledger');
    expect(start.model).toBe('gemini-4-carbon');
    expect(typeof start.sessionKey).toBe('string');
    expect(start.usageSource).toBe('final');

    const end = mine.find((e) => e.kind === 'end')!;
    expect(end.status).toBe('success');
    expect(end.errorClass).toBeNull();
    expect(end.usage?.status).toBe('ok');
    expect(end.usageSource).toBe('final');
    expect(end.totalMs).toBeGreaterThan(0);
    // 绑定口径 1：sink 事件不携带 raw（原始用量键不得出现在台账事件 JSON 里）。
    expect(JSON.stringify(end)).not.toContain('inputTokens');
  } finally {
    await server.close();
  }
});

test('b) toChannel2LedgerEvent：成功 end 事件经 contracts strict 校验，usage 恰为六字段', () => {
  const event = successEndEvent({ usage: { status: 'ok', normalized: {
    prompt_tokens: 120, candidates_tokens: 50, thoughts_tokens: 10, cached_tokens: 20, total_tokens: 180, quotatype: 'arjuna',
  }, raw: { inputTokens: 100, outputTokens: 50, thoughtTokens: 10, cachedReadTokens: 20, totalTokens: 180 } } });
  const ledgerEvent = toChannel2LedgerEvent(event, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null });
  // contracts 真校验：strict schema parse 必须通过。
  expect(channel2LedgerEventSchema.safeParse(ledgerEvent).success).toBe(true);
  expect(ledgerEvent.channel).toBe('channel2');
  expect(ledgerEvent.correlation.caller_id).toBe('seat-agent');
  expect(ledgerEvent.correlation.correlation_id).toBe('req_ledger_unit_01');
  expect(ledgerEvent.correlation.attempt_id).toBe(event.attemptId);
  expect(ledgerEvent.seat.identity_id).toBe('it-ledger');
  expect(ledgerEvent.seat.scope).toBe('local');
  expect(ledgerEvent.seat.pod).toBeNull();
  expect(ledgerEvent.seat.slot).toBeNull();
  expect(ledgerEvent.result.status).toBe('success');
  expect(ledgerEvent.result.error_class).toBeNull();
  // 绑定口径 1：映射只取 normalized 六字段，raw 不进入台账事件。
  expect(ledgerEvent.usage).toEqual({
    prompt_tokens: 120,
    candidates_tokens: 50,
    thoughts_tokens: 10,
    cached_tokens: 20,
    total_tokens: 180,
    quotatype: 'arjuna',
  });
  expect(JSON.stringify(ledgerEvent)).not.toContain('inputTokens');
});

test('c) usage missing：end 事件带 usageMissingReason，toChannel2LedgerEvent 抛 UsageMissingError', () => {
  const event = successEndEvent({
    usage: { status: 'missing', reason: '回合未返回用量（session/prompt 无 usage 字段）' },
    usageMissingReason: '回合未返回用量（session/prompt 无 usage 字段）',
  });
  expect(() => toChannel2LedgerEvent(event, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null }))
    .toThrow(UsageMissingError);
});

test('c2) intermediate 用量（tool_calls 收尾中间步估算）：toChannel2LedgerEvent 抛错防双计', () => {
  const event = successEndEvent({ usageSource: 'intermediate' });
  expect(() => toChannel2LedgerEvent(event, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null }))
    .toThrow(IntermediateUsageError);
});

test('d) 提示词正文不泄漏：sink 事件与 logSink 输出的 JSON 串均不含请求 prompt 正文', async () => {
  const { server } = await startServer();
  const sink = createInMemorySink();
  server.sinks.push(sink);
  const collector = collectRoundEvents(server);
  const { logger, lines } = captureLogger();
  const logSink = createLogSink(logger);
  try {
    const marker = 'SIMULATE_SECRET_MARKER';
    const r = await chat(server.port, {
      model: 'gemini-4-carbon',
      messages: [{ role: 'user', content: `${marker} secret-payload-42` }],
    });
    expect(r.status).toBe(200);
    await collector.wait((e) => e.reason === 'completed', 5_000);

    expect(JSON.stringify(sink.events)).not.toContain(marker);
    expect(JSON.stringify(sink.events)).not.toContain('secret-payload-42');
    // server 自带的 log sink 也走同一事件构造路径：把 end 事件喂给独立 logSink 复核日志输出。
    const end = collector.events.find((e) => e.reason === 'completed')!;
    logSink.write({
      kind: 'end',
      channel: 'channel2',
      correlationId: end.correlationId,
      attemptId: end.attemptId,
      identityId: 'it-ledger',
      model: 'gemini-4-carbon',
      sessionKey: 'sk-d',
      status: 'success',
      errorClass: null,
      totalMs: end.totalMs,
      receivedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      usageSource: 'final',
    });
    const logJson = lines().join('\n');
    expect(logJson).toContain('ledger_event_local');
    expect(logJson).not.toContain(marker);
    expect(logJson).not.toContain('secret-payload-42');
  } finally {
    await server.close();
  }
});

test('e) createLogSink：每条日志带 ledger_event_local 事件名与 persisted: false', () => {
  const { logger, lines } = captureLogger();
  const logSink = createLogSink(logger);
  logSink.write(successEndEvent());
  logSink.write(successEndEvent({ kind: 'start', status: undefined, errorClass: undefined, usage: undefined }));
  const all = lines();
  expect(all.length).toBe(2);
  for (const line of all) {
    const parsed = JSON.parse(line) as { event: string; persisted: boolean };
    expect(parsed.event).toBe('ledger_event_local');
    expect(parsed.persisted).toBe(false);
  }
});
