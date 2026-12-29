import { describe, expect, it } from 'vitest';

import { AppError } from '../../../src/errors.js';
import { SchedulingUnavailableError } from '../../../src/scheduling/scheduling-errors.js';
import {
  buildMessagesApp,
  injectMessages,
} from './helpers.js';

/**
 * 终态错误映射矩阵（add-anthropic-messages-api tasks.md 4.1/2.4，design D8）：
 * stub dispatch 逐个驱动终态（unavailable/timeout/upstream_error/400 透传），
 * 守卫拒绝（缺 max_tokens、空 messages、坏版本、不可降级块）全部经 Anthropic 信封
 * 渲染；每例断言状态码、error.type、Retry-After 与三关联头，且信封无平台 code。
 */

function expectAnthropicEnvelope(payload: string, type: string, messageIncludes?: string): Record<string, unknown> {
  const body = JSON.parse(payload) as Record<string, unknown>;
  expect(body.type).toBe('error');
  const error = body.error as { type: string; message: string };
  expect(error.type).toBe(type);
  expect(Object.keys(body)).toEqual(['type', 'error']);
  expect(Object.keys(error)).toEqual(['type', 'message']);
  if (messageIncludes !== undefined) {
    expect(error.message).toContain(messageIncludes);
  }
  return body;
}

describe('终态映射矩阵（tasks 4.1）', () => {
  it('maps SchedulingUnavailableError to 503 overloaded_error with Retry-After', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound() {
        throw new SchedulingUnavailableError('no available identity (演示)', 42);
      },
    });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(503);
    expectAnthropicEnvelope(result.payload, 'overloaded_error');
    expect(result.headers['retry-after']).toBe('42');
    const correlationId = result.headers['x-request-id'];
    expect(result.headers['request-id']).toBe(correlationId);
    expect(result.headers['x-oneapi-request-id']).toBe(correlationId);
  });

  it('maps timeout outcome to 504 api_error before headers are sent', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound() {
        return { status: 'timeout' };
      },
    });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(504);
    expectAnthropicEnvelope(result.payload, 'api_error', 'timed out');
    expect(result.headers['retry-after']).toBeUndefined();
  });

  it('maps upstream_error outcome to 502 api_error and keeps the caller-facing message generic', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound() {
        return {
          status: 'upstream_error',
          errorClass: 'seat_agent_unreachable',
          httpStatus: 502,
          message: 'internal upstream detail 演示',
          retryable: true,
        };
      },
    });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(502);
    expectAnthropicEnvelope(result.payload, 'api_error');
    // 上游错误文本不进调用方响应体（D8：错误文本只供分类器与日志）。
    expect(result.payload).not.toContain('internal upstream detail 演示');
  });

  it('passes a seat-agent 400 upstream_error through as 400 invalid_request_error', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound() {
        return { status: 'upstream_error', httpStatus: 400, retryable: false };
      },
    });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(400);
    expectAnthropicEnvelope(result.payload, 'invalid_request_error');
  });

  it('maps upstream_error after stream headers are sent to an event:error truncation (4.4)', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        // 先写文本（头已发）再以 upstream_error 终态收敛（上游断流）。
        req.sink?.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
        req.sink?.write(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '截断前' } }] })}\n\n`));
        return { status: 'upstream_error', httpStatus: 502, retryable: true };
      },
    });
    const result = await injectMessages(app, {
      model: 'claude-sonnet-x',
      messages: [{ role: 'user', content: '你好' }],
      max_tokens: 16,
      stream: true,
    });
    expect(result.statusCode).toBe(200);
    const events = result.payload
      .split('\n\n')
      .filter((block) => block.trim() !== '')
      .map((block) => block.split('\n').find((line) => line.startsWith('event: '))?.slice('event: '.length));
    expect(events.at(-1)).toBe('error');
    expect(result.payload).not.toContain('message_stop');
    // 上游 502 断流按 api_error 分类（429/过载才归 overloaded_error）。
    // 评审修复：对外只出固定文案，上游原文不透传（脱敏纪律与 chat/responses 面对齐）。
    expect(result.payload).toContain('api_error');
    expect(result.payload).toContain('upstream stream error');
  });
});

describe('处理器守卫（tasks 2.4，400 带外码 → invalid_request_error）', () => {
  it('rejects missing or non-positive max_tokens with 400 and zero dispatch calls', async () => {
    for (const body of [
      { model: 'm', messages: [{ role: 'user', content: 'x' }] },
      { model: 'm', messages: [{ role: 'user', content: 'x' }], max_tokens: 0 },
      { model: 'm', messages: [{ role: 'user', content: 'x' }], max_tokens: '64' },
    ]) {
      const { app, requests } = buildMessagesApp({
        async dispatchRound() {
          throw new Error('must not be called');
        },
      });
      const result = await injectMessages(app, body);
      expect(result.statusCode, JSON.stringify(body)).toBe(400);
      expectAnthropicEnvelope(result.payload, 'invalid_request_error', 'max_tokens');
      expect(requests).toHaveLength(0);
    }
  });

  it('rejects empty or non-array messages with 400 before dispatch', async () => {
    const { app, requests } = buildMessagesApp({
      async dispatchRound() {
        throw new Error('must not be called');
      },
    });
    const result = await injectMessages(app, { model: 'm', messages: [], max_tokens: 8 });
    expect(result.statusCode).toBe(400);
    expectAnthropicEnvelope(result.payload, 'invalid_request_error', 'messages');
    expect(requests).toHaveLength(0);
  });

  it('rejects unsupported anthropic-version with 400 listing supported versions and zero dispatch calls', async () => {
    const { app, requests } = buildMessagesApp({
      async dispatchRound() {
        throw new Error('must not be called');
      },
    });
    const result = await injectMessages(app, undefined, { 'anthropic-version': '2099-01-01' });
    expect(result.statusCode).toBe(400);
    expectAnthropicEnvelope(result.payload, 'invalid_request_error', '2023-06-01');
    expect(requests).toHaveLength(0);
  });

  it('accepts a missing anthropic-version and any anthropic-beta tokens', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound(req) {
        req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
        req.sink?.write(
          new TextEncoder().encode(
            JSON.stringify({
              id: 'c',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            }),
          ),
        );
        req.sink?.end();
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });
    const result = await injectMessages(app, undefined, {
      'anthropic-beta': 'prompt-caching-2024-07-31,unknown-beta',
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().content[0].text).toBe('ok');
  });

  it('rejects image blocks with 400 unsupported_content rendered as invalid_request_error (D8)', async () => {
    const { app, requests } = buildMessagesApp({
      async dispatchRound() {
        throw new Error('must not be called');
      },
    });
    const result = await injectMessages(app, {
      model: 'm',
      max_tokens: 16,
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'QUJD' } }] }],
    });
    expect(result.statusCode).toBe(400);
    const body = expectAnthropicEnvelope(result.payload, 'invalid_request_error');
    expect(JSON.stringify(body)).not.toContain('QUJD'); // 块内容不进响应体
    expect(requests).toHaveLength(0);
  });

  it('renders a bare internal_error as 500 api_error with the generic message', async () => {
    const { app } = buildMessagesApp({
      async dispatchRound() {
        throw new AppError('sensitive internal 演示', { code: 'internal_error' });
      },
    });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(500);
    expectAnthropicEnvelope(result.payload, 'api_error', 'internal server error');
    expect(result.payload).not.toContain('sensitive internal 演示');
  });
});

describe('占位语义（派发栈未装配，design D1）', () => {
  it('keeps the 501 placeholder semantics rendered in the Anthropic envelope without anthropicDispatch', async () => {
    // buildMessagesApp 恒注入 anthropicDispatch；此处直接组装一个不含它的应用。
    const { buildApp, registerInferenceRoutes } = await import('../../../src/app.js');
    const app = buildApp();
    registerInferenceRoutes(app, {
      admission: async (request) => {
        (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
      },
    });
    const result = await injectMessages(app);
    expect(result.statusCode).toBe(501);
    expectAnthropicEnvelope(result.payload, 'api_error', 'model dispatch is not implemented yet');
  });
});
