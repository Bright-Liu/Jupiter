/**
 * 上游客户端、凭证头与错误分类单元测试（Task 4 Step 1 / Step 4）。
 *
 * 断言口径来自 task-4-brief.md 与裁决：
 * - buildUpstreamUrl 在 global 与区域两种 location 下产出完整 URL；
 * - buildUpstreamHeaders 只含 Authorization、X-Goog-User-Project、Content-Type 三个键；
 * - bearerToken 为 null 时快速失败（errorClass=credential_missing），不发无凭证请求；
 * - 非 2xx 抛 UpstreamStatusError，httpStatus 等上游状态，429/5xx 可重试，
 *   detail 中响应体的 Bearer 令牌已脱敏；
 * - fetch 抛 AbortError 时按外部 signal 是否 aborted 区分取消与超时，不包装成 5xx；
 * - sseEvents 按行扫描 data: 前缀（CRLF 容错），非 data 行与空行跳过，[DONE] 原样产出。
 */
import { describe, expect, it } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import { AdapterError } from '../../src/errors.js';
import {
  StaticTokenCredentialProvider,
  type CredentialProvider,
} from '../../src/upstream/credentials.js';
import {
  UpstreamBodyError,
  UpstreamStatusError,
  buildUpstreamHeaders,
  buildUpstreamUrl,
  callStreamAssist,
  type FetchLike,
  type UpstreamResponse,
} from '../../src/upstream/client.js';

/** 测试用配置：标识符全部用非缺省值，防止实现把占位符硬编码成缺省值。 */
function testConfig(overrides?: Partial<AdapterConfig>): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: {},
    bearerToken: 'fake-bearer-token',
    ...overrides,
  };
}

/** 固定令牌凭证 provider，token 来自 config.bearerToken（与装配层一致）。 */
function tokenProvider(config: AdapterConfig): CredentialProvider {
  return new StaticTokenCredentialProvider(config.bearerToken);
}

/** 构造带字符串 body 的 fake Response（非 2xx 与简单 2xx 用）。 */
function textResponse(body: string, status: number, contentType = 'text/event-stream'): Response {
  return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

/** 构造 body 为 ReadableStream 的 fake Response，chunks 逐段下发。 */
function streamResponse(
  chunks: string[],
  status = 200,
  contentType = 'text/event-stream',
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

/** 收集 sseEvents 产出的全部 data 值。 */
async function collectDataEvents(resp: UpstreamResponse): Promise<string[]> {
  const data: string[] = [];
  for await (const event of resp.sseEvents()) {
    data.push(event.data);
  }
  return data;
}

describe('buildUpstreamUrl', () => {
  it('GE_LOCATION=global：host 不带区域前缀，完整 URL 逐字匹配', () => {
    const url = buildUpstreamUrl(testConfig());

    expect(url).toBe(
      'https://discoveryengine.googleapis.com/v1/projects/proj-1/locations/global'
        + '/collections/default_collection/engines/app-1/assistants/assist-1:streamAssist?alt=sse',
    );
  });

  it('GE_LOCATION=us：host 带区域前缀，path 中的 location 同步替换', () => {
    const url = buildUpstreamUrl(testConfig({ location: 'us' }));

    expect(url).toBe(
      'https://us-discoveryengine.googleapis.com/v1/projects/proj-1/locations/us'
        + '/collections/default_collection/engines/app-1/assistants/assist-1:streamAssist?alt=sse',
    );
  });
});

describe('buildUpstreamHeaders', () => {
  it('三个请求头的精确值：Bearer 令牌、计费项目、JSON 内容类型', async () => {
    const headers = await buildUpstreamHeaders(tokenProvider(testConfig()), testConfig());

    expect(headers['Authorization']).toBe('Bearer fake-bearer-token');
    expect(headers['X-Goog-User-Project']).toBe('proj-1');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('headers 对象不含这三个键之外的任何键', async () => {
    const headers = await buildUpstreamHeaders(tokenProvider(testConfig()), testConfig());

    expect(Object.keys(headers).sort()).toEqual(
      ['Authorization', 'Content-Type', 'X-Goog-User-Project'],
    );
  });

  it('bearerToken 为 null 时快速失败：不发无凭证请求', async () => {
    const provider = new StaticTokenCredentialProvider(null);

    await expect(buildUpstreamHeaders(provider, testConfig())).rejects.toMatchObject({
      kind: 'upstream_unavailable',
      errorClass: 'credential_missing',
      retryable: false,
      httpStatus: 503,
    });
  });

  it('getBearerToken 返回构造时传入的令牌', async () => {
    const provider = new StaticTokenCredentialProvider('direct-token');

    await expect(provider.getBearerToken()).resolves.toBe('direct-token');
  });
});

describe('callStreamAssist 请求构造', () => {
  it('POST 到 buildUpstreamUrl，带三个凭证头、JSON body 与合并后的 signal', async () => {
    const config = testConfig();
    const captured: { input: string; init?: RequestInit }[] = [];
    const fetchImpl: FetchLike = async (input, init) => {
      captured.push({ input, init });
      return textResponse('', 200);
    };
    const payload = { query: { text: '你好' } };
    const controller = new AbortController();

    await callStreamAssist({ fetchImpl, provider: tokenProvider(config), config }, payload, controller.signal);

    expect(captured).toHaveLength(1);
    const { input, init } = captured[0] as { input: string; init?: RequestInit };
    expect(input).toBe(buildUpstreamUrl(config));
    expect(init?.method).toBe('POST');
    const headers = init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer fake-bearer-token');
    expect(headers['X-Goog-User-Project']).toBe('proj-1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(init?.body).toBe(JSON.stringify(payload));
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // 外部 signal 未 abort 时合并 signal 也不应处于 aborted 状态。
    expect((init?.signal as AbortSignal).aborted).toBe(false);
  });
});

describe('callStreamAssist 2xx 响应', () => {
  it('返回 status 与 contentType，bodyText 还原完整响应体', async () => {
    const config = testConfig();
    const fetchImpl: FetchLike = async () =>
      streamResponse(['data: hello\n\n'], 200, 'text/event-stream');

    const resp = await callStreamAssist(
      { fetchImpl, provider: tokenProvider(config), config },
      {},
      new AbortController().signal,
    );

    expect(resp.status).toBe(200);
    expect(resp.contentType).toBe('text/event-stream');
    await expect(resp.bodyText()).resolves.toBe('data: hello\n\n');
  });

  it('sseEvents 产出 data 行内容，跳过非 data 行与空行，[DONE] 原样产出', async () => {
    const config = testConfig();
    const body = [
      'event: reply',
      'data: {"answer":1}',
      '',
      ': keep-alive comment',
      '   data:    缩进与尾随空白   ',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const fetchImpl: FetchLike = async () => streamResponse([body]);

    const resp = await callStreamAssist(
      { fetchImpl, provider: tokenProvider(config), config },
      {},
      new AbortController().signal,
    );

    await expect(collectDataEvents(resp)).resolves.toEqual([
      '{"answer":1}',
      '缩进与尾随空白',
      '[DONE]',
    ]);
  });

  it('CRLF 行结尾容错：\r 不进入产出内容', async () => {
    const config = testConfig();
    const fetchImpl: FetchLike = async () => streamResponse(['data: one\r\ndata: two\r\n\r\n']);

    const resp = await callStreamAssist(
      { fetchImpl, provider: tokenProvider(config), config },
      {},
      new AbortController().signal,
    );

    await expect(collectDataEvents(resp)).resolves.toEqual(['one', 'two']);
  });

  it('data 行跨 chunk 断裂时按行缓冲拼接，流末尾无换行的残余行也产出', async () => {
    const config = testConfig();
    // 第一段在一行中间截断，最后一段不以换行结尾。
    const fetchImpl: FetchLike = async () => streamResponse(['data: {"a"', ':1}\ndata: tail']);

    const resp = await callStreamAssist(
      { fetchImpl, provider: tokenProvider(config), config },
      {},
      new AbortController().signal,
    );

    await expect(collectDataEvents(resp)).resolves.toEqual(['{"a":1}', 'tail']);
  });
});

describe('callStreamAssist 非 2xx 错误分类', () => {
  /** 断言抛出 UpstreamStatusError 并回传错误对象。 */
  async function statusErrorOf(status: number, body = ''): Promise<UpstreamStatusError> {
    const config = testConfig();
    const fetchImpl: FetchLike = async () => textResponse(body, status, 'application/json');
    try {
      await callStreamAssist(
        { fetchImpl, provider: tokenProvider(config), config },
        {},
        new AbortController().signal,
      );
    } catch (err) {
      expect(err).toBeInstanceOf(UpstreamStatusError);
      expect(err).toBeInstanceOf(AdapterError);
      return err as UpstreamStatusError;
    }
    throw new Error('预期 callStreamAssist 抛出 UpstreamStatusError，但未抛出');
  }

  it('401/403/500：httpStatus 与 upstreamStatus 记上游状态，kind=upstream_status', async () => {
    for (const status of [401, 403, 500]) {
      const err = await statusErrorOf(status, 'denied');

      expect(err.kind).toBe('upstream_status');
      expect(err.httpStatus).toBe(status);
      expect(err.upstreamStatus).toBe(status);
    }
    const unauthorized = await statusErrorOf(401);
    expect(unauthorized.retryable).toBe(false);
    const forbidden = await statusErrorOf(403);
    expect(forbidden.retryable).toBe(false);
    const serverError = await statusErrorOf(500);
    expect(serverError.retryable).toBe(true);
  });

  it('429：retryable=true，errorClass 拼接上游状态', async () => {
    const err = await statusErrorOf(429, 'rate limited');

    expect(err.retryable).toBe(true);
    expect(err.errorClass).toBe('upstream_status_429');
  });

  it('未记录的 4xx：upstreamStatus 保留原始值，httpStatus 回退 502', async () => {
    const err = await statusErrorOf(404, 'not found');

    expect(err.upstreamStatus).toBe(404);
    expect(err.httpStatus).toBe(502);
    expect(err.retryable).toBe(false);
  });

  it('detail 取响应体前 200 字符，不因长响应体放大', async () => {
    const err = await statusErrorOf(500, 'a'.repeat(500));

    expect(err.detail).toBe('a'.repeat(200));
    expect(err.detail?.length).toBe(200);
  });

  it('detail 先脱敏：响应体中的 Bearer 令牌替换为 [REDACTED]', async () => {
    const err = await statusErrorOf(401, 'invalid token: Authorization Bearer super-secret-123');

    expect(err.detail).not.toContain('super-secret-123');
    expect(err.detail).toContain('[REDACTED]');
    // message 与 detail 同源，也不含令牌原文。
    expect(err.message).not.toContain('super-secret-123');
  });

  it('detail 先脱敏后截断：凭据跨越 200 字符边界时不漏出残段（终审必修 1）', async () => {
    // 195 字符前缀后紧跟 Bearer 令牌，令牌占 0-based 195-224，恰好跨越
    // 200 字符截断边界；若先截断后脱敏，"Bearer" 会被切在边界内使正则失配。
    const body = 'x'.repeat(195) + 'Bearer ya29.fake-example-token' + 'y'.repeat(30);
    expect(body.length).toBeGreaterThanOrEqual(220);

    const err = await statusErrorOf(500, body);

    expect(err.kind).toBe('upstream_status');
    expect(err.upstreamStatus).toBe(500);
    // 令牌任何片段不得进入 detail（断言不含 fake-example 子串即可覆盖）。
    expect(err.detail).not.toContain('fake-example');
    expect(err.detail).not.toContain('ya29');
    // 截断契约不因顺序调整而放大：detail 仍限前 200 字符。
    expect(err.detail?.length).toBe(200);
  });

  it('非 2xx 错误响应体读取失败：仍抛 UpstreamStatusError，不漏出原始读流异常', async () => {
    const config = testConfig();
    const encoder = new TextEncoder();
    const brokenBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('partial error body'));
        controller.error(new Error('body stream broken'));
      },
    });
    const fetchImpl: FetchLike = async () =>
      new Response(brokenBody, { status: 500, headers: { 'Content-Type': 'text/plain' } });

    await expect(
      callStreamAssist(
        { fetchImpl, provider: tokenProvider(config), config },
        {},
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      kind: 'upstream_status',
      httpStatus: 500,
      upstreamStatus: 500,
    });
  });
});

describe('callStreamAssist 取消与超时', () => {
  it('外部 signal 取消（fetch 抛 AbortError 且 signal.aborted=true）：errorClass=upstream_cancelled', async () => {
    const config = testConfig();
    const controller = new AbortController();
    const fetchImpl: FetchLike = async () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    };

    await expect(
      callStreamAssist(
        { fetchImpl, provider: tokenProvider(config), config },
        {},
        controller.signal,
      ),
    ).rejects.toMatchObject({
      kind: 'upstream_unavailable',
      errorClass: 'upstream_cancelled',
      retryable: true,
    });
  });

  it('超时（fetch 抛 AbortError 且外部 signal 未 aborted）：errorClass=upstream_timeout', async () => {
    const config = testConfig();
    const fetchImpl: FetchLike = async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    };

    await expect(
      callStreamAssist(
        { fetchImpl, provider: tokenProvider(config), config },
        {},
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      kind: 'upstream_unavailable',
      errorClass: 'upstream_timeout',
      retryable: true,
    });
  });

  it('AbortSignal.timeout 实际抛 TimeoutError：同样归入 upstream_timeout', async () => {
    const config = testConfig();
    const fetchImpl: FetchLike = async () => {
      throw new DOMException('Signal timed out.', 'TimeoutError');
    };

    await expect(
      callStreamAssist(
        { fetchImpl, provider: tokenProvider(config), config },
        {},
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      kind: 'upstream_unavailable',
      errorClass: 'upstream_timeout',
      retryable: true,
    });
  });

  it('非 abort 的网络故障：kind=upstream_unavailable 且可重试，不漏出原始异常', async () => {
    const config = testConfig();
    const fetchImpl: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };

    await expect(
      callStreamAssist(
        { fetchImpl, provider: tokenProvider(config), config },
        {},
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      kind: 'upstream_unavailable',
      errorClass: 'upstream_unavailable',
      retryable: true,
    });
  });

  it('读流中途外部取消：归入 upstream_cancelled，不算 upstream_body', async () => {
    const config = testConfig();
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode('data: first\n'));
      },
      pull() {
        // 模拟调用方断开：外部 signal 触发后读流以 AbortError 失败。
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      },
    });
    const fetchImpl: FetchLike = async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

    const resp = await callStreamAssist(
      { fetchImpl, provider: tokenProvider(config), config },
      {},
      controller.signal,
    );

    const iterator = resp.sseEvents();
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { data: 'first' },
    });
    await expect(iterator.next()).rejects.toMatchObject({
      kind: 'upstream_unavailable',
      errorClass: 'upstream_cancelled',
      retryable: true,
    });
  });
});

describe('UpstreamBodyError', () => {
  it('2xx 响应体读流失败：bodyText 抛 UpstreamBodyError（kind=upstream_body）', async () => {
    const config = testConfig();
    const encoder = new TextEncoder();
    const brokenBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: partial\n'));
        controller.error(new Error('stream broken mid-flight'));
      },
    });
    const fetchImpl: FetchLike = async () =>
      new Response(brokenBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

    const resp = await callStreamAssist(
      { fetchImpl, provider: tokenProvider(config), config },
      {},
      new AbortController().signal,
    );

    await expect(resp.bodyText()).rejects.toBeInstanceOf(UpstreamBodyError);
    await expect(resp.bodyText()).rejects.toMatchObject({
      kind: 'upstream_body',
      httpStatus: 502,
      retryable: false,
    });
  });

  it('sseEvents 读流失败同样归入 UpstreamBodyError，detail 先脱敏', async () => {
    const config = testConfig();
    const encoder = new TextEncoder();
    // pull 里断流：保证首个 chunk 先被消费再报错，错误 detail 才带有部分响应体。
    const brokenBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: token Bearer leak-me-please\n'));
      },
      pull(controller) {
        controller.enqueue(encoder.encode('data: second\n'));
        controller.error(new Error('stream broken'));
      },
    });
    const fetchImpl: FetchLike = async () =>
      new Response(brokenBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

    const resp = await callStreamAssist(
      { fetchImpl, provider: tokenProvider(config), config },
      {},
      new AbortController().signal,
    );

    const iterator = resp.sseEvents();
    // 首个 data 事件正常产出，随后读流才失败。
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { data: 'token Bearer leak-me-please' },
    });
    const err = await iterator.next().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UpstreamBodyError);
    const bodyErr = err as UpstreamBodyError;
    expect(bodyErr.kind).toBe('upstream_body');
    expect(bodyErr.detail).not.toContain('leak-me-please');
    expect(bodyErr.detail).toContain('[REDACTED]');
  });
});
