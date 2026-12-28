import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { AppError } from '../../src/errors.js';
import { ResponsesInvalidRequestError } from '../../src/protocol/responses-normalize.js';
import {
  resolveResponsesError,
  responsesErrorHandler,
} from '../../src/routes/responses-errors.js';

/**
 * Responses 错误信封单测（add-openai-responses-api tasks.md 4.2/4.3，design D8）：
 * type 表（401 authentication_error / 429 rate_limit_error / 其余 4xx invalid_request_error /
 * 5xx service_error）、显式 type 最高优先、param 提取、OpenAI 五字段信封与关联头。
 * shared/admission 全局信封零改动（本文件不触全局处理器）。
 */

describe('resolveResponsesError（design D8 映射表）', () => {
  it('derives authentication_error for 401 admission rejections', () => {
    const resolved = resolveResponsesError(
      new AppError('missing caller API key', { code: 'caller_api_key_required' }),
    );
    expect(resolved.statusCode).toBe(401);
    expect(resolved.type).toBe('authentication_error');
    expect(resolved.param).toBeNull();
  });

  it('derives rate_limit_error for 429 limits and keeps Retry-After', () => {
    const resolved = resolveResponsesError(
      new AppError('rpm limit exceeded', { code: 'caller_rpm_limit_exceeded', retryAfter: 9 }),
    );
    expect(resolved.statusCode).toBe(429);
    expect(resolved.type).toBe('rate_limit_error');
    expect(resolved.retryAfter).toBe(9);
  });

  it('honors an explicit type override (upstream 429 rate_limit_error)', () => {
    const resolved = resolveResponsesError(
      new AppError('model dispatch upstream error', {
        code: 'model_dispatch_upstream_error',
        statusCode: 429,
        type: 'rate_limit_error',
      }),
    );
    expect(resolved.statusCode).toBe(429);
    expect(resolved.type).toBe('rate_limit_error');
    expect(resolved.code).toBe('model_dispatch_upstream_error');
  });

  it('maps validation errors with param and invalid_request_error', () => {
    const resolved = resolveResponsesError(
      new ResponsesInvalidRequestError('store must be a boolean', 'store'),
    );
    expect(resolved.statusCode).toBe(400);
    expect(resolved.type).toBe('invalid_request_error');
    expect(resolved.code).toBe('invalid_request');
    expect(resolved.param).toBe('store');
  });

  it('maps 5xx codes to service_error and generic internal message', () => {
    const withCause = resolveResponsesError(
      new AppError('pg down', { code: 'admission_store_unavailable', cause: new Error('ECONNREFUSED') }),
    );
    expect(withCause.statusCode).toBe(503);
    expect(withCause.type).toBe('service_error');
    expect(withCause.message).toBe('pg down');

    const internal = resolveResponsesError(new AppError('boom', { code: 'internal_error', cause: new Error('x') }));
    expect(internal.statusCode).toBe(500);
    expect(internal.type).toBe('service_error');
    expect(internal.message).toBe('internal server error');
  });

  it('maps framework 4xx (404/bad JSON) and unknown errors safely', () => {
    const notFound = resolveResponsesError({ statusCode: 404 });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.type).toBe('invalid_request_error');
    expect(notFound.code).toBe('invalid_request');
    expect(notFound.message).toBe('route not found');

    const unknown = resolveResponsesError(new Error('mystery'));
    expect(unknown.statusCode).toBe(500);
    expect(unknown.type).toBe('service_error');
    expect(unknown.message).toBe('internal server error');
    expect(unknown.param).toBeNull();
  });
});

describe('responsesErrorHandler（路由作用域信封渲染）', () => {
  /** 构造挂了 Responses 错误处理器 + 固定关联 ID 的最小应用。 */
  async function injectThrowing(payload: () => never): Promise<{ statusCode: number; body: Record<string, unknown>; headers: Record<string, unknown> }> {
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as unknown as { correlationId: string }).correlationId = 'req_test-corr-1';
    });
    app.setErrorHandler(responsesErrorHandler);
    app.post('/boom', async () => payload());
    const response = await app.inject({ method: 'POST', url: '/boom', payload: {} });
    await app.close();
    return {
      statusCode: response.statusCode,
      body: JSON.parse(response.payload) as Record<string, unknown>,
      headers: response.headers,
    };
  }

  it('renders the OpenAI five-field envelope with param and request_id', async () => {
    const result = await injectThrowing(() => {
      throw new ResponsesInvalidRequestError('bad tools', 'tools[0].type');
    });
    expect(result.statusCode).toBe(400);
    expect(result.body).toEqual({
      error: {
        message: 'bad tools',
        type: 'invalid_request_error',
        code: 'invalid_request',
        param: 'tools[0].type',
        request_id: 'req_test-corr-1',
      },
    });
    expect(result.headers['x-request-id']).toBe('req_test-corr-1');
    expect(result.headers['x-oneapi-request-id']).toBe('req_test-corr-1');
  });

  it('renders 401 as authentication_error with param:null and Retry-After only when present', async () => {
    const auth = await injectThrowing(() => {
      throw new AppError('missing caller API key', { code: 'caller_api_key_required' });
    });
    expect(auth.statusCode).toBe(401);
    expect((auth.body.error as Record<string, unknown>).type).toBe('authentication_error');
    expect((auth.body.error as Record<string, unknown>).param).toBeNull();
    expect(auth.headers['retry-after']).toBeUndefined();

    const limited = await injectThrowing(() => {
      throw new AppError('rpm limit exceeded', { code: 'caller_rpm_limit_exceeded', retryAfter: 9 });
    });
    expect(limited.headers['retry-after']).toBe('9');
  });
});
