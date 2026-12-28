import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp, registerInferenceRoutes } from '../../src/app.js';
import {
  createChatCompletionsHandler,
  extractPromptFingerprint,
  type ChatDispatchPort,
} from '../../src/routes/chat-dispatch.js';
import { SchedulingUnavailableError } from '../../src/scheduling/scheduling-errors.js';
import type { DispatchOutcome, DispatchRoundRequest } from '../../src/scheduling/dispatch-service.js';
import type { RoundContentSink } from '../../src/scheduling/seat-agent.js';

/**
 * chat completions 真实分发处理器单测（add-seat-dispatch tasks.md 2.1）：
 * stub admission + stub 调度端口驱动全部终态映射，不依赖 PG/Redis。
 * sink 行为由 stub 按 HttpSeatAgent 契约驱动（onHeaders → write* → end）。
 */

const MESSAGES = [{ role: 'user', content: '你好' }];
const FINGERPRINT = ['你好'];

/** caller 上下文的最小注入面（准入链在生产装配，测试直接预置）。 */
function stubAdmission(app: FastifyInstance): void {
  app.addHook('preHandler', async (request) => {
    (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
  });
}

/** 构造注入了 stub 调度端口的测试应用，返回（app, 捕获的请求与 sink 记录）。 */
function buildTestApp(dispatch: ChatDispatchPort): {
  app: FastifyInstance;
  requests: DispatchRoundRequest[];
} {
  const app = buildApp();
  const requests: DispatchRoundRequest[] = [];
  registerInferenceRoutes(app, {
    admission: async (request) => {
      (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
    },
    dispatch: createChatCompletionsHandler({
      dispatch: {
        async dispatchRound(req) {
          requests.push(req);
          return dispatch.dispatchRound(req);
        },
      },
      roundTimeoutMs: 5_000,
    }),
  });
  stubAdmission(app);
  return { app, requests };
}

/** completed 结果的 sink 驱动器：模拟 HttpSeatAgent 的 2xx 直通。 */
function completeWithSink(sink: RoundContentSink | undefined, body: string, contentType: string): DispatchOutcome {
  sink?.onHeaders({ status: 200, contentType, upstreamSessionId: null });
  sink?.write(new TextEncoder().encode(body));
  sink?.end();
  return { status: 'completed', identityId: 'agy-aaa' };
}

async function injectChat(app: FastifyInstance, body: unknown = { model: 'agy-gemini-4-carbon', messages: MESSAGES }): Promise<{ statusCode: number; payload: string; headers: Record<string, string> }> {
  const response = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: body });
  return { statusCode: response.statusCode, payload: response.payload, headers: response.headers };
}

describe('POST /v1/chat/completions（真实分发）', () => {
  it('relays a completed non-stream round: 200, upstream bytes, content-type and correlation headers', async () => {
    const upstreamBody = '{"id":"chat-1"}';
    const { app, requests } = buildTestApp({
      async dispatchRound(req) {
        return completeWithSink(req.sink, upstreamBody, 'application/json');
      },
    });

    const result = await injectChat(app);
    expect(result.statusCode).toBe(200);
    expect(result.payload).toBe(upstreamBody);
    expect(result.headers['content-type']).toContain('application/json');
    expect(String(result.headers['x-request-id'])).toMatch(/^req_[0-9a-f-]{36}$/);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.attemptId).toMatch(/^att_[0-9a-f-]{36}$/);
    expect(requests[0]?.callerId).toBe('caller-1');
    expect(requests[0]?.model).toBe('agy-gemini-4-carbon');
    expect(requests[0]?.stream).toBe(false);
    expect(requests[0]?.session.sessionDigest).toHaveLength(32);
  });

  it('relays a completed stream round with SSE content type', async () => {
    const sse = 'data: {"delta":"he"}\n\ndata: {"delta":"llo"}\n\n';
    const { app } = buildTestApp({
      async dispatchRound(req) {
        return completeWithSink(req.sink, sse, 'text/event-stream');
      },
    });

    const result = await injectChat(app, { model: 'agy-gemini-4-carbon', messages: MESSAGES, stream: true });
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toContain('text/event-stream');
    expect(result.payload).toBe(sse);
  });

  it('maps SchedulingUnavailableError to 503 with Retry-After and registered code', async () => {
    const { app } = buildTestApp({
      async dispatchRound() {
        throw new SchedulingUnavailableError('no available identity', 42);
      },
    });

    const result = await injectChat(app);
    expect(result.statusCode).toBe(503);
    expect(result.headers['retry-after']).toBe('42');
    expect(JSON.parse(result.payload).error.code).toBe('model_dispatch_unavailable');
  });

  it('maps timeout outcome to 504 model_dispatch_timeout when sink never started', async () => {
    const { app } = buildTestApp({
      async dispatchRound() {
        return { status: 'timeout', identityId: 'agy-aaa' };
      },
    });

    const result = await injectChat(app);
    expect(result.statusCode).toBe(504);
    expect(JSON.parse(result.payload).error.code).toBe('model_dispatch_timeout');
  });

  it('maps upstream_error to 502 model_dispatch_upstream_error when sink never started', async () => {
    const { app } = buildTestApp({
      async dispatchRound() {
        return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 503, errorClass: 'x' };
      },
    });

    const result = await injectChat(app);
    expect(result.statusCode).toBe(502);
    expect(JSON.parse(result.payload).error.code).toBe('model_dispatch_upstream_error');
  });

  it('passes seat-agent 400 through as caller 400 invalid_request', async () => {
    const { app } = buildTestApp({
      async dispatchRound() {
        return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 400 };
      },
    });

    const result = await injectChat(app);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.payload).error.code).toBe('invalid_request');
  });

  it('rejects non-array or empty messages with 400 before dispatching', async () => {
    const { app, requests } = buildTestApp({
      async dispatchRound() {
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });

    const empty = await injectChat(app, { model: 'm', messages: [] });
    expect(empty.statusCode).toBe(400);
    const missing = await injectChat(app, { model: 'm' });
    expect(missing.statusCode).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it('rejects rounds without any session identity with 400 invalid_scheduling_input', async () => {
    const { app, requests } = buildTestApp({
      async dispatchRound() {
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });

    // 无 system/user 文本（仅 assistant）：两段指纹皆缺 → resolveSessionKey 抛 SchedulingInputError。
    const result = await injectChat(app, {
      model: 'agy-gemini-4-carbon',
      messages: [{ role: 'assistant', content: 'hi' }],
    });
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.payload).error.code).toBe('invalid_scheduling_input');
    expect(requests).toHaveLength(0);
  });

  it('keeps /v1/responses on the 501 placeholder and /v1/messages on the Anthropic-envelope placeholder (add-anthropic-messages-api)', async () => {
    const { app } = buildTestApp({
      async dispatchRound() {
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });

    // /v1/responses：OpenAI 信封 501 占位（add-openai-responses-api 接线）。
    const responses = await app.inject({ method: 'POST', url: '/v1/responses', payload: { model: 'm', messages: MESSAGES } });
    expect(responses.statusCode).toBe(501);
    expect(JSON.parse(responses.payload).error.code).toBe('model_dispatch_not_implemented');

    // /v1/messages：未注入 anthropicDispatch 时仍 501 占位，但错误体已是 Anthropic 信封
    // （封装作用域错误处理器，design D1）；messages 校验守卫在占位处理器之前，
    // 该 payload 的 messages 数组形态合法，直接到占位抛错。
    const messages = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: { model: 'm', messages: MESSAGES, max_tokens: 16 },
    });
    expect(messages.statusCode).toBe(501);
    expect(messages.json()).toEqual({
      type: 'error',
      error: { type: 'api_error', message: 'model dispatch is not implemented yet' },
    });
  });

  it('keeps /v1/chat/completions on the 501 placeholder when dispatch is not wired', async () => {
    const app = buildApp();
    registerInferenceRoutes(app, {
      admission: async (request) => {
        (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
      },
    });

    const result = await injectChat(app);
    expect(result.statusCode).toBe(501);
    expect(JSON.parse(result.payload).error.code).toBe('model_dispatch_not_implemented');
  });
});

describe('extractPromptFingerprint', () => {
  it('collects system prompt then first user text and stops', () => {
    const messages = [
      { role: 'system', content: '你是坐席助理' },
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: '答' },
      { role: 'user', content: '第二问' },
    ];
    expect(extractPromptFingerprint(messages)).toEqual(['你是坐席助理', '第一问']);
  });

  it('returns only the user part when no system message exists', () => {
    expect(extractPromptFingerprint([{ role: 'user', content: 'hi' }])).toEqual(['hi']);
  });

  it('returns empty for rounds without textual system/user content', () => {
    expect(extractPromptFingerprint([{ role: 'assistant', content: 'hi' }])).toEqual([]);
    expect(extractPromptFingerprint([{ role: 'user', content: [{ type: 'image_url', image_url: {} }] }])).toEqual([]);
  });
});
