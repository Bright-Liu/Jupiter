import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { AppError } from '../../src/errors.js';
import type { AppErrorCode } from '../../src/errors.js';

/** 规格（caller-access spec）定义的错误码 → HTTP 状态。 */
const EXPECTED_STATUS_BY_CODE: Readonly<Record<AppErrorCode, number>> = {
  caller_api_key_required: 401,
  caller_api_key_invalid: 401,
  caller_disabled: 403,
  model_not_allowed: 403,
  source_ip_not_allowed: 403,
  caller_rpm_limit_exceeded: 429,
  caller_concurrency_limit_exceeded: 429,
  admission_store_unavailable: 503,
  model_dispatch_not_implemented: 501,
  model_dispatch_unavailable: 503,
  model_dispatch_upstream_error: 502,
  model_dispatch_timeout: 504,
  internal_error: 500,
};

/** 规格要求这些拒绝必须携带 Retry-After（秒级正整数）。 */
const CODES_REQUIRING_RETRY_AFTER: ReadonlySet<AppErrorCode> = new Set([
  'caller_rpm_limit_exceeded',
  'caller_concurrency_limit_exceeded',
  'admission_store_unavailable',
] satisfies AppErrorCode[]);

const LEGAL_REQUEST_ID = 'unit-test-correlation-id-1';

async function injectThrowingRoute(url: string, headers: Record<string, string> = {}) {
  const app = buildApp();
  app.get('/throw-app-error', async () => {
    throw new AppError('missing bearer token', { code: 'caller_api_key_required' });
  });
  app.get('/throw-rpm-limit', async () => {
    throw new AppError('rpm exceeded', { code: 'caller_rpm_limit_exceeded', retryAfter: 30 });
  });
  app.get('/throw-admission-unavailable', async () => {
    throw new AppError('admission store down', { code: 'admission_store_unavailable' });
  });
  app.get('/throw-unexpected', async () => {
    throw new Error('boom: secret detail that must never leak');
  });
  try {
    return await app.inject({ method: 'GET', url, headers });
  } finally {
    await app.close();
  }
}

describe('AppError', () => {
  for (const [code, expectedStatus] of Object.entries(EXPECTED_STATUS_BY_CODE)) {
    it(`maps ${code} to ${expectedStatus}`, () => {
      const error = new AppError(`message for ${code}`, { code });

      expect(error).toBeInstanceOf(AppError);
      expect(error).toBeInstanceOf(Error);
      expect(error.code).toBe(code);
      expect(error.statusCode).toBe(expectedStatus);
      expect(error.type.length).toBeGreaterThan(0);
    });
  }

  for (const code of CODES_REQUIRING_RETRY_AFTER) {
    it(`gives ${code} a positive integer default retryAfter`, () => {
      const error = new AppError(`message for ${code}`, { code });

      expect(error.retryAfter).toBeDefined();
      expect(Number.isInteger(error.retryAfter)).toBe(true);
      expect(error.retryAfter).toBeGreaterThan(0);
    });
  }

  it('keeps an explicit retryAfter override', () => {
    const error = new AppError('rpm exceeded', {
      code: 'caller_rpm_limit_exceeded',
      retryAfter: 30,
    });

    expect(error.retryAfter).toBe(30);
  });

  it('supports out-of-band statuses such as 409 for future admin errors', () => {
    const error = new AppError('caller_id conflict', {
      code: 'caller_id_conflict',
      statusCode: 409,
    });

    expect(error.statusCode).toBe(409);
    expect(error.retryAfter).toBeUndefined();
  });
});

describe('Fastify error handler', () => {
  it('returns the AppError status with the unified error body and echoed request id', async () => {
    const response = await injectThrowingRoute('/throw-app-error', {
      'x-request-id': LEGAL_REQUEST_ID,
    });

    expect(response.statusCode).toBe(401);
    const body = response.json();
    expect(body.error.code).toBe('caller_api_key_required');
    expect(body.error.message).toBe('missing bearer token');
    expect(body.error.type.length).toBeGreaterThan(0);
    expect(body.error.request_id).toBe(LEGAL_REQUEST_ID);
    expect(response.headers['x-request-id']).toBe(LEGAL_REQUEST_ID);
    expect(response.headers['x-oneapi-request-id']).toBe(LEGAL_REQUEST_ID);
  });

  it('emits Retry-After on 429 rpm rejections', async () => {
    const response = await injectThrowingRoute('/throw-rpm-limit');

    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe('30');
    expect(response.json().error.code).toBe('caller_rpm_limit_exceeded');
  });

  it('emits Retry-After on 503 admission store failures', async () => {
    const response = await injectThrowingRoute('/throw-admission-unavailable');

    expect(response.statusCode).toBe(503);
    expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    expect(response.json().error.code).toBe('admission_store_unavailable');
  });

  it('maps unexpected errors to 500 internal_error without leaking internals', async () => {
    const response = await injectThrowingRoute('/throw-unexpected', {
      'x-request-id': LEGAL_REQUEST_ID,
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(500);
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).not.toContain('boom');
    expect(body.error.message).not.toContain('secret');
    expect(serialized).not.toContain('stack');
    expect(serialized).not.toContain('secret detail');
    expect(body.error.request_id).toBe(LEGAL_REQUEST_ID);
    expect(response.headers['x-request-id']).toBe(LEGAL_REQUEST_ID);
    expect(response.headers['x-oneapi-request-id']).toBe(LEGAL_REQUEST_ID);
  });
});

describe('AppError 错误码注册表', () => {
  it('注册表查找只认自有属性：原型链上的 toString/constructor 不被误当错误码', () => {
    for (const poisoned of ['toString', 'constructor']) {
      const error = new AppError('poisoned', { code: poisoned });
      expect(error.statusCode, poisoned).toBe(500);
      expect(error.type, poisoned).toBe('service_error');
    }
  });

  it('带外错误码按生效状态码补 Retry-After 默认值：429 与 503 有兜底，其他状态没有', () => {
    const throttled = new AppError('throttled', { code: 'custom_throttle', statusCode: 429 });
    expect(throttled.retryAfter).toBeGreaterThan(0);

    const unavailable = new AppError('unavailable', { code: 'custom_unavailable', statusCode: 503 });
    expect(unavailable.retryAfter).toBeGreaterThan(0);

    const plain = new AppError('plain', { code: 'custom_bad_request', statusCode: 400 });
    expect(plain.retryAfter).toBeUndefined();
  });
});
