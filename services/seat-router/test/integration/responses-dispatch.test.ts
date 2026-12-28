import { describe, expect, it } from 'vitest';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import {
  AppError,
  attachLeaseReleaseHooks,
  createAdmissionHook,
  type CallerAuthHook,
  type CallerRecord,
  type ConcurrencyLimiterLike,
  type RpmConsumer,
} from '@jupiter/admission';

import { buildApp, registerInferenceRoutes } from '../../src/app.js';
import { createChatCompletionsHandler, type ChatDispatchPort } from '../../src/routes/chat-dispatch.js';
import { createResponsesDispatchHandler } from '../../src/routes/responses-dispatch.js';
import { SchedulingUnavailableError } from '../../src/scheduling/scheduling-errors.js';
import type { DispatchOutcome, DispatchRoundRequest } from '../../src/scheduling/dispatch-service.js';
import { chatFrame, finishFrame, SSE_DONE, USAGE_FRAME } from '../unit/responses-helpers.js';

/**
 * `/v1/responses` fastify inject 集成（add-openai-responses-api tasks.md 2.3/2.4/3.5/4.1-4.6，
 * design D10）：stub admission + stub 调度端口驱动全部终态映射与 400 矩阵，另以真实
 * createAdmissionHook + attachLeaseReleaseHooks 钉准入复用与租约释放（不依赖 PG/Redis）。
 * 上游行为由 stub 按 HttpSeatAgent 契约驱动 sink（onHeaders → write* → end）。
 * 注：本文件在 vitest include 中显式登记（include 仅含 test/unit，见 vitest.config.ts）。
 */

const MODEL = 'agy-gemini-4-carbon';

/** 简单请求体（input 字符串形态）。 */
function simpleBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: MODEL, input: '你好', ...overrides };
}

/** 构建注入 stub 准入与 stub 调度端口的测试应用；捕获派发请求与 request.raw。 */
function buildResponsesApp(
  dispatch: ChatDispatchPort,
  options: { dropUnsupported?: boolean } = {},
): {
  app: FastifyInstance;
  requests: DispatchRoundRequest[];
  rawRequest: () => FastifyRequest['raw'];
} {
  const app = buildApp();
  const requests: DispatchRoundRequest[] = [];
  let captured: FastifyRequest | undefined;
  registerInferenceRoutes(app, {
    admission: async (request) => {
      (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
      (request as unknown as { callerModelPatterns?: unknown }).callerModelPatterns = ['agy-*'];
      captured = request;
    },
    responses: createResponsesDispatchHandler({
      dispatch: {
        async dispatchRound(req) {
          requests.push(req);
          return dispatch.dispatchRound(req);
        },
      },
      roundTimeoutMs: 5_000,
      dropUnsupported: options.dropUnsupported === true,
    }),
  });
  return { app, requests, rawRequest: () => captured?.raw as FastifyRequest['raw'] };
}

async function injectResponses(
  app: FastifyInstance,
  body: unknown = simpleBody(),
  headers: Record<string, string> = {},
): Promise<{
  statusCode: number;
  payload: string;
  headers: Record<string, unknown>;
  json: () => Record<string, unknown>;
}> {
  const response = await app.inject({ method: 'POST', url: '/v1/responses', payload: body, headers });
  return {
    statusCode: response.statusCode,
    payload: response.payload,
    headers: response.headers,
    json: () => JSON.parse(response.payload) as Record<string, unknown>,
  };
}

/** 非流式上游完成驱动：JSON 字节进缓冲 sink，返回 completed。 */
function completeWithJson(body: object): (req: DispatchRoundRequest) => DispatchOutcome {
  return (req) => {
    req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
    req.sink?.write(new TextEncoder().encode(JSON.stringify(body)));
    req.sink?.end();
    return { status: 'completed', identityId: 'agy-aaa' };
  };
}

/** 标准非流式上游 completion。 */
function upstreamCompletion(content: string, usage?: object, finishReason = 'stop'): object {
  return {
    id: 'chatcmpl-1',
    created: 1_700_000_123,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: finishReason,
        ...(usage !== undefined ? {} : {}),
      },
    ],
    ...(usage !== undefined ? { usage } : {}),
  };
}

/** 流式上游完成驱动：SSE 字节按给定分片边界写入 sink 后 end。 */
function completeWithSse(
  frames: readonly string[],
  splits?: readonly number[],
): (req: DispatchRoundRequest) => DispatchOutcome {
  return (req) => {
    const sink = req.sink;
    sink?.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    const bytes = new TextEncoder().encode(frames.join(''));
    if (splits === undefined) {
      sink?.write(bytes);
    } else {
      let offset = 0;
      for (const size of splits) {
        const end = Math.min(offset + size, bytes.byteLength);
        if (end > offset) sink?.write(bytes.subarray(offset, end));
        offset = end;
        if (offset >= bytes.byteLength) break;
      }
      if (offset < bytes.byteLength) sink?.write(bytes.subarray(offset));
    }
    sink?.end();
    return { status: 'completed', identityId: 'agy-aaa' };
  };
}

/** 解析 SSE 载荷为事件列表（event 名 + data JSON）。 */
function parseSse(payload: string): { event: string; data: Record<string, unknown> }[] {
  return payload
    .split('\n\n')
    .filter((block) => block.trim() !== '')
    .map((block) => {
      const eventLine = block.split('\n').find((line) => line.startsWith('event: '));
      const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
      return {
        event: eventLine?.slice('event: '.length) ?? '',
        data: JSON.parse(dataLine?.slice('data: '.length) ?? '{}') as Record<string, unknown>,
      };
    });
}

/** 断言 OpenAI 五字段错误信封（param 缺省 null）。 */
function expectEnvelope(
  body: Record<string, unknown>,
  expected: { code: string; type: string; param?: string | null; message?: string },
): void {
  const error = body.error as Record<string, unknown>;
  expect(error.code).toBe(expected.code);
  expect(error.type).toBe(expected.type);
  expect(error.param ?? null).toBe(expected.param ?? null);
  expect(typeof error.request_id).toBe('string');
  expect(error.request_id).not.toBe('');
  if (expected.message !== undefined) expect(error.message).toBe(expected.message);
}

describe('POST /v1/responses 非流式（tasks 2.1-2.4）', () => {
  it('relays a completed round as a Responses object with honest null usage', async () => {
    const { app, requests } = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithJson(upstreamCompletion('你好，这里是回答。'))(req);
      },
    });

    const result = await injectResponses(app);
    expect(result.statusCode).toBe(200);
    const body = result.json();
    expect(body.object).toBe('response');
    expect(String(body.id)).toMatch(/^resp_[0-9a-f-]{36}$/);
    expect(body.status).toBe('completed');
    expect(body.model).toBe(MODEL);
    expect(body.store).toBe(false);
    expect(body.usage).toBeNull();
    const output = body.output as { id: string; type: string; role: string; content: { type: string; text: string }[] }[];
    expect(output).toHaveLength(1);
    expect(output[0]?.id).toMatch(/^msg_[0-9a-f-]{36}$/);
    expect(output[0]?.type).toBe('message');
    expect(output[0]?.role).toBe('assistant');
    expect(output[0]?.content[0]?.type).toBe('output_text');
    expect(output[0]?.content[0]?.text).toBe('你好，这里是回答。');
    // 关联头（tasks 4.6）。
    expect(String(result.headers['x-request-id'])).toMatch(/^req_[0-9a-f-]{36}$/);
    expect(result.headers['x-oneapi-request-id']).toBe(result.headers['x-request-id']);
    // 派发请求面：仅白名单字段，messages 为归一结果。
    expect(requests).toHaveLength(1);
    expect(requests[0]?.model).toBe(MODEL);
    expect(requests[0]?.stream).toBe(false);
    expect(requests[0]?.session.sessionDigest).toHaveLength(32);
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: '你好' }]);
    expect(Object.keys(requests[0] ?? {})).not.toContain('temperature');
  });

  it('normalizes instructions + multi-turn input and derives the same session digest as chat', async () => {
    const canonical = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '第一轮' },
      { role: 'assistant', content: '回答' },
      // developer 归一为 system；空文本 part 拼接为空串，消息保留（指纹提取跳过空文本）。
      { role: 'system', content: '' },
      { role: 'user', content: '第二轮' },
    ];
    const responsesApp = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithJson(upstreamCompletion('ok'))(req);
      },
    });
    await injectResponses(responsesApp.app, {
      model: MODEL,
      instructions: '你是助手',
      input: [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: [{ type: 'output_text', text: '回答' }] },
        { role: 'developer', content: [{ type: 'input_text', text: '' }] },
        { role: 'user', content: '第二轮' },
      ],
    });
    expect(responsesApp.requests[0]?.messages).toEqual(canonical);

    // 与 chat 路径同输入同 digest（tasks 1.6）。
    const chatApp = buildApp();
    const chatRequests: DispatchRoundRequest[] = [];
    registerInferenceRoutes(chatApp, {
      admission: async (request) => {
        (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
      },
      dispatch: createChatCompletionsHandler({
        dispatch: {
          async dispatchRound(req) {
            chatRequests.push(req);
            return { status: 'completed', identityId: 'agy-aaa' };
          },
        },
        roundTimeoutMs: 5_000,
      }),
    });
    await chatApp.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: canonical },
    });
    expect(chatRequests[0]?.session.sessionDigest).toBe(responsesApp.requests[0]?.session.sessionDigest);
  });

  it('maps the five-field golden usage example (tasks 4.4)', async () => {
    const { app } = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithJson(
          upstreamCompletion('回答', {
            prompt_tokens: 120,
            completion_tokens: 60,
            total_tokens: 180,
            prompt_tokens_details: { cached_tokens: 20 },
            completion_tokens_details: { reasoning_tokens: 10 },
          }),
        )(req);
      },
    });
    const result = await injectResponses(app);
    expect(result.json().usage).toEqual({
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 60,
      output_tokens_details: { reasoning_tokens: 10 },
      total_tokens: 180,
    });
  });

  it('writes the unapplied-params header for accepted-but-not-forwarded sampling fields', async () => {
    const { app, requests } = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithJson(upstreamCompletion('ok'))(req);
      },
    });
    const result = await injectResponses(app, simpleBody({ temperature: 0.5, top_p: 0.9, seed: 7 }));
    expect(result.headers['x-jupiter-unapplied-params']).toBe('seed,temperature,top_p');
    expect(result.headers['x-jupiter-dropped-fields']).toBeUndefined();
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: '你好' }]);
  });

  it('returns 200 incomplete with incomplete_details for finish_reason length', async () => {
    const { app } = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithJson(upstreamCompletion('被截断', undefined, 'length'))(req);
      },
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(200);
    expect(result.json().status).toBe('incomplete');
    expect(result.json().incomplete_details).toEqual({ reason: 'max_output_tokens' });
  });

  it('rejects upstream tool_calls / malformed JSON as 502 upstream contract anomalies', async () => {
    const toolApp = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithJson({
          id: 'c',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: null, tool_calls: [{ id: 't', type: 'function' }] },
              finish_reason: 'stop',
            },
          ],
        })(req);
      },
    });
    const toolResult = await injectResponses(toolApp.app);
    expect(toolResult.statusCode).toBe(502);
    expectEnvelope(toolResult.json(), { code: 'model_dispatch_upstream_error', type: 'service_error' });

    const badApp = buildResponsesApp({
      async dispatchRound(req) {
        req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
        req.sink?.write(new TextEncoder().encode('not-json{'));
        req.sink?.end();
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });
    const badResult = await injectResponses(badApp.app);
    expect(badResult.statusCode).toBe(502);
    expectEnvelope(badResult.json(), { code: 'model_dispatch_upstream_error', type: 'service_error' });
  });
});

describe('POST /v1/responses 流式（tasks 3.2-3.5）', () => {
  it('streams the exact nine-segment sequence with correlation headers on the SSE head', async () => {
    const { app, requests } = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithSse([
          chatFrame({ role: 'assistant', content: '' }),
          chatFrame({ content: '流式' }),
          chatFrame({ content: '回答' }),
          finishFrame('stop'),
          USAGE_FRAME,
          SSE_DONE,
        ])(req);
      },
    });
    const result = await injectResponses(app, simpleBody({ stream: true }));
    expect(result.statusCode).toBe(200);
    expect(String(result.headers['content-type'])).toContain('text/event-stream');
    expect(result.headers['x-request-id']).toBe(result.headers['x-oneapi-request-id']);

    const events = parseSse(result.payload);
    expect(events.map((entry) => entry.event)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ]);
    // item_id / output_index / content_index 全程一致；delta 拼接等于全文。
    const createdData = events[0]?.data ?? {};
    const responseId = (createdData.response as Record<string, unknown>).id;
    expect(String(responseId)).toMatch(/^resp_[0-9a-f-]{36}$/);
    const addedData = events[2]?.data ?? {};
    const itemId = (addedData.item as Record<string, unknown>).id;
    expect(String(itemId)).toMatch(/^msg_[0-9a-f-]{36}$/);
    for (const entry of events.slice(3)) {
      expect(entry.data.item_id ?? events[3]?.data.item_id).toBe(itemId);
      expect(entry.data.output_index ?? 0).toBe(0);
      expect(entry.data.content_index ?? 0).toBe(0);
    }
    const deltas = events
      .filter((entry) => entry.event === 'response.output_text.delta')
      .map((entry) => entry.data.delta);
    expect(deltas.join('')).toBe('流式回答');
    const completedResponse = events.at(-1)?.data.response as Record<string, unknown>;
    expect(completedResponse.status).toBe('completed');
    expect(completedResponse.store).toBe(false);
    expect(completedResponse.usage).toEqual({
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 60,
      output_tokens_details: { reasoning_tokens: 10 },
      total_tokens: 180,
    });
    expect(requests[0]?.stream).toBe(true);
  });

  it('ends truncated streams with response.incomplete and never emits completed', async () => {
    const { app } = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithSse([chatFrame({ content: '截断' }), finishFrame('length'), SSE_DONE])(req);
      },
    });
    const result = await injectResponses(app, simpleBody({ stream: true }));
    const events = parseSse(result.payload);
    expect(events.at(-1)?.event).toBe('response.incomplete');
    const response = events.at(-1)?.data.response as Record<string, unknown>;
    expect(response.status).toBe('incomplete');
    expect(response.incomplete_details).toEqual({ reason: 'max_output_tokens' });
    expect(events.map((entry) => entry.event)).not.toContain('response.completed');
  });

  it('translates upstream error frames into response.failed without forwarding upstream text', async () => {
    const { app } = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithSse([
          chatFrame({ content: '前半' }),
          `data: ${JSON.stringify({ error: { message: 'boom secret', code: 'x' } })}\n\n`,
          SSE_DONE,
        ])(req);
      },
    });
    const result = await injectResponses(app, simpleBody({ stream: true }));
    const events = parseSse(result.payload);
    expect(events.at(-1)?.event).toBe('response.failed');
    const response = events.at(-1)?.data.response as Record<string, unknown>;
    expect(response.status).toBe('failed');
    expect((response.error as Record<string, unknown>).code).toBe('model_dispatch_upstream_error');
    expect(result.payload).not.toContain('boom secret');
  });
});

describe('400 子集越界矩阵（tasks 1.2/1.3/1.4/1.5）', () => {
  const cases: { name: string; body: Record<string, unknown>; param: string; messageContains?: string }[] = [
    { name: 'store:true', body: { store: true }, param: 'store', messageContains: 'store:false' },
    { name: 'previous_response_id', body: { previous_response_id: 'resp_x' }, param: 'previous_response_id' },
    { name: 'missing input', body: { input: undefined }, param: 'input' },
    { name: 'empty input array', body: { input: [] }, param: 'input' },
    { name: 'bad temperature', body: { temperature: 5 }, param: 'temperature' },
    { name: 'tools strict', body: { tools: [{ type: 'function', name: 'f' }] }, param: 'tools[0].type' },
    { name: 'unknown tool type', body: { tools: [{ type: 'mystery_tool' }] }, param: 'tools[0].type', messageContains: 'mystery_tool' },
    { name: 'reasoning effort', body: { reasoning: { effort: 'high' } }, param: 'reasoning.effort' },
    { name: 'text.format', body: { text: { format: { type: 'json_schema' } } }, param: 'text.format' },
    {
      name: 'image part',
      body: { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'x.png' }] }] },
      param: 'input[0].content[0].type',
    },
    {
      name: 'function_call item',
      body: { input: [{ type: 'function_call', call_id: 'c' }] },
      param: 'input',
    },
  ];

  for (const testCase of cases) {
    it(`rejects ${testCase.name} with 400 param=${testCase.param} before dispatch`, async () => {
      const { app, requests } = buildResponsesApp({
        async dispatchRound() {
          return { status: 'completed', identityId: 'agy-aaa' };
        },
      });
      const result = await injectResponses(app, simpleBody(testCase.body));
      expect(result.statusCode).toBe(400);
      expectEnvelope(result.json(), {
        code: 'invalid_request',
        type: 'invalid_request_error',
        param: testCase.param,
      });
      if (testCase.messageContains !== undefined) {
        expect(result.json().error).toMatchObject({
          message: expect.stringContaining(testCase.messageContains),
        });
      }
      expect(requests).toHaveLength(0); // 派发零调用
    });
  }

  it('drops advanced fields only when the compat switch is enabled; stateless fields still reject', async () => {
    const { app, requests } = buildResponsesApp(
      {
        async dispatchRound(req) {
          return completeWithJson(upstreamCompletion('ok'))(req);
        },
      },
      { dropUnsupported: true },
    );
    const result = await injectResponses(
      app,
      simpleBody({ tools: [{ type: 'function' }], reasoning: { effort: 'low' }, include: ['x'] }),
    );
    expect(result.statusCode).toBe(200);
    expect(result.headers['x-jupiter-dropped-fields']).toBe('include,reasoning,tools');
    expect(result.headers['x-jupiter-unapplied-params']).toBeUndefined();

    const strictStateless = await injectResponses(app, simpleBody({ store: true }));
    expect(strictStateless.statusCode).toBe(400);
    expect(strictStateless.json().error).toMatchObject({ param: 'store' });
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: '你好' }]);
  });
});

describe('终态映射矩阵（tasks 4.3，design D8）', () => {
  it('maps no-available-identity to 503 model_dispatch_unavailable with Retry-After (no draft code)', async () => {
    const { app, requests } = buildResponsesApp({
      async dispatchRound() {
        throw new SchedulingUnavailableError('no available identity', 42);
      },
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(503);
    expect(result.headers['retry-after']).toBe('42');
    expectEnvelope(result.json(), { code: 'model_dispatch_unavailable', type: 'service_error', param: null });
    expect(result.payload).not.toContain('identity_unavailable');
  });

  it('maps upstream 400 outcome to 400 invalid_request', async () => {
    const { app } = buildResponsesApp({
      async dispatchRound() {
        return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 400 };
      },
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(400);
    expectEnvelope(result.json(), { code: 'invalid_request', type: 'invalid_request_error', param: null });
  });

  it('maps upstream 429 outcome to 429 rate_limit_error with code model_dispatch_upstream_error', async () => {
    const { app } = buildResponsesApp({
      async dispatchRound() {
        return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 429, errorClass: 'rate_limit_429' };
      },
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(429);
    expectEnvelope(result.json(), {
      code: 'model_dispatch_upstream_error',
      type: 'rate_limit_error',
      param: null,
    });
  });

  it('maps timeout outcome to 504 and generic upstream errors to 502', async () => {
    const timeoutApp = buildResponsesApp({
      async dispatchRound() {
        return { status: 'timeout', identityId: 'agy-aaa' };
      },
    });
    const timeoutResult = await injectResponses(timeoutApp.app);
    expect(timeoutResult.statusCode).toBe(504);
    expectEnvelope(timeoutResult.json(), { code: 'model_dispatch_timeout', type: 'service_error', param: null });

    const upstreamApp = buildResponsesApp({
      async dispatchRound() {
        return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 503, errorClass: 'server_5xx' };
      },
    });
    const upstreamResult = await injectResponses(upstreamApp.app);
    expect(upstreamResult.statusCode).toBe(502);
    expectEnvelope(upstreamResult.json(), { code: 'model_dispatch_upstream_error', type: 'service_error', param: null });
  });

  it('maps unexpected port failures to 500 internal_error without leaking the stack', async () => {
    const { app } = buildResponsesApp({
      async dispatchRound() {
        throw new Error('secret pg detail');
      },
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(500);
    expectEnvelope(result.json(), { code: 'internal_error', type: 'service_error', param: null, message: 'internal server error' });
    expect(result.payload).not.toContain('secret pg detail');
  });
});

describe('取消传播与关联（tasks 4.5/4.6，design D9）', () => {
  it('aborts before dispatch work: signal observed, silent close, no identity work', async () => {
    const { app, requests, rawRequest } = buildResponsesApp({
      async dispatchRound(req) {
        rawRequest().emit('aborted');
        if (req.signal?.aborted) return { status: 'cancelled' };
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(200);
    expect(result.payload).toBe('');
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(result.payload).not.toContain('response');
  });

  it('aborts mid-stream: connection truncates without completed or failed events', async () => {
    const { app, requests, rawRequest } = buildResponsesApp({
      async dispatchRound(req) {
        const sink = req.sink;
        sink?.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
        sink?.write(new TextEncoder().encode(chatFrame({ content: '流的一半' })));
        rawRequest().emit('aborted');
        if (req.signal?.aborted) return { status: 'cancelled' };
        return { status: 'completed', identityId: 'agy-aaa' };
      },
    });
    const result = await injectResponses(app, simpleBody({ stream: true }));
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(result.payload).toContain('"delta":"流的一半"');
    expect(result.payload).not.toContain('response.completed');
    expect(result.payload).not.toContain('response.failed');
  });

  it('echoes a caller-provided correlation id on success and error responses', async () => {
    const app = buildResponsesApp({
      async dispatchRound(req) {
        return completeWithJson(upstreamCompletion('ok'))(req);
      },
    }).app;
    const ok = await injectResponses(app, simpleBody(), { 'x-request-id': 'test-corr-12345678' });
    expect(ok.headers['x-request-id']).toBe('test-corr-12345678');
    expect(ok.json().error).toBeUndefined();

    const bad = await injectResponses(app, simpleBody({ store: true }), { 'x-request-id': 'test-corr-12345678' });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers['x-request-id']).toBe('test-corr-12345678');
    expect((bad.json().error as Record<string, unknown>).request_id).toBe('test-corr-12345678');
  });
});

describe('路由装配（tasks 2.4 与 chat 零变化承诺）', () => {
  it('keeps /v1/responses at 501 with a Responses envelope when no handler is wired', async () => {
    const app = buildApp();
    registerInferenceRoutes(app, {
      admission: async () => undefined,
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(501);
    expectEnvelope(result.json(), {
      code: 'model_dispatch_not_implemented',
      type: 'service_error',
      param: null,
    });
  });

  it('leaves the chat path byte-passthrough and the global envelope untouched', async () => {
    const app = buildApp();
    const upstreamBody = '{"id":"chat-1"}';
    registerInferenceRoutes(app, {
      admission: async (request) => {
        (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
        (request as unknown as { callerModelPatterns?: unknown }).callerModelPatterns = ['agy-*'];
      },
      dispatch: createChatCompletionsHandler({
        dispatch: {
          async dispatchRound(req) {
            req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
            req.sink?.write(new TextEncoder().encode(upstreamBody));
            req.sink?.end();
            return { status: 'completed', identityId: 'agy-aaa' };
          },
        },
        roundTimeoutMs: 5_000,
      }),
    });
    const chat = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: [{ role: 'user', content: '你好' }] },
    });
    // chat 字节直通原样（Non-goals 明确承诺）。
    expect(chat.statusCode).toBe(200);
    expect(chat.payload).toBe(upstreamBody);

    // chat 占位（未装配 dispatch 的部署态）信封仍是全局三键形态：无 param 键。
    const bareApp = buildApp();
    registerInferenceRoutes(bareApp, { admission: async () => undefined });
    const placeholder = await bareApp.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: MODEL, messages: [{ role: 'user', content: '你好' }] },
    });
    expect(placeholder.statusCode).toBe(501);
    const chatEnvelope = JSON.parse(placeholder.payload).error as Record<string, unknown>;
    expect(Object.keys(chatEnvelope).sort()).toEqual(['code', 'message', 'request_id', 'type']);
  });
});

// ---- 真实准入钉测（tasks 4.1：与 chat 完全同一准入链，租约由生命周期钩子释放） ----

const CALLER: CallerRecord = {
  callerId: 'caller-a',
  displayName: '接入方 A',
  owner: 'team-a',
  status: 'enabled',
  rpmLimit: 100,
  maxConcurrency: 2,
  allowedCidrs: ['0.0.0.0/0'],
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function countingConcurrency(): ConcurrencyLimiterLike & { acquireCount: () => number; releaseCount: () => number } {
  let acquireCount = 0;
  let releaseCount = 0;
  return {
    async acquire() {
      acquireCount += 1;
      return { allowed: true, leaseId: 'lease-1' };
    },
    async release() {
      releaseCount += 1;
    },
    startHeartbeat() {
      return () => undefined;
    },
    acquireCount: () => acquireCount,
    releaseCount: () => releaseCount,
  };
}

/** 构建真实准入装配的 /v1/responses 应用（依赖为共享包桩）。 */
function buildAdmissionApp(options: { callerAuth?: CallerAuthHook; rpm?: RpmConsumer['consume']; concurrency?: ConcurrencyLimiterLike } = {}): {
  app: FastifyInstance;
  dispatchCalls: DispatchRoundRequest[];
  concurrency: ReturnType<typeof countingConcurrency>;
} {
  const app = buildApp();
  const dispatchCalls: DispatchRoundRequest[] = [];
  const concurrency = options.concurrency ?? countingConcurrency();
  const callerAuth: CallerAuthHook =
    options.callerAuth ??
    (async (request) => {
      (request as unknown as { caller?: unknown }).caller = CALLER;
      (request as unknown as { callerModelPatterns?: unknown }).callerModelPatterns = ['agy-*'];
    });
  const rpmLimiter: RpmConsumer = {
    consume:
      options.rpm ??
      (async () => {
        return { allowed: true };
      }),
  };
  attachLeaseReleaseHooks(app, concurrency);
  registerInferenceRoutes(app, {
    admission: createAdmissionHook({ callerAuth, rpmLimiter, concurrency }),
    responses: createResponsesDispatchHandler({
      dispatch: {
        async dispatchRound(req) {
          dispatchCalls.push(req);
          return completeWithJson(upstreamCompletion('ok'))(req);
        },
      },
      roundTimeoutMs: 5_000,
    }),
  });
  return { app, dispatchCalls, concurrency };
}

describe('准入链不绕过（tasks 4.1）', () => {
  it('rejects an invalid key with 401 authentication_error and zero dispatch calls', async () => {
    const callerAuth: CallerAuthHook = async () => {
      throw new AppError('invalid caller API key', { code: 'caller_api_key_invalid' });
    };
    const { app, dispatchCalls } = buildAdmissionApp({ callerAuth });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(401);
    expectEnvelope(result.json(), {
      code: 'caller_api_key_invalid',
      type: 'authentication_error',
      param: null,
      message: 'invalid caller API key',
    });
    expect(dispatchCalls).toHaveLength(0);
  });

  it('rejects an unauthorized model with 403 model_not_allowed and zero dispatch calls', async () => {
    const { app, dispatchCalls } = buildAdmissionApp();
    const result = await injectResponses(app, { model: 'claude-sonnet-x', input: '你好' });
    expect(result.statusCode).toBe(403);
    expectEnvelope(result.json(), { code: 'model_not_allowed', type: 'invalid_request_error', param: null });
    expect(dispatchCalls).toHaveLength(0);
  });

  it('rejects RPM-overlimit with 429 rate_limit_error, Retry-After and zero dispatch calls', async () => {
    const { app, dispatchCalls } = buildAdmissionApp({
      rpm: async () => ({ allowed: false, retryAfter: 9 }),
    });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(429);
    expectEnvelope(result.json(), { code: 'caller_rpm_limit_exceeded', type: 'rate_limit_error', param: null });
    expect(result.headers['retry-after']).toBe('9');
    expect(dispatchCalls).toHaveLength(0);
  });

  it('rejects concurrency-overlimit with 429 rate_limit_error and zero dispatch calls', async () => {
    const base = countingConcurrency();
    const limited: ConcurrencyLimiterLike = {
      async acquire() {
        return { allowed: false, retryAfter: 11 };
      },
      release: base.release,
      startHeartbeat: base.startHeartbeat,
    };
    const { app, dispatchCalls } = buildAdmissionApp({ concurrency: limited });
    const result = await injectResponses(app);
    expect(result.statusCode).toBe(429);
    expectEnvelope(result.json(), {
      code: 'caller_concurrency_limit_exceeded',
      type: 'rate_limit_error',
      param: null,
    });
    expect(result.headers['retry-after']).toBe('11');
    expect(dispatchCalls).toHaveLength(0);
  });

  it('releases the concurrency lease exactly once per round and admits the next request', async () => {
    const concurrency = countingConcurrency();
    const { app, dispatchCalls } = buildAdmissionApp({ concurrency });
    const first = await injectResponses(app);
    const second = await injectResponses(app);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(dispatchCalls).toHaveLength(2);
    expect(concurrency.acquireCount()).toBe(2);
    expect(concurrency.releaseCount()).toBe(2);
  });
});
