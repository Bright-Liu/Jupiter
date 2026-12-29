import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  SSE_DONE,
  buildMessagesApp,
  completeWithSseBytes,
  injectMessages,
  normalizeSnapshot,
  parseSse,
  sseFinishFrame,
  sseFrame,
  sseRoleFrame,
  sseTextFrame,
  sseUsageFrame,
  standardSseBytes,
} from './helpers.js';

/**
 * 流式 `/v1/messages` inject（add-anthropic-messages-api tasks.md 3.2/4.4/5.2，design D7）：
 * 事件名序列严格等于规范序列、每帧 data.type 与事件名一致、跨字节分包不粘帧、
 * usage 帧进 message_delta、[DONE] 重复幂等、零文本终态补最小合法序列、
 * 流中 error 帧两条路径、黄金字节序列夹具。上游字节全部虚构。
 */

const SSE_GOLDEN = readFileSync(
  fileURLToPath(new URL('./__fixtures__/sse-golden.txt', import.meta.url)),
  'utf8',
);

const GOLDEN_USAGE = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  prompt_tokens_details: { cached_tokens: 10 },
  completion_tokens_details: { reasoning_tokens: 5 },
};

const STREAM_BODY = {
  model: 'claude-sonnet-x',
  messages: [{ role: 'user', content: '你好' }],
  max_tokens: 128,
  stream: true,
};

const EXPECTED_SEQUENCE = [
  'message_start',
  'ping',
  'content_block_start',
  'content_block_delta',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
];

describe('POST /v1/messages 流式 SSE（tasks 3.2，D7 状态机）', () => {
  it('emits the canonical event sequence with matching data types and stream_options injected', async () => {
    const { app, requests } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(standardSseBytes(['你好', '，今天天气不错'], GOLDEN_USAGE))(req);
      },
    });

    const result = await injectMessages(app, STREAM_BODY);
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toContain('text/event-stream');
    expect(result.headers['cache-control']).toContain('no-cache');

    const events = parseSse(result.payload);
    expect(events.map((e) => e.event)).toEqual(EXPECTED_SEQUENCE);
    // 每帧 data.type 与事件名一致（spec 要求）。
    for (const frame of events) {
      expect(frame.data['type']).toBe(frame.event);
    }

    // 文本增量逐字拼接。
    const deltas = events.filter((e) => e.event === 'content_block_delta');
    expect(deltas.map((e) => (e.data.delta as { text: string }).text)).toEqual(['你好', '，今天天气不错']);

    // message_start 初始 usage 零值占位；message_delta 累计口径（D6）。
    const start = events.find((e) => e.event === 'message_start');
    expect((start?.data.message as { usage: unknown }).usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    const delta = events.find((e) => e.event === 'message_delta');
    expect(delta?.data.usage).toEqual({
      input_tokens: 90,
      output_tokens: 20,
      cache_read_input_tokens: 10,
      thinking_tokens: 5,
      total_tokens: 120,
    });
    expect((delta?.data.delta as { stop_reason: string }).stop_reason).toBe('end_turn');
    expect((delta?.data.delta as { stop_sequence: unknown }).stop_sequence).toBeNull();

    // 帧线格式（D7）：每帧以 \n\n 结束、data 单行 JSON。
    expect(result.payload.endsWith('\n\n')).toBe(true);

    // tasks 3.4：流式固定注入 streamOptions。
    expect(requests[0]?.streamOptions).toEqual({ includeUsage: true });
    expect(requests[0]?.stream).toBe(true);

    // SSE 关联头（tasks 3.5）：写头含三头同值。
    const correlationId = result.headers['x-request-id'];
    expect(result.headers['request-id']).toBe(correlationId);
    expect(result.headers['x-oneapi-request-id']).toBe(correlationId);
  });

  it('survives byte-by-byte chunking without frame tearing, duplication or loss', async () => {
    const bytes = standardSseBytes(['分包压力测试', '文本'], GOLDEN_USAGE);
    const runWithSplits = async (splits: readonly number[]): Promise<string> => {
      const { app } = buildMessagesApp({
        async dispatchRound(req) {
          return completeWithSseBytes(bytes, splits)(req);
        },
      });
      const result = await injectMessages(app, STREAM_BODY);
      expect(result.statusCode).toBe(200);
      return result.payload;
    };

    const whole = normalizeSnapshot(await runWithSplits(undefined));
    const oneByte = normalizeSnapshot(await runWithSplits(Array.from({ length: bytes.length }, () => 1)));
    const ragged = normalizeSnapshot(await runWithSplits([1, 7, 0, 3, 100, 5, 2, 999]));
    expect(oneByte).toBe(whole);
    expect(ragged).toBe(whole);

    const events = parseSse(whole);
    expect(events.map((e) => e.event)).toEqual(EXPECTED_SEQUENCE);
    const text = events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => (e.data.delta as { text: string }).text)
      .join('');
    expect(text).toBe('分包压力测试文本');
  });

  it('treats a duplicated [DONE] sentinel idempotently (single termination)', async () => {
    const bytes = [sseRoleFrame(), sseTextFrame('一次'), sseFinishFrame('stop'), SSE_DONE, SSE_DONE, SSE_DONE].join('');
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(bytes)(req);
      },
    });
    const result = await injectMessages(app, STREAM_BODY);
    const events = parseSse(result.payload);
    expect(events.filter((e) => e.event === 'message_stop')).toHaveLength(1);
    expect(events.filter((e) => e.event === 'message_delta')).toHaveLength(1);
    expect(events.at(-1)?.event).toBe('message_stop');
  });

  it('emits the minimal legal sequence for a zero-text round (D7 INIT terminal, no hang)', async () => {
    const bytes = [sseRoleFrame(), sseFinishFrame('stop'), SSE_DONE].join('');
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(bytes)(req);
      },
    });
    const result = await injectMessages(app, STREAM_BODY);
    expect(result.statusCode).toBe(200);
    const events = parseSse(result.payload);
    expect(events.map((e) => e.event)).toEqual([
      'message_start',
      'ping',
      'content_block_start',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    // 空文本回合：content_block_delta 零个；stop_reason 仍按 finish 帧映射。
    expect(events.filter((e) => e.event === 'content_block_delta')).toHaveLength(0);
    const delta = events.find((e) => e.event === 'message_delta');
    expect((delta?.data.delta as { stop_reason: string }).stop_reason).toBe('end_turn');
    // 上游无 usage 帧：终帧 usage 为诚实零值，不伪造非零计数。
    expect(delta?.data.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
  });

  it('maps a zero-text length-finish round to max_tokens stop_reason', async () => {
    const bytes = [sseFinishFrame('length'), SSE_DONE].join('');
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(bytes)(req);
      },
    });
    const result = await injectMessages(app, STREAM_BODY);
    const delta = parseSse(result.payload).find((e) => e.event === 'message_delta');
    expect((delta?.data.delta as { stop_reason: string }).stop_reason).toBe('max_tokens');
  });
});

describe('流中错误路径（tasks 4.4）', () => {
  it('after headers are sent, an upstream error frame yields event:error and no message_stop', async () => {
    const errorFrame = sseFrame({ error: { type: 'api_error', message: '上游流中错误演示' } });
    const bytes = [sseRoleFrame(), sseTextFrame('已发出的前半段'), errorFrame, SSE_DONE].join('');
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(bytes)(req);
      },
    });
    const result = await injectMessages(app, STREAM_BODY);
    expect(result.statusCode).toBe(200); // 头已发出，状态码不可改
    const events = parseSse(result.payload);
    expect(events.map((e) => e.event)).toEqual([
      'message_start',
      'ping',
      'content_block_start',
      'content_block_delta',
      'error',
    ]);
    expect(events.find((e) => e.event === 'error')?.data).toEqual({
      type: 'error',
      // 评审修复：上游原文（上游流中错误演示）只进服务端日志，事件帧出固定文案。
      error: { type: 'api_error', message: 'upstream stream error' },
    });
    expect(result.payload).not.toContain('message_stop');
    expect(result.payload).not.toContain('message_delta');
  });

  it('before headers are sent, an upstream error frame yields a structured JSON error envelope', async () => {
    const errorFrame = sseFrame({ error: { type: 'overloaded_error', message: '上游过载演示' } });
    const bytes = [sseRoleFrame(), errorFrame, SSE_DONE].join('');
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(bytes)(req);
      },
    });
    const result = await injectMessages(app, STREAM_BODY);
    expect(result.statusCode).toBe(503);
    expect(result.headers['content-type']).toContain('application/json');
    expect(result.json()).toEqual({
      type: 'error',
      // 评审修复：上游原文（上游过载演示）只进服务端日志，信封出固定文案。
      error: { type: 'overloaded_error', message: 'upstream service overloaded' },
    });
    // 结构化错误路径也带三关联头。
    const correlationId = result.headers['x-request-id'];
    expect(result.headers['request-id']).toBe(correlationId);
    expect(result.headers['x-oneapi-request-id']).toBe(correlationId);
    // 不出现成功信封与错误信封混发。
    expect(result.payload).not.toContain('message_start');
  });

  it('classifies overload-flavored error frames to overloaded_error after headers', async () => {
    const errorFrame = sseFrame({ error: { code: 'rate_limit', message: 'upstream rate limit hit (演示)' } });
    const bytes = [sseTextFrame('x'), errorFrame].join('');
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(bytes)(req);
      },
    });
    const result = await injectMessages(app, STREAM_BODY);
    const events = parseSse(result.payload);
    expect(events.find((e) => e.event === 'error')?.data).toEqual({
      type: 'error',
      // 评审修复：分类仍按上游原文判定（rate limit → overloaded），文案固定。
      error: { type: 'overloaded_error', message: 'upstream service overloaded' },
    });
  });
});

describe('黄金字节序列夹具（tasks 5.2）', () => {
  it('full SSE byte stream matches the pinned golden fixture (uuid normalized, whitespace-sensitive)', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithSseBytes(standardSseBytes(['你好', '，今天天气不错'], GOLDEN_USAGE))(req);
      },
    });
    const result = await injectMessages(app, STREAM_BODY);
    // 逐字节比较（空白差异也会被捕获，D7）；随机 msg uuid 归一；载荷恰以一个空行结束。
    expect(normalizeSnapshot(result.payload)).toBe(SSE_GOLDEN.replace(/\n+$/, '') + '\n\n');
  });
});
