import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp, registerInferenceRoutes } from '../../src/app.js';
import {
  createChatCompletionsHandler,
  extractPromptFingerprint,
  type ChatDispatchPort,
  type ChatFallbackPort,
} from '../../src/routes/chat-dispatch.js';
import { SchedulingUnavailableError } from '../../src/scheduling/scheduling-errors.js';
import type { DispatchOutcome, DispatchRoundRequest } from '../../src/scheduling/dispatch-service.js';
import type { RoundContentSink } from '../../src/scheduling/seat-agent.js';
import type { FallbackOrchestratorInput, FallbackRunResult } from '../../src/payg/fallback-orchestrator.js';
import { AppError } from '../../src/errors.js';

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

// ---------------------------------------------------------------------------
// PAYG 兜底接线（add-payg-fallback-guard tasks 3.6）：三处触发点、默认零回归、
// 取消/已开始流不进编排器、handled 回程与错误透传。全部桩件，不触 PG/Redis/网络。
// ---------------------------------------------------------------------------

/** 记录型兜底端口桩：记录 run 输入，按注入值返回 handled 或抛错。
 * handled=true 时按真实编排器契约先经同一 sink 写出 200 JSON 再返回（否则 reply 永不发送会挂起）。 */
class RecordingFallbackPort implements ChatFallbackPort {
  readonly inputs: FallbackOrchestratorInput[] = [];
  result: FallbackRunResult = { handled: false };
  error: unknown;

  async run(input: FallbackOrchestratorInput): Promise<FallbackRunResult> {
    this.inputs.push(input);
    if (this.error !== undefined) throw this.error;
    if (this.result.handled) {
      input.sink.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
      input.sink.write(new TextEncoder().encode('{"fallback":true}'));
      input.sink.end();
    }
    return this.result;
  }
}

/** 兜底测试应用：显式授权 caller 三字段 + admittedModel 的准入桩，注入可选兜底端口。 */
function buildFallbackTestApp(
  dispatch: ChatDispatchPort,
  options: { fallback?: ChatFallbackPort; withCallerGrant?: boolean } = {}
): { app: FastifyInstance; requests: DispatchRoundRequest[] } {
  const app = buildApp();
  const requests: DispatchRoundRequest[] = [];
  registerInferenceRoutes(app, {
    admission: async (request) => {
      const caller: Record<string, unknown> = { callerId: 'caller-1' };
      if (options.withCallerGrant === true) {
        // seat-router CallerRepository 返回形态：三字段由 auth hook 原样带上请求上下文。
        caller.fallbackEnabled = true;
        caller.allowedFallbackFamilies = ['official-api'];
        caller.fallbackPolicyId = 'pol-test';
        (request as unknown as { admittedModel?: string }).admittedModel = 'agy-gemini-*';
      }
      (request as unknown as { caller?: unknown }).caller = caller;
    },
    dispatch: createChatCompletionsHandler({
      dispatch: {
        async dispatchRound(req) {
          requests.push(req);
          return dispatch.dispatchRound(req);
        },
      },
      roundTimeoutMs: 5_000,
      ...(options.fallback !== undefined ? { fallback: options.fallback } : {}),
    }),
  });
  app.addHook('preHandler', async (request) => {
    if ((request as unknown as { caller?: unknown }).caller === undefined) {
      (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
    }
  });
  return { app, requests };
}

describe('POST /v1/chat/completions PAYG 兜底接线（tasks 3.6）', () => {
  const BODY = { model: 'agy-gemini-4-carbon', messages: MESSAGES };

  it('fallback 全 decline 桩下错误响应与未接线时逐字段一致（默认零回归钉子）', async () => {
    const failure = async (dispatch: ChatDispatchPort): Promise<{ statusCode: number; payload: string; headers: Record<string, string> }> => {
      // 同一失败现场各跑两遍：一次无兜底端口，一次 decline 桩；逐字节对比。
      const plain = buildFallbackTestApp(dispatch);
      const plainResponse = await injectChat(plain.app, BODY);

      const declining = new RecordingFallbackPort();
      const wired = buildFallbackTestApp(dispatch, { fallback: declining });
      const wiredResponse = await injectChat(wired.app, BODY);

      expect(wiredResponse.statusCode).toBe(plainResponse.statusCode);
      // request_id 每请求必不同；剥离后逐字段对比，其余字节必须一致。
      const withoutRequestId = (payload: string): Record<string, unknown> => {
        const parsed = JSON.parse(payload) as { error: Record<string, unknown> };
        delete parsed.error.request_id;
        return parsed;
      };
      expect(withoutRequestId(wiredResponse.payload)).toEqual(withoutRequestId(plainResponse.payload));
      expect(wiredResponse.headers['retry-after'] ?? undefined).toBe(plainResponse.headers['retry-after'] ?? undefined);
      expect(declining.inputs).toHaveLength(1);
      return wiredResponse;
    };

    // 池耗尽 503、超时 504、429/403 → 502：四处现场 decline 后与改动前一致。
    const pool = await failure({
      async dispatchRound() {
        throw new SchedulingUnavailableError('no available identity', 42);
      },
    });
    expect(pool.statusCode).toBe(503);
    expect(JSON.parse(pool.payload).error.code).toBe('model_dispatch_unavailable');

    const timeout = await failure({
      async dispatchRound() {
        return { status: 'timeout', identityId: 'agy-aaa' };
      },
    });
    expect(timeout.statusCode).toBe(504);
    expect(JSON.parse(timeout.payload).error.code).toBe('model_dispatch_timeout');

    const rateLimited = await failure({
      async dispatchRound() {
        return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 429 };
      },
    });
    expect(rateLimited.statusCode).toBe(502);
    expect(JSON.parse(rateLimited.payload).error.code).toBe('model_dispatch_upstream_error');

    const forbidden = await failure({
      async dispatchRound() {
        return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 403 };
      },
    });
    expect(forbidden.statusCode).toBe(502);
    expect(JSON.parse(forbidden.payload).error.code).toBe('model_dispatch_upstream_error');
  });

  it('handled:true：编排器经同一 sink 写出 200 JSON，handler 返回 reply 不抛', async () => {
    const fallback = new RecordingFallbackPort();
    fallback.result = { handled: true };
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound() {
          throw new SchedulingUnavailableError('no available identity', 42);
        },
      },
      { fallback, withCallerGrant: true }
    );

    const result = await injectChat(app, BODY);
    expect(result.statusCode).toBe(200);
    expect(result.payload).toBe('{"fallback":true}');
    expect(result.headers['content-type']).toContain('application/json');

    // 触发输入：三字段授权与 admittedModel 原样进编排器，triggerClass=pool_exhausted。
    expect(fallback.inputs).toHaveLength(1);
    const input = fallback.inputs[0]!;
    expect(input.callerId).toBe('caller-1');
    expect(input.triggerClass).toBe('pool_exhausted');
    expect(input.admittedModel).toBe('agy-gemini-*');
    expect(input.model).toBe('agy-gemini-4-carbon');
    expect(input.grant).toEqual({
      fallbackEnabled: true,
      allowedFallbackFamilies: ['official-api'],
      fallbackPolicyId: 'pol-test',
    });
    expect(input.attemptId).toMatch(/^att_[0-9a-f-]{36}$/);
    expect(input.messages).toEqual(MESSAGES);
    expect(input.stream).toBe(false);
  });

  it('upstream_error 429/403 触发编排器且每次请求最多一次', async () => {
    const fallback = new RecordingFallbackPort();
    fallback.result = { handled: true };
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound() {
          return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 429, errorClass: 'RESOURCE_EXHAUSTED' };
        },
      },
      { fallback }
    );
    const result = await injectChat(app, BODY);
    expect(result.statusCode).toBe(200);
    expect(result.payload).toBe('{"fallback":true}');
    expect(fallback.inputs[0]?.triggerClass).toBe('upstream_429');

    const fallback403 = new RecordingFallbackPort();
    fallback403.result = { handled: true };
    const app403 = buildFallbackTestApp(
      {
        async dispatchRound() {
          return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 403, errorClass: 'tos' };
        },
      },
      { fallback: fallback403 }
    );
    const result403 = await injectChat(app403.app, BODY);
    expect(result403.statusCode).toBe(200);
    expect(fallback403.inputs[0]?.triggerClass).toBe('upstream_403');
  });

  it('timeout 触发 upstream_timeout；handled 后回程 200', async () => {
    const fallback = new RecordingFallbackPort();
    fallback.result = { handled: true };
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound() {
          return { status: 'timeout', identityId: 'agy-aaa' };
        },
      },
      { fallback }
    );

    const result = await injectChat(app, { ...BODY, stream: true });
    expect(result.statusCode).toBe(200);
    expect(fallback.inputs[0]?.triggerClass).toBe('upstream_timeout');
    expect(fallback.inputs[0]?.stream).toBe(true);
  });

  it('upstream_error 非 429/403（500）不进编排器，保持 502', async () => {
    const fallback = new RecordingFallbackPort();
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound() {
          return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 500, errorClass: 'x' };
        },
      },
      { fallback }
    );

    const result = await injectChat(app, BODY);
    expect(result.statusCode).toBe(502);
    expect(JSON.parse(result.payload).error.code).toBe('model_dispatch_upstream_error');
    expect(fallback.inputs).toEqual([]);
  });

  it('seat-agent 400 透传不进编排器，保持 400 invalid_request', async () => {
    const fallback = new RecordingFallbackPort();
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound() {
          return { status: 'upstream_error', identityId: 'agy-aaa', httpStatus: 400 };
        },
      },
      { fallback }
    );

    const result = await injectChat(app, BODY);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.payload).error.code).toBe('invalid_request');
    expect(fallback.inputs).toEqual([]);
  });

  it('流式已开始（headersSent=true）不进编排器：timeout 现场只截断收尾', async () => {
    const fallback = new RecordingFallbackPort();
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound(req) {
          req.sink?.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
          req.sink?.write(new TextEncoder().encode('data: {"delta":"partial"}\n\n'));
          return { status: 'timeout', identityId: 'agy-aaa' };
        },
      },
      { fallback }
    );

    const result = await injectChat(app, { ...BODY, stream: true });
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toContain('text/event-stream');
    expect(fallback.inputs).toEqual([]);
  });

  it('取消（signal aborted）不进编排器：dispatch 中客户端断开后再抛池耗尽', async () => {
    const fallback = new RecordingFallbackPort();
    const app = buildApp();
    // 捕获 mock raw request：dispatch 桩内 emit 'aborted' 触发 handler 的 abort 监听。
    let emitAborted: (() => void) | undefined;
    app.addHook('onRequest', async (request) => {
      const raw = request.raw as unknown as { on(event: string, listener: () => void): unknown; emit(event: string): boolean };
      emitAborted = () => {
        raw.emit('aborted');
      };
    });
    registerInferenceRoutes(app, {
      admission: async (request) => {
        (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
      },
      dispatch: createChatCompletionsHandler({
        dispatch: {
          async dispatchRound() {
            emitAborted?.();
            throw new SchedulingUnavailableError('no available identity', 42);
          },
        },
        roundTimeoutMs: 5_000,
        fallback,
      }),
    });
    app.addHook('preHandler', async (request) => {
      (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
    });

    const result = await injectChat(app, BODY);
    // 取消现场保持既有 503 映射，兜底绝不触发（禁止为已离开的调用方烧钱）。
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.payload).error.code).toBe('model_dispatch_unavailable');
    expect(fallback.inputs).toEqual([]);
  });

  it('编排器抛 AppError 原样透传给统一错误处理器（payg_budget_exceeded 503）', async () => {
    const fallback = new RecordingFallbackPort();
    fallback.error = new AppError('payg budget exceeded: day_tokens', { code: 'payg_budget_exceeded' });
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound() {
          throw new SchedulingUnavailableError('no available identity', 42);
        },
      },
      { fallback }
    );

    const result = await injectChat(app, BODY);
    expect(result.statusCode).toBe(503);
    expect(JSON.parse(result.payload).error.code).toBe('payg_budget_exceeded');
    expect(JSON.parse(result.payload).error.message).toBe('payg budget exceeded: day_tokens');
  });

  it('无 caller 授权三字段时 grant 按 fail-closed 缺省进编排器（结构防御读取）', async () => {
    const fallback = new RecordingFallbackPort();
    const { app } = buildFallbackTestApp(
      {
        async dispatchRound() {
          throw new SchedulingUnavailableError('no available identity', 42);
        },
      },
      { fallback }
    );

    await injectChat(app, BODY);
    expect(fallback.inputs[0]?.grant).toEqual({
      fallbackEnabled: false,
      allowedFallbackFamilies: [],
      fallbackPolicyId: null,
    });
    expect(fallback.inputs[0]?.admittedModel).toBeUndefined();
  });
});
