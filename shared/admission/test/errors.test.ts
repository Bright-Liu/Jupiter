import { describe, expect, it } from 'vitest';

import { AppError } from '@jupiter/admission';
import type { AppErrorCode } from '@jupiter/admission';

/**
 * AppError 运行时行为（自 seat-router test/unit/errors.test.ts 的纯逻辑用例迁入；
 * Fastify 错误处理器集成用例仍留在 seat-router，由其 9 文件 176 用例回归兜底）。
 */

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
  payg_budget_exceeded: 503,
  internal_error: 500,
};

/** 规格要求这些拒绝必须携带 Retry-After（秒级正整数）。 */
const CODES_REQUIRING_RETRY_AFTER: ReadonlySet<AppErrorCode> = new Set([
  'caller_rpm_limit_exceeded',
  'caller_concurrency_limit_exceeded',
  'admission_store_unavailable',
  'model_dispatch_unavailable',
] satisfies AppErrorCode[]);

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

  it('preserves the original error as cause when provided', () => {
    const original = new Error('downstream boom');
    const error = new AppError('wrapped', { code: 'internal_error', cause: original });

    expect((error as { cause?: unknown }).cause).toBe(original);
  });
});
