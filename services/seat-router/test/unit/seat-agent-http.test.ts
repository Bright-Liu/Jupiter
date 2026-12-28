import { describe, expect, it } from 'vitest';

import { HttpSeatAgent, UPSTREAM_SESSION_HEADER } from '../../src/scheduling/seat-agent-http.js';
import { CLIENT_CANCELLED_RESULT } from '../../src/scheduling/seat-agent.js';
import type { RoundContentSink, SeatDispatchRequest } from '../../src/scheduling/seat-agent.js';

/**
 * HttpSeatAgent 单测（add-seat-dispatch tasks.md 1.2）：mock fetch 覆盖五类结果与
 * sink 行为、session_key 映射、取消传播，不起真实网络。
 */

/** 记录 onHeaders/write/end 调用序列的 sink 桩。 */
class RecordingSink implements RoundContentSink {
  readonly headers: RoundContentHeaders[] = [];
  readonly chunks: Uint8Array[] = [];
  ended = false;

  onHeaders(info: RoundContentHeaders): void {
    this.headers.push(info);
  }

  write(chunk: Uint8Array): void {
    this.chunks.push(chunk);
  }

  end(): void {
    this.ended = true;
  }
}

/** 逐字解码 sink 收到的字节。 */
function decode(chunks: readonly Uint8Array[]): string {
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf-8');
}

/** 构造派发请求（可逐字段覆盖）。 */
function makeReq(overrides: Partial<SeatDispatchRequest> = {}): SeatDispatchRequest {
  return {
    identityId: 'agy-aaa',
    model: 'agy-gemini-4-carbon',
    correlationId: 'req_http-unit-0001',
    attemptId: 'att_http-unit-001',
    sessionKey: 'digest-001',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

/** 用响应对象构造 fetchImpl 桩。 */
function fetchResponding(response: Response | Error): typeof fetch {
  return (async () => {
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
}

/** JSON 响应的 Response 构造（Node 22 全局 Response）。 */
function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

describe('HttpSeatAgent.dispatch', () => {
  it('short-circuits to client_cancelled when signal already aborted', async () => {
    const agent = new HttpSeatAgent({ baseUrl: 'http://seat-agent:8790', token: 't', fetchImpl: fetchResponding(new Error('must not be called')) });
    const controller = new AbortController();
    controller.abort();

    const result = await agent.dispatch(makeReq({ signal: controller.signal }));
    expect(result).toEqual(CLIENT_CANCELLED_RESULT);
  });

  it('relays 2xx JSON through sink and resolves completed after body drains', async () => {
    const payload = JSON.stringify({ id: 'chat-1', choices: [{ message: { content: 'hello' } }] });
    const upstreamSessionId = 'acp-sess-9';
    const response = new Response(payload, {
      status: 200,
      headers: { 'content-type': 'application/json', [UPSTREAM_SESSION_HEADER]: upstreamSessionId },
    });
    const agent = new HttpSeatAgent({ baseUrl: 'http://seat-agent:8790', token: 't', fetchImpl: fetchResponding(response) });
    const sink = new RecordingSink();

    const result = await agent.dispatch(makeReq({ sink }));
    expect(result).toEqual({ ok: true, attemptRef: 'att_http-unit-001', upstreamSessionId });
    expect(sink.headers).toEqual([
      { status: 200, contentType: 'application/json', upstreamSessionId },
    ]);
    expect(sink.ended).toBe(true);
    expect(JSON.parse(decode(sink.chunks))).toEqual({ id: 'chat-1', choices: [{ message: { content: 'hello' } }] });
  });

  it('maps upstream 4xx/5xx to upstream_error without touching the sink', async () => {
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790',
      token: 't',
      fetchImpl: fetchResponding(jsonResponse(429, { error: { code: 'identity_unavailable_local', message: 'busy' } })),
    });
    const sink = new RecordingSink();

    const result = await agent.dispatch(makeReq({ sink }));
    expect(result).toEqual({
      ok: false,
      outcome: 'upstream_error',
      errorClass: 'identity_unavailable_local',
      httpStatus: 429,
      retryable: true,
      message: '{"error":{"code":"identity_unavailable_local","message":"busy"}}',
    });
    expect(sink.headers).toEqual([]);
    expect(sink.chunks).toEqual([]);
    expect(sink.ended).toBe(false);
  });

  it('classifies connection failures as seat_agent_unreachable and retryable', async () => {
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790',
      token: 't',
      fetchImpl: fetchResponding(new Error('connect ECONNREFUSED 10.0.0.9:8790')),
    });

    const result = await agent.dispatch(makeReq({ sink: new RecordingSink() }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.outcome).toBe('upstream_error');
      expect(result.errorClass).toBe('seat_agent_unreachable');
      expect(result.retryable).toBe(true);
      expect(result.httpStatus).toBeUndefined();
    }
  });

  it('resolves client_cancelled when caller signal aborts mid-stream', async () => {
    // 手写挂起流：等 signal abort 后再 error，模拟上游在取消时刻中断。
    const controller = new AbortController();
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790',
      token: 't',
      fetchImpl: fetchResponding(new Response(
        new ReadableStream({
          start(streamController) {
            streamController.enqueue(new TextEncoder().encode('data: {"delta":"par'));
            controller.signal.addEventListener('abort', () => streamController.error(new Error('aborted')), { once: true });
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )),
    });
    const sink = new RecordingSink();
    const pending = agent.dispatch(makeReq({ sink, signal: controller.signal }));
    // 首片已写后取消（等待微任务让首片先落 sink）。
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();

    const result = await pending;
    expect(result).toEqual(CLIENT_CANCELLED_RESULT);
    expect(sink.headers).toHaveLength(1);
    expect(decode(sink.chunks)).toContain('data: {"delta":"par');
  });

  it('falls back session_key to scheduling digest when no upstream session id', async () => {
    let capturedBody: unknown;
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790',
      token: 't',
      fetchImpl: (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });

    await agent.dispatch(makeReq({ sink: new RecordingSink() }));
    expect(capturedBody).toMatchObject({ session_key: 'digest-001', model: 'agy-gemini-4-carbon' });
  });

  it('prefers sticky upstream session id over scheduling digest for session_key', async () => {
    let capturedBody: unknown;
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790',
      token: 't',
      fetchImpl: (async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body));
        return jsonResponse(200, {});
      }) as typeof fetch,
    });

    await agent.dispatch(makeReq({ sink: new RecordingSink(), upstreamSessionId: 'acp-prev-session' }));
    expect(capturedBody).toMatchObject({ session_key: 'acp-prev-session' });
  });

  it('throws when a 2xx arrives without a sink (wiring error, no silent content loss)', async () => {
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790',
      token: 't',
      fetchImpl: fetchResponding(jsonResponse(200, { ok: true })),
    });

    await expect(agent.dispatch(makeReq())).rejects.toThrow(/requires a content sink/);
  });
});

describe('HttpSeatAgent.cancel', () => {
  it('posts to the cancel endpoint with bearer auth', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790/',
      token: 'secret-token',
      fetchImpl: (async (url, init) => {
        capturedUrl = String(url);
        capturedAuth = String(new Headers(init?.headers).get('authorization'));
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    });

    await expect(agent.cancel('att_http-unit-001')).resolves.toBeUndefined();
    expect(capturedUrl).toBe('http://seat-agent:8790/v1/rounds/att_http-unit-001/cancel');
    expect(capturedAuth).toBe('Bearer secret-token');
  });

  it('swallows network failures (best-effort cleanup)', async () => {
    const agent = new HttpSeatAgent({
      baseUrl: 'http://seat-agent:8790',
      token: 't',
      fetchImpl: fetchResponding(new Error('boom')),
    });

    await expect(agent.cancel('att_x')).resolves.toBeUndefined();
  });
});
