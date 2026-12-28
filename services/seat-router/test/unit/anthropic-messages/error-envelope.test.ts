import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { AppError } from '../../../src/errors.js';
import { correlationHook } from '../../../src/correlation.js';
import {
  anthropicErrorHandler,
  resolveAnthropicError,
} from '../../../src/routes/anthropic-errors.js';

/**
 * Anthropic 错误信封映射快照（add-anthropic-messages-api tasks.md 1.3，design D8）：
 * 表驱动覆盖 D8 每个内部码一例，断言状态码、Anthropic type 与 Retry-After 透传；
 * inject 层断言信封体不含平台 code/request_id/堆栈/cause，三关联头齐备同值。
 */

/** D8 表每行的期望值（内部码 → 状态、type、是否要求 Retry-After）。 */
const MAPPING_TABLE: readonly {
  code: string;
  statusCode?: number;
  expectedStatus: number;
  expectedType: string;
  retryAfter: boolean;
  message?: string;
}[] = [
  { code: 'caller_api_key_required', expectedStatus: 401, expectedType: 'authentication_error', retryAfter: false },
  { code: 'caller_api_key_invalid', expectedStatus: 401, expectedType: 'authentication_error', retryAfter: false },
  { code: 'caller_disabled', expectedStatus: 403, expectedType: 'permission_error', retryAfter: false },
  { code: 'model_not_allowed', expectedStatus: 403, expectedType: 'permission_error', retryAfter: false },
  { code: 'source_ip_not_allowed', expectedStatus: 403, expectedType: 'permission_error', retryAfter: false },
  {
    code: 'invalid_request',
    statusCode: 400,
    expectedStatus: 400,
    expectedType: 'invalid_request_error',
    retryAfter: false,
    message: 'messages must be a non-empty array',
  },
  { code: 'unsupported_content', expectedStatus: 400, expectedType: 'invalid_request_error', retryAfter: false },
  { code: 'caller_rpm_limit_exceeded', expectedStatus: 429, expectedType: 'rate_limit_error', retryAfter: true },
  {
    code: 'caller_concurrency_limit_exceeded',
    expectedStatus: 429,
    expectedType: 'rate_limit_error',
    retryAfter: true,
  },
  { code: 'admission_store_unavailable', expectedStatus: 503, expectedType: 'overloaded_error', retryAfter: true },
  { code: 'model_dispatch_unavailable', expectedStatus: 503, expectedType: 'overloaded_error', retryAfter: true },
  { code: 'model_dispatch_not_implemented', expectedStatus: 501, expectedType: 'api_error', retryAfter: false },
  { code: 'model_dispatch_upstream_error', expectedStatus: 502, expectedType: 'api_error', retryAfter: false },
  { code: 'model_dispatch_timeout', expectedStatus: 504, expectedType: 'api_error', retryAfter: false },
  { code: 'internal_error', expectedStatus: 500, expectedType: 'api_error', retryAfter: false },
];

/** 按内部码构造 AppError（带外码显式给 statusCode，与生产抛法一致）。 */
function errorFor(row: (typeof MAPPING_TABLE)[number]): AppError {
  return new AppError(row.message ?? `${row.code} message`, {
    code: row.code,
    ...(row.statusCode !== undefined ? { statusCode: row.statusCode } : {}),
  });
}

describe('resolveAnthropicError（D8 映射表）', () => {
  it('maps every internal code to its Anthropic type and status', () => {
    for (const row of MAPPING_TABLE) {
      const resolved = resolveAnthropicError(errorFor(row));
      expect(resolved.statusCode, row.code).toBe(row.expectedStatus);
      expect(resolved.type, row.code).toBe(row.expectedType);
      if (row.retryAfter) {
        expect(resolved.retryAfter, row.code).toBeDefined();
      } else {
        expect(resolved.retryAfter, row.code).toBeUndefined();
      }
    }
  });

  it('passes through an explicit Retry-After override', () => {
    const error = new AppError('rate limited', {
      code: 'caller_rpm_limit_exceeded',
      retryAfter: 42,
    });
    expect(resolveAnthropicError(error).retryAfter).toBe(42);
  });

  it('renders unclassified internal_error with a generic message', () => {
    const resolved = resolveAnthropicError(new AppError('secret detail', { code: 'internal_error' }));
    expect(resolved).toEqual({ statusCode: 500, type: 'api_error', message: 'internal server error' });
  });

  it('maps framework 4xx to invalid_request_error and unknown errors to 500 api_error', () => {
    expect(resolveAnthropicError({ statusCode: 404 })).toEqual({
      statusCode: 404,
      type: 'invalid_request_error',
      message: 'route not found',
    });
    expect(resolveAnthropicError({ statusCode: 415 })).toEqual({
      statusCode: 415,
      type: 'invalid_request_error',
      message: 'invalid request',
    });
    expect(resolveAnthropicError(new Error('boom'))).toEqual({
      statusCode: 500,
      type: 'api_error',
      message: 'internal server error',
    });
  });

  it('falls back by status for codes outside the table', () => {
    const clientError = new AppError('bad input', { code: 'out_of_band_future_code', statusCode: 400 });
    expect(resolveAnthropicError(clientError).type).toBe('invalid_request_error');
    const serverError = new AppError('weird', { code: 'out_of_band_server_code', statusCode: 503 });
    const resolved = resolveAnthropicError(serverError);
    expect(resolved.type).toBe('api_error');
    expect(resolved.statusCode).toBe(503);
  });
});

/** 构建挂了关联钩子与 Anthropic 作用域错误处理器的最小应用，路由抛指定错误。 */
function buildThrowingApp(error: unknown): FastifyInstance {
  const app = Fastify();
  app.addHook('onRequest', correlationHook);
  app.setErrorHandler(anthropicErrorHandler);
  app.post('/v1/messages', async () => {
    throw error;
  });
  return app;
}

describe('anthropicErrorHandler（信封渲染 inject）', () => {
  it('renders the Anthropic envelope without platform code, request_id, stack or cause, with three correlation headers', async () => {
    const error = new AppError('model dispatch upstream error', {
      code: 'model_dispatch_upstream_error',
      cause: new Error('sensitive internal cause'),
    });
    const app = buildThrowingApp(error);
    const response = await app.inject({ method: 'POST', url: '/v1/messages' });

    expect(response.statusCode).toBe(502);
    const body = response.json();
    expect(body).toEqual({
      type: 'error',
      error: { type: 'api_error', message: 'model dispatch upstream error' },
    });
    // 信封体键集合锁死：没有平台 code、request_id、stack、cause（value 上相等已保证，键集合再钉一层）。
    expect(Object.keys(body)).toEqual(['type', 'error']);
    expect(Object.keys(body.error)).toEqual(['type', 'message']);

    const correlationId = response.headers['x-request-id'];
    expect(correlationId).toBeDefined();
    expect(response.headers['x-oneapi-request-id']).toBe(correlationId);
    expect(response.headers['request-id']).toBe(correlationId);
    expect(correlationId).toMatch(/^req_/);
  });

  it('keeps the Retry-After header on 429/503 mappings', async () => {
    for (const code of ['caller_rpm_limit_exceeded', 'model_dispatch_unavailable'] as const) {
      const app = buildThrowingApp(new AppError(`${code} message`, { code }));
      const response = await app.inject({ method: 'POST', url: '/v1/messages' });
      expect(response.headers['retry-after'], code).toBeDefined();
      expect(Number(response.headers['retry-after']), code).not.toBeNaN();
    }
  });

  it('renders unclassified thrown errors as 500 api_error with the generic message', async () => {
    const app = buildThrowingApp(new Error('stack trace with secrets'));
    const response = await app.inject({ method: 'POST', url: '/v1/messages' });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      type: 'error',
      error: { type: 'api_error', message: 'internal server error' },
    });
  });
});
