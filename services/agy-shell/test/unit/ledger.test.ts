// Task 6（tasks.md 2.3）+ complete-ledger-pipeline 2.5：LedgerSink、D7 五类映射与 HTTP 上报测试。
//
// 绑定口径（审查裁决三条的测试落点）：
// 1. raw 不入台账事件或日志：sink.events 与 logSink 输出的 JSON 串不含 usage.raw 的
//    inputTokens 等原始键；toChannel2FinishItem 映射只取 NormalizedUsage.normalized。
// 2. usageSource：tool_calls 收尾（ACP 挂起）的中间步估算标 'intermediate'，按 D7 推荐
//    形态发缺失标记（reason=intermediate_suppressed）防双计入账，终态可追溯；
//    正常 stop/length 终局标 'final'。
//    fake-agy 无法注入 tool_calls 收尾场景，该口径以 ledger-sink 单测直接构造事件覆盖。
// 3. errorClass：成功为 null；失败按 server 侧映射（超时 round_timeout 直取本地码），
//    finish 条目原样透传（自由字符串，分类归桶在服务端聚合）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { expect, test } from 'vitest';
import { attemptStartItemSchema, channel2FinishItemSchema } from '@jupiter/contracts';
import { LedgerEventWriter } from '@jupiter/ledger-client';
import {
  createHttpSink,
  createInMemorySink,
  createLogSink,
  toChannel2FinishItem,
  toChannel2StartItem,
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

test('b) toChannel2FinishItem：成功 end 事件 → attempt_finish 条目（strict 校验，usage 恰为六字段）', () => {
  const event = successEndEvent({ usage: { status: 'ok', normalized: {
    prompt_tokens: 120, candidates_tokens: 50, thoughts_tokens: 10, cached_tokens: 20, total_tokens: 180, quotatype: 'arjuna',
  }, raw: { inputTokens: 100, outputTokens: 50, thoughtTokens: 10, cachedReadTokens: 20, totalTokens: 180 } } });
  const item = toChannel2FinishItem(event, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null });
  // contracts 真校验：strict schema parse 必须通过。
  expect(channel2FinishItemSchema.safeParse(item).success).toBe(true);
  expect(item.event_kind).toBe('attempt_finish');
  expect(item.channel).toBe('channel2');
  expect(item.correlation.caller_id).toBe('seat-agent');
  expect(item.correlation.correlation_id).toBe('req_ledger_unit_01');
  expect(item.correlation.attempt_id).toBe(event.attemptId);
  expect(item.seat.identity_id).toBe('it-ledger');
  expect(item.seat.scope).toBe('local');
  expect(item.seat.pod).toBeNull();
  expect(item.seat.slot).toBeNull();
  expect(item.result.status).toBe('success');
  expect(item.result.error_class).toBeNull();
  // 绑定口径 1：映射只取 normalized 六字段，raw 不进入台账条目。
  expect(item.usage).toEqual({
    prompt_tokens: 120,
    candidates_tokens: 50,
    thoughts_tokens: 10,
    cached_tokens: 20,
    total_tokens: 180,
    quotatype: 'arjuna',
  });
  expect(JSON.stringify(item)).not.toContain('inputTokens');
});

test('b2) toChannel2StartItem：start 事件 → attempt_start 条目，attempt_id 复用 roundId', () => {
  const startEvent: AgyRuntimeEvent = {
    kind: 'start',
    channel: 'channel2',
    correlationId: 'req_ledger_unit_02',
    attemptId: 'att_0b9e1c5a-2c7d-4e3f-8a1b-9c2d3e4f5a6b',
    identityId: 'it-ledger',
    model: 'gemini-4-carbon',
    sessionKey: 'sk-unit',
    receivedAt: '2026-12-22T00:00:00.000Z',
    startedAt: '2026-12-22T00:00:00.005Z',
    finishedAt: '2026-12-22T00:00:00.005Z',
    usageSource: 'final',
  };
  const item = toChannel2StartItem(startEvent, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null });
  expect(attemptStartItemSchema.safeParse(item).success).toBe(true);
  expect(item.event_kind).toBe('attempt_start');
  expect(item.channel).toBe('channel2');
  expect(item.attempt_id).toBe('att_0b9e1c5a-2c7d-4e3f-8a1b-9c2d3e4f5a6b');
  expect(item.correlation_id).toBe('req_ledger_unit_02');
  expect(item.caller_id).toBe('seat-agent');
  expect(item.identity_id).toBe('it-ledger');
  expect(item.scope).toBe('local');
  expect(item.internal_session_id).toBe('sk-unit');
  expect(item.switched_identity).toBe(false);
  expect(item.attempt_no).toBe(1);
  // kind 错传：start 映射不接受 end 事件（end 事件无 started 语义）。
  expect(() =>
    toChannel2StartItem(successEndEvent(), { callerId: 'x', scope: 's', pod: null, slot: null }),
  ).toThrow();
});

test('c) D7 五类 usage 决策：完整只在成功可解析时出现，其余如实记缺失原因', () => {
  const ctx = { callerId: 'seat-agent', scope: 'local', pod: null, slot: null };
  const usageOf = (event: AgyRuntimeEvent) => toChannel2FinishItem(event, ctx).usage;

  // 1) 成功且可解析 → 完整六字段（见 b 用例）
  expect(usageOf(successEndEvent())).toMatchObject({ total_tokens: 180 });

  // 2) 成功但用量缺失 → usage_unavailable（不伪造零值）
  expect(usageOf(successEndEvent({ usage: { status: 'missing', reason: 'no usage in vendor payload' } })))
    .toEqual({ status: 'missing', reason: 'usage_unavailable' });

  // 3) 中间步估算（tool_calls 收尾，防双计）→ intermediate_suppressed，状态仍如实为 success
  const intermediate = usageOf(successEndEvent({ usageSource: 'intermediate' }));
  expect(intermediate).toEqual({ status: 'missing', reason: 'intermediate_suppressed' });
  expect(toChannel2FinishItem(successEndEvent({ usageSource: 'intermediate' }), ctx).result.status).toBe('success');

  // 4) 超时失败 → timeout
  expect(usageOf(successEndEvent({ status: 'failed', errorClass: 'round_timeout', usage: undefined })))
    .toEqual({ status: 'missing', reason: 'timeout' });

  // 5) 本地终止（取消/客户端断开）→ cancelled；上游失败 → upstream_error
  expect(usageOf(successEndEvent({ status: 'failed', errorClass: 'cancelled', usage: undefined })))
    .toEqual({ status: 'missing', reason: 'cancelled' });
  expect(usageOf(successEndEvent({ status: 'failed', errorClass: 'client_disconnected', usage: undefined })))
    .toEqual({ status: 'missing', reason: 'cancelled' });
  expect(usageOf(successEndEvent({ status: 'failed', errorClass: 'rate_limit', usage: undefined })))
    .toEqual({ status: 'missing', reason: 'upstream_error' });
  // 失败终态条目的 error_class 原样透传（自由字符串，分类归桶在服务端聚合）。
  expect(toChannel2FinishItem(successEndEvent({ status: 'failed', errorClass: 'rate_limit', usage: undefined }), ctx).result.error_class).toBe('rate_limit');
});

test('f) createHttpSink + LedgerEventWriter：start/finish 入队并按批 POST（start 先于 finish、同 attempt_id）', async () => {
  const posts: Array<{ url: string; token: string | undefined; body: unknown }> = [];
  const writer = new LedgerEventWriter({
    endpoint: 'http://seat-ledger.example:3100',
    token: 'ledger-writer-token',
    enabled: true,
    flushIntervalMs: 0, // 关闭定时 flush，手动驱动
    fetchImpl: (async (url, init) => {
      posts.push({
        url: String(url),
        token: (init?.headers as Record<string, string> | undefined)?.authorization?.slice('Bearer '.length),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify({ accepted: 2, rejected: [] }), { status: 200 });
    }) as typeof fetch,
  });
  const sink = createHttpSink(writer, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null });
  const attemptId = `att_${randomUUID()}`;
  sink.write({
    kind: 'start',
    channel: 'channel2',
    correlationId: 'req_ledger_http_01',
    attemptId,
    identityId: 'it-ledger',
    model: 'gemini-4-carbon',
    sessionKey: 'sk-http',
    receivedAt: '2026-12-22T00:00:00.000Z',
    startedAt: '2026-12-22T00:00:00.005Z',
    finishedAt: '2026-12-22T00:00:00.005Z',
    usageSource: 'final',
  });
  sink.write(successEndEvent({
    correlationId: 'req_ledger_http_01',
    attemptId,
  }));

  await writer.flush();
  expect(posts).toHaveLength(1);
  expect(posts[0]!.url).toBe('http://seat-ledger.example:3100/ledger/v1/attempts/events');
  expect(posts[0]!.token).toBe('ledger-writer-token');
  const events = (posts[0]!.body as { events: Array<Record<string, unknown>> }).events;
  expect(events.map((e) => e.event_kind)).toEqual(['attempt_start', 'attempt_finish']);
  // start/finish 同 attempt_id（roundId 复用裁决）
  expect(events[0]!.attempt_id).toBe(attemptId);
  expect((events[1]!.correlation as Record<string, unknown>).attempt_id).toBe(attemptId);
  await writer.close();
  expect(writer.pending).toBe(0);
});

test('g) sink 装配：无 LEDGER_URL 时只有日志 sink（writer null）；配置后追加 HTTP sink', async () => {
  // 缺省路径：现有 startServer 的 env 无 LEDGER_*。
  const { server } = await startServer();
  try {
    expect(server.ledgerWriter).toBeNull();
    expect(server.sinks).toHaveLength(1);
  } finally {
    await server.close();
  }

  // HTTP 装配路径：enabled + URL（端点不可达也不影响启动——writer 是惰性队列）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-ledger-http-'));
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(CATALOG));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_BIN = FIXTURE;
  process.env.AGY_STATE_DIR = stateDir;
  process.env.AGY_SHELL_IDENTITY_ID = 'it-ledger';
  process.env.AGY_SHELL_IDENTITY_ROOT = dir;
  process.env.AGY_SHELL_PORT = '0';
  process.env.LEDGER_URL = 'http://127.0.0.1:1';
  process.env.LEDGER_WRITER_TOKEN = 'ledger-writer-token';
  delete process.env.LEDGER_ENABLED;
  let httpServer: ShellServer | undefined;
  try {
    const started = await startServer();
    httpServer = started.server;
    expect(httpServer.ledgerWriter).not.toBeNull();
    expect(httpServer.sinks).toHaveLength(2);
  } finally {
    delete process.env.LEDGER_URL;
    delete process.env.LEDGER_WRITER_TOKEN;
    if (httpServer !== undefined) await httpServer.close();
  }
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

// add-multimodal-image-input tasks 2.6：modality_counts 进 end 事件映射（strict 校验）。
test('b2) toChannel2FinishItem：modality_counts 携带进 result 且过 strict 校验', () => {
  const event = successEndEvent({
    usage: { status: 'ok', normalized: {
      prompt_tokens: 120, candidates_tokens: 50, thoughts_tokens: 10, cached_tokens: 20, total_tokens: 180, quotatype: 'arjuna',
    }, raw: { inputTokens: 100, outputTokens: 50, thoughtTokens: 10, cachedReadTokens: 20, totalTokens: 180 } },
    modalityCounts: { images: 2, image_format_buckets: { png: 2 }, image_size_buckets: { lt_100k: 2 } },
  });
  const item = toChannel2FinishItem(event, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null });
  expect(channel2FinishItemSchema.safeParse(item).success).toBe(true);
  expect(item.result.modality_counts).toEqual({
    images: 2,
    image_format_buckets: { png: 2 },
    image_size_buckets: { lt_100k: 2 },
  });
  // 隐私红线：条目不含 base64/URL。
  expect(JSON.stringify(item)).not.toContain('base64');
  expect(JSON.stringify(item)).not.toContain('http');
});

test('b3) toChannel2FinishItem：无 modalityCounts 时字段缺席（旧事件兼容）', () => {
  const event = successEndEvent({ usage: { status: 'ok' } });
  const item = toChannel2FinishItem(event, { callerId: 'seat-agent', scope: 'local', pod: null, slot: null });
  expect(item.result.modality_counts).toBeUndefined();
});
