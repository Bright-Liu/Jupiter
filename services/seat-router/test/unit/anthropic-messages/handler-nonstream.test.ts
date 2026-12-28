import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import pino from 'pino';
import { describe, expect, it } from 'vitest';

import {
  buildMessagesApp,
  completeWithJson,
  injectMessages,
  normalizeSnapshot,
} from './helpers.js';

/**
 * 非流式 `/v1/messages` inject（add-anthropic-messages-api tasks.md 3.1/3.3/3.5/5.2）：
 * 200 信封键集合、msg_ 前缀、stop_reason 三分支、usage 完整/缺字段/无 usage 三例、
 * 关联三头与黄金信封夹具。上游为 stub 驱动的 OpenAI completion JSON（虚构文本）。
 */

const GOLDEN_ENVELOPE = JSON.parse(
  readFileSync(fileURLToPath(new URL('./__fixtures__/message-envelope.golden.json', import.meta.url)), 'utf8'),
) as Record<string, unknown>;

const FULL_USAGE_UPSTREAM = {
  id: 'chatcmpl-1',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: '你好，这是上游真实内容的替身文本。' },
      finish_reason: 'stop',
    },
  ],
  usage: {
    prompt_tokens: 100,
    completion_tokens: 20,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 10 },
    completion_tokens_details: { reasoning_tokens: 5 },
  },
};

describe('POST /v1/messages 非流式信封（tasks 3.1）', () => {
  it('returns the full Anthropic Message envelope with correlation headers on a completed round', async () => {
    const { app, requests } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithJson(FULL_USAGE_UPSTREAM)(req);
      },
    });

    const result = await injectMessages(app);
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toContain('application/json');

    const body = result.json();
    // 键集合与顺序钉死（D6 示例顺序）。
    expect(Object.keys(body)).toEqual(['id', 'type', 'role', 'model', 'content', 'stop_reason', 'stop_sequence', 'usage']);
    expect(body.id).toMatch(/^msg_[0-9a-f-]{36}$/);
    expect(body.type).toBe('message');
    expect(body.role).toBe('assistant');
    expect(body.model).toBe('claude-sonnet-x'); // 回显请求 model，不被上游覆盖
    expect(body.content).toEqual([{ type: 'text', text: '你好，这是上游真实内容的替身文本。' }]);
    expect(body.stop_reason).toBe('end_turn');
    expect(body.stop_sequence).toBeNull();
    expect(body.usage).toEqual({
      input_tokens: 90,
      output_tokens: 20,
      cache_read_input_tokens: 10,
      thinking_tokens: 5,
      total_tokens: 120,
    });

    // 关联三头（tasks 3.5）：同值且符合 correlationId 形态。
    const correlationId = result.headers['x-request-id'];
    expect(result.headers['x-oneapi-request-id']).toBe(correlationId);
    expect(result.headers['request-id']).toBe(correlationId);
    expect(String(correlationId)).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);

    // 派发请求面：canonical messages + attemptId 前缀 + 非流式不注入 stream_options（tasks 3.4）。
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: '你好' }]);
    expect(requests[0]?.attemptId).toMatch(/^att_[0-9a-f-]{36}$/);
    expect(requests[0]?.streamOptions).toBeUndefined();
  });

  it('maps finish_reason length → max_tokens and tool_calls → end_turn (no tool_use blocks)', async () => {
    const makeUpstream = (finishReason: string): object => ({
      id: 'chatcmpl-2',
      choices: [{ index: 0, message: { role: 'assistant', content: '结构化字段不透传' }, finish_reason: finishReason }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    });

    const { app: appLength } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithJson(makeUpstream('length'))(req);
      },
    });
    const lengthResult = await injectMessages(appLength);
    expect(lengthResult.json().stop_reason).toBe('max_tokens');

    const { app: appTool } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithJson(makeUpstream('tool_calls'))(req);
      },
    });
    const toolResult = await injectMessages(appTool);
    expect(toolResult.json().stop_reason).toBe('end_turn');
    expect(JSON.stringify(toolResult.json())).not.toContain('tool_use');
  });

  it('maps unknown finish_reason defensively to end_turn', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithJson({
          id: 'chatcmpl-3',
          choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'function_call' }],
        })(req);
      },
    });
    const result = await injectMessages(app);
    expect(result.json().stop_reason).toBe('end_turn');
  });

  it('parses upstream content parts arrays by joining text parts', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithJson({
          id: 'chatcmpl-4',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: [
                  { type: 'text', text: '第一段' },
                  { type: 'text', text: '第二段' },
                ],
              },
              finish_reason: 'stop',
            },
          ],
        })(req);
      },
    });
    const result = await injectMessages(app);
    expect(result.json().content).toEqual([{ type: 'text', text: '第一段\n第二段' }]);
  });
});

describe('POST /v1/messages usage 诚实映射（tasks 3.3，D6）', () => {
  it('omits cache/thinking/total keys when upstream reports them as zero or missing', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithJson({
          id: 'chatcmpl-5',
          choices: [{ index: 0, message: { role: 'assistant', content: '部分字段' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 50,
            completion_tokens: 7,
            prompt_tokens_details: { cached_tokens: 0 },
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        })(req);
      },
    });
    const result = await injectMessages(app);
    expect(result.json().usage).toEqual({ input_tokens: 50, output_tokens: 7 });
  });

  it('reports honest zeros and logs a warn with correlation id when upstream has no usage', async () => {
    const lines: string[] = [];
    const logger = pino(
      { level: 'warn' },
      {
        write(chunk: string) {
          lines.push(chunk);
        },
      } as NodeJS.WritableStream,
    );
    const { app } = buildMessagesApp(
      {
        async dispatchRound(req) {
          return completeWithJson({
            id: 'chatcmpl-6',
            choices: [{ index: 0, message: { role: 'assistant', content: '无用量回合' }, finish_reason: 'stop' }],
          })(req);
        },
      },
      { logger },
    );
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(200);
    // 无 usage：信封恰为诚实零值（0 的语义=上游未提供，不伪造）。
    expect(result.json().usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    // 用量缺失排障日志带 correlationId（D6）。
    const correlationId = result.headers['x-request-id'];
    expect(lines.some((line) => line.includes(String(correlationId)))).toBe(true);
  });
});

describe('黄金夹具（tasks 5.2）', () => {
  it('non-stream envelope matches the pinned golden fixture (id normalized, key order pinned)', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        return completeWithJson(FULL_USAGE_UPSTREAM)(req);
      },
    });
    const result = await injectMessages(app);
    const actual = JSON.parse(normalizeSnapshot(result.payload)) as Record<string, unknown>;
    expect(actual).toEqual(GOLDEN_ENVELOPE);
    expect(Object.keys(actual)).toEqual(Object.keys(GOLDEN_ENVELOPE));
    expect(Object.keys(actual.usage as object)).toEqual(Object.keys(GOLDEN_ENVELOPE.usage as Record<string, unknown>));
  });
});
