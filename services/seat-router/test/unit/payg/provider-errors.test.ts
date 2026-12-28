import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { GEMINI_DEV_DEFAULT_HOST, GeminiDevProvider } from '../../../src/payg/gemini-dev-provider.js';
import { PaygProviderError } from '../../../src/payg/provider-types.js';
import type { CanonicalPaygRequest, PaygStreamChunk, ProviderCallContext } from '../../../src/payg/provider-types.js';

/**
 * GeminiDevProvider 单测（add-payg-fallback-guard tasks 2.3/2.5）：注入 fake fetch 覆盖
 * 请求面（URL/头/方法/body/redirect）、错误映射（400/401/403/429/5xx/超时/网络）与
 * 「恰好一次 fetch」纪律。默认全局 fetch 不被测试触发——所有用例都注入 fetchImpl。
 * 错误体夹具取自 test/fixtures/payg/error-*.json，不含真实 key。
 */

const FAKE_KEY = 'fake-key-for-unit-test';

/** 构造规范化请求（可逐字段覆盖）。 */
function makeReq(overrides: Partial<CanonicalPaygRequest> = {}): CanonicalPaygRequest {
  return {
    modelPattern: 'gemini-2.5-flash',
    requestedModel: 'gemini-2.5-flash',
    modelMap: { 'gemini-2.5-flash': 'gemini-2.5-flash' },
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    generation: {},
    ...overrides,
  };
}

/** 构造调用上下文（可逐字段覆盖）。 */
function makeCtx(overrides: Partial<ProviderCallContext> = {}): ProviderCallContext {
  return {
    attemptId: 'att_payg-unit-001',
    correlationId: 'req_payg-unit-001',
    timeoutMs: 5_000,
    credentialRef: 'secret:seat-router-secret/GEMINI_API_KEY',
    ...overrides,
  };
}

/** 记录每次 fetch 的 URL/init 并按注入的应答函数响应；calls 供「恰一次」断言。 */
class FakeFetch {
  readonly calls: { url: string; init: RequestInit | undefined }[] = [];

  constructor(private readonly respond: (url: string, init: RequestInit | undefined) => Promise<Response>) {}

  readonly impl = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const record = { url: String(url), init };
    this.calls.push(record);
    return this.respond(record.url, record.init);
  };

  get callCount(): number {
    return this.calls.length;
  }
}

/** JSON 响应（Node 全局 Response）。 */
function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** SSE 响应（text/event-stream）。 */
function sseResponse(text: string, status = 200): Response {
  return new Response(text, { status, headers: { 'content-type': 'text/event-stream' } });
}

/** 从 fixture 文件读错误体 JSON（test/unit/payg → test/fixtures/payg）。 */
function errorFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../fixtures/payg/${name}`, import.meta.url), 'utf-8')) as unknown;
}

/** 收集流式分片。 */
async function collect(iterable: AsyncIterable<PaygStreamChunk>): Promise<PaygStreamChunk[]> {
  const chunks: PaygStreamChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

/** 断言错误分类/状态码/message 脱敏，返回原错误供 detail 断言。 */
function expectProviderError(error: unknown, resultClass: PaygProviderError['resultClass'], httpStatus?: number): PaygProviderError {
  expect(error).toBeInstanceOf(PaygProviderError);
  const paygError = error as PaygProviderError;
  expect(paygError.resultClass).toBe(resultClass);
  if (httpStatus === undefined) expect(paygError.httpStatus).toBeUndefined();
  else expect(paygError.httpStatus).toBe(httpStatus);
  return paygError;
}

describe('GeminiDevProvider — request surface (URL/headers/method/body)', () => {
  it('posts generateContent to the official endpoint with the key in a header, never in the URL', async () => {
    const fake = new FakeFetch(async () => jsonResponse(200, errorFixture('text-completion.json')));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });

    const response = await provider.generate(makeReq(), makeCtx());

    expect(fake.callCount).toBe(1);
    const { url, init } = fake.calls[0]!;
    expect(url).toBe(`https://${GEMINI_DEV_DEFAULT_HOST}/v1beta/models/gemini-2.5-flash:generateContent`);
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-goog-api-key')).toBe(FAKE_KEY);
    expect(headers.get('content-type')).toBe('application/json');
    // URL 无 key query（红线：MUST NOT 把 key 放 URL query）。
    expect(url).not.toContain('key=');
    expect(url).not.toContain(FAKE_KEY);
    // 请求体不带 key，只带翻译后的 contents。
    const bodyText = String(init?.body);
    expect(bodyText).not.toContain(FAKE_KEY);
    expect(JSON.parse(bodyText)).toEqual({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
    // 非流式响应经 response-translate 规范化。
    expect(response.content).toBe('Hello from Gemini.');
    expect(response.finishReason).toBe('stop');
  });

  it('honors the host injection and the model map for the URL path', async () => {
    const fake = new FakeFetch(async () => jsonResponse(200, errorFixture('text-completion.json')));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl, host: 'unit.test' });
    await provider.generate(
      makeReq({ modelMap: { 'gemini-2.5-flash': 'gemini-2.5-flash-002' } }),
      makeCtx(),
    );
    expect(fake.calls[0]?.url).toBe('https://unit.test/v1beta/models/gemini-2.5-flash-002:generateContent');
  });

  it('passes redirect:error and a composed abort signal on every fetch', async () => {
    const fake = new FakeFetch(async () => jsonResponse(200, errorFixture('text-completion.json')));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl, host: 'unit.test' });
    await provider.generate(makeReq(), makeCtx());
    expect(fake.calls[0]?.init?.redirect).toBe('error');
    expect(fake.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects construction without an apiKey (assembly must not wire an empty provider)', () => {
    expect(() => new GeminiDevProvider({ apiKey: '', fetchImpl: async () => jsonResponse(200, {}) })).toThrow(/apiKey/);
  });

  it('hands dropped request fields to the debug callback without dropping the call itself', async () => {
    const fake = new FakeFetch(async () => jsonResponse(200, errorFixture('text-completion.json')));
    const seen: { correlationId: string; attemptId: string; droppedFields: readonly string[] }[] = [];
    const provider = new GeminiDevProvider({
      apiKey: FAKE_KEY,
      fetchImpl: fake.impl,
      host: 'unit.test',
      onDebugDroppedFields: (event) => seen.push(event),
    });
    await provider.generate(
      makeReq({
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.invalid/a.png' } }] }],
      }),
      makeCtx(),
    );
    expect(fake.callCount).toBe(1);
    expect(seen).toEqual([
      { correlationId: 'req_payg-unit-001', attemptId: 'att_payg-unit-001', droppedFields: ['messages[0].content[0].type'] },
    ]);
  });
});

describe('GeminiDevProvider — streaming request surface and SSE frames', () => {
  it('posts streamGenerateContent?alt=sse and yields translated chunks in frame order', async () => {
    const sseText = [
      `data: {"candidates":[{"content":{"parts":[{"text":"Hello"}],"role":"model"},"index":0}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":6,"totalTokenCount":18}}`,
      `data: {"candidates":[{"content":{"parts":[{"text":" there"}],"role":"model"},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":15,"totalTokenCount":27}}`,
    ].join('\n\n');
    const fake = new FakeFetch(async () => sseResponse(sseText));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });

    const chunks = await collect(provider.stream(makeReq(), makeCtx()));

    expect(fake.callCount).toBe(1);
    const { url, init } = fake.calls[0]!;
    expect(url).toBe(`https://${GEMINI_DEV_DEFAULT_HOST}/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe(FAKE_KEY);
    expect(url).not.toContain('key=');
    // 无 [DONE] 哨兵：流以连接关闭结束，分片耗尽即终。每帧带 usageMetadata，逐帧产出 usage 分片。
    expect(chunks).toEqual([
      { kind: 'text', delta: 'Hello' },
      {
        kind: 'usage',
        usage: { promptTokens: 12, candidatesTokens: 6, thoughtsTokens: null, cachedTokens: null, totalTokens: 18 },
        usageMissing: false,
      },
      { kind: 'text', delta: ' there' },
      { kind: 'finish', finishReason: 'stop' },
      {
        kind: 'usage',
        usage: { promptTokens: 12, candidatesTokens: 15, thoughtsTokens: null, cachedTokens: null, totalTokens: 27 },
        usageMissing: false,
      },
    ]);
  });

  it('maps 2xx non-SSE stream responses to provider_error without touching the body', async () => {
    const fake = new FakeFetch(async () => jsonResponse(200, { candidates: [] }));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    try {
      await collect(provider.stream(makeReq(), makeCtx()));
      expect.unreachable('stream should have thrown');
    } catch (error) {
      expectProviderError(error, 'provider_error', 200);
    }
    expect(fake.callCount).toBe(1);
  });

  it('converges mid-stream error frames to provider_error', async () => {
    const sseText = `data: {"error":{"code":500,"message":"backend exploded","status":"INTERNAL"}}\n\n`;
    const fake = new FakeFetch(async () => sseResponse(sseText));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    try {
      await collect(provider.stream(makeReq(), makeCtx()));
      expect.unreachable('stream should have thrown');
    } catch (error) {
      const paygError = expectProviderError(error, 'provider_error');
      // 上游错误帧文本不外泄。
      expect(paygError.message).not.toContain('backend exploded');
    }
  });
});

describe('GeminiDevProvider — error mapping (task 2.5, exactly one fetch)', () => {
  const cases: { status: number; fixture: string; resultClass: PaygProviderError['resultClass']; bodyFragment: string }[] = [
    { status: 400, fixture: 'error-400.json', resultClass: 'invalid_request', bodyFragment: 'INVALID_ARGUMENT' },
    { status: 401, fixture: 'error-403.json', resultClass: 'provider_auth_error', bodyFragment: 'PERMISSION_DENIED' },
    { status: 403, fixture: 'error-403.json', resultClass: 'provider_auth_error', bodyFragment: 'PERMISSION_DENIED' },
    { status: 429, fixture: 'error-429.json', resultClass: 'provider_rate_limited', bodyFragment: 'RESOURCE_EXHAUSTED' },
    { status: 500, fixture: 'error-5xx.json', resultClass: 'provider_error', bodyFragment: 'INTERNAL' },
    { status: 503, fixture: 'error-5xx.json', resultClass: 'provider_error', bodyFragment: 'INTERNAL' },
  ];

  for (const testCase of cases) {
    it(`maps http ${testCase.status} to ${testCase.resultClass} with a sanitized message and one fetch`, async () => {
      const fake = new FakeFetch(async () => jsonResponse(testCase.status, errorFixture(testCase.fixture)));
      const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });

      const error = await provider.generate(makeReq(), makeCtx()).then(
        () => expect.unreachable('generate should have thrown'),
        (caught: unknown) => caught,
      );
      const paygError = expectProviderError(error, testCase.resultClass, testCase.status);

      // message 只含状态码与分类，绝不上游 body 片段、URL、key。
      expect(paygError.message).toBe(`gemini dev api error: http ${testCase.status} (${testCase.resultClass})`);
      expect(paygError.message).not.toContain(testCase.bodyFragment);
      expect(paygError.message).not.toContain(FAKE_KEY);
      expect(paygError.message).not.toContain('https://');
      // detail 只携带净化的 error.message 字段。
      expect(paygError.detail).toBeDefined();
      expect(paygError.detail).not.toContain(testCase.bodyFragment);
      // 单次纪律：失败也绝无第二次 fetch。
      expect(fake.callCount).toBe(1);
    });
  }

  it('keeps the 429 detail limited to the upstream error.message field', async () => {
    const fake = new FakeFetch(async () => jsonResponse(429, errorFixture('error-429.json')));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const error = await provider.generate(makeReq(), makeCtx()).catch((caught: unknown) => caught) as PaygProviderError;
    expect(error.detail).toBe('Resource has been exhausted (e.g. check quota).');
    // 原始 body 片段不进 message 也不进 detail。
    expect(JSON.stringify({ message: error.message, detail: error.detail })).not.toContain('{"error"');
  });
});

describe('GeminiDevProvider — detail sanitization', () => {
  it('scrubs key-shaped fragments from the upstream error.message before carrying them', async () => {
    // key 形态字符串全部用 'AIzaFAKE...' 占位（仓库红线：无真实 AIza 值）。
    const body = {
      error: {
        code: 400,
        message:
          'caller key AIzaFAKE0000000000000000000000000000000 in https://x.invalid/?key=AIzaFAKE1111111111111111111111111111111 with Bearer abc.def.ghi and ya29.a0AfH6SMBfakefakefake',
        status: 'INVALID_ARGUMENT',
      },
    };
    const fake = new FakeFetch(async () => jsonResponse(400, body));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const error = await provider.generate(makeReq(), makeCtx()).catch((caught: unknown) => caught) as PaygProviderError;
    expect(error.detail).toContain('[REDACTED]');
    expect(error.detail).not.toContain('AIzaFAKE');
    expect(error.detail).not.toContain('Bearer abc');
    expect(error.detail).not.toContain('ya29.a0');
  });

  it('truncates long upstream messages after scrubbing', async () => {
    const body = { error: { code: 500, message: 'x'.repeat(5_000), status: 'INTERNAL' } };
    const fake = new FakeFetch(async () => jsonResponse(500, body));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const error = await provider.generate(makeReq(), makeCtx()).catch((caught: unknown) => caught) as PaygProviderError;
    expect(error.detail).toBeDefined();
    expect(error.detail?.endsWith('…[truncated]')).toBe(true);
    expect(error.detail?.length).toBeLessThanOrEqual(220);
  });

  it('carries no detail for non-JSON bodies or bodies without error.message', async () => {
    for (const body of ['plain gateway error', JSON.stringify({ error: { code: 403 } }), JSON.stringify({ other: true })]) {
      const fake = new FakeFetch(async () => new Response(body, { status: 403 }));
      const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
      const error = await provider.generate(makeReq(), makeCtx()).catch((caught: unknown) => caught) as PaygProviderError;
      expect(error.resultClass).toBe('provider_auth_error');
      expect(error.detail).toBeUndefined();
      expect(fake.callCount).toBe(1);
    }
  });
});

describe('GeminiDevProvider — timeout and network failures', () => {
  it('maps fetch rejections with AbortError to provider_timeout', async () => {
    const fake = new FakeFetch(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const error = await provider.generate(makeReq(), makeCtx()).catch((caught: unknown) => caught);
    expectProviderError(error, 'provider_timeout');
    expect(fake.callCount).toBe(1);
  });

  it('maps connection failures to provider_error without leaking the URL', async () => {
    const fake = new FakeFetch(async () => {
      throw new TypeError('connect ECONNREFUSED 10.0.0.9:443');
    });
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const error = await provider.generate(makeReq(), makeCtx()).catch((caught: unknown) => caught);
    const paygError = expectProviderError(error, 'provider_error');
    expect(paygError.message).not.toContain('ECONNREFUSED');
    expect(paygError.message).not.toContain('https://');
    expect(fake.callCount).toBe(1);
  });

  it('maps a caller abort mid-flight to provider_timeout (one fetch, no retry)', async () => {
    const controller = new AbortController();
    const fake = new FakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
        }),
    );
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const pending = provider.generate(makeReq(), makeCtx({ signal: controller.signal }));
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    const error = await pending.catch((caught: unknown) => caught);
    expectProviderError(error, 'provider_timeout');
    expect(fake.callCount).toBe(1);
  });

  it('never fetches when the context signal is already aborted at entry', async () => {
    const fake = new FakeFetch(async () => jsonResponse(200, errorFixture('text-completion.json')));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const controller = new AbortController();
    controller.abort();
    const error = await provider.generate(makeReq(), makeCtx({ signal: controller.signal })).catch((caught: unknown) => caught);
    expectProviderError(error, 'provider_timeout');
    expect(fake.callCount).toBe(0);
  });

  it('maps a mid-stream abort to provider_timeout', async () => {
    const controller = new AbortController();
    // 手写挂起流：首帧已产出后，等 ctx.signal abort 再 error，模拟上游在取消时刻中断。
    const fake = new FakeFetch(async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(new TextEncoder().encode('data: {"candidates":[{"content":{"parts":[{"text":"par"}]}}]}'));
            controller.signal.addEventListener('abort', () => streamController.error(new DOMException('aborted', 'AbortError')), { once: true });
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    );
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const pending = collect(provider.stream(makeReq(), makeCtx({ signal: controller.signal })));
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    const error = await pending.catch((caught: unknown) => caught);
    expectProviderError(error, 'provider_timeout');
    expect(fake.callCount).toBe(1);
  });

  it('maps stream http failures through the same bounded classes with one fetch', async () => {
    const fake = new FakeFetch(async () => jsonResponse(429, errorFixture('error-429.json')));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const error = await collect(provider.stream(makeReq(), makeCtx())).then(
      () => expect.unreachable('stream should have thrown'),
      (caught: unknown) => caught,
    );
    expectProviderError(error, 'provider_rate_limited', 429);
    expect(fake.callCount).toBe(1);
  });

  it('maps a malformed JSON 2xx generate body to provider_error', async () => {
    const fake = new FakeFetch(async () => new Response('not json at all', { status: 200, headers: { 'content-type': 'application/json' } }));
    const provider = new GeminiDevProvider({ apiKey: FAKE_KEY, fetchImpl: fake.impl });
    const error = await provider.generate(makeReq(), makeCtx()).catch((caught: unknown) => caught);
    expectProviderError(error, 'provider_error', 200);
    expect(fake.callCount).toBe(1);
  });
});
