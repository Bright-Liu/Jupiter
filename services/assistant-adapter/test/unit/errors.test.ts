/**
 * AdapterError 单元测试（Task 2 Step 1）。
 *
 * 断言口径来自 task-2-brief.md：
 * - upstream_status 把上游 401/403/429/5xx 记入 httpStatus 字段（供指标与台账）；
 * - 对外响应体统一映射 502，draft 码不出现在对外响应；
 * - detail 先过 redactText，message 不含敏感原文。
 */
import { describe, expect, it } from 'vitest';

import { AdapterError, httpStatusFor, responseStatusFor, toErrorBody } from '../../src/errors.js';

describe('AdapterError 构造', () => {
  it('upstream_status 429：httpStatus 记 429 且 retryable=true', () => {
    const err = new AdapterError({ kind: 'upstream_status', upstreamStatus: 429 });

    expect(err.httpStatus).toBe(429);
    expect(err.retryable).toBe(true);
    // errorClass 拼接上游状态码，供台账 error_class 字段使用。
    expect(err.errorClass).toBe('upstream_status_429');
  });

  it('upstream_status 401/403：retryable=false，errorClass 记入上游状态', () => {
    for (const status of [401, 403]) {
      const err = new AdapterError({ kind: 'upstream_status', upstreamStatus: status });

      expect(err.httpStatus).toBe(status);
      expect(err.retryable).toBe(false);
      expect(err.errorClass).toBe(`upstream_status_${status}`);
    }
  });

  it('upstream_status 5xx：httpStatus 记上游状态且 retryable=true', () => {
    const err = new AdapterError({ kind: 'upstream_status', upstreamStatus: 503 });

    expect(err.httpStatus).toBe(503);
    expect(err.retryable).toBe(true);
    expect(err.errorClass).toBe('upstream_status_503');
  });

  it('upstream_status 未提供状态或状态不在记录清单时回退 502', () => {
    const withoutStatus = new AdapterError({ kind: 'upstream_status' });

    expect(withoutStatus.httpStatus).toBe(502);
    expect(withoutStatus.retryable).toBe(false);
    expect(withoutStatus.errorClass).toBe('upstream_status');

    const unexpectedStatus = new AdapterError({ kind: 'upstream_status', upstreamStatus: 200 });

    expect(unexpectedStatus.httpStatus).toBe(502);
    expect(unexpectedStatus.errorClass).toBe('upstream_status');
  });

  it('upstream_body 的 httpStatus=502', () => {
    const err = new AdapterError({ kind: 'upstream_body' });

    expect(err.httpStatus).toBe(502);
    expect(err.errorClass).toBe('upstream_body');
  });

  it('upstream_unavailable 的 httpStatus=503 且 retryable=true', () => {
    const err = new AdapterError({ kind: 'upstream_unavailable' });

    expect(err.httpStatus).toBe(503);
    expect(err.retryable).toBe(true);
    expect(err.errorClass).toBe('upstream_unavailable');
  });

  it('identity_unavailable 的 httpStatus=503', () => {
    const err = new AdapterError({ kind: 'identity_unavailable' });

    expect(err.httpStatus).toBe(503);
    expect(err.errorClass).toBe('identity_unavailable');
  });

  it('invalid_request 的 httpStatus=400', () => {
    const err = new AdapterError({ kind: 'invalid_request' });

    expect(err.httpStatus).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.errorClass).toBe('invalid_request');
  });

  it('internal 的 httpStatus=500', () => {
    const err = new AdapterError({ kind: 'internal' });

    expect(err.httpStatus).toBe(500);
    expect(err.retryable).toBe(false);
    expect(err.errorClass).toBe('internal');
  });

  it('detail 先过 redactText 再落库：Bearer 令牌不出现在 detail 与 message', () => {
    const err = new AdapterError({
      kind: 'internal',
      detail: 'upstream rejected Authorization: Bearer abc123',
    });

    expect(err.detail).not.toContain('abc123');
    expect(err.detail).toContain('[REDACTED]');
    expect(err.message).not.toContain('abc123');
    expect(err.message).toContain('[REDACTED]');
  });

  it('未传 detail 时 detail 为 undefined，message 使用缺省文案', () => {
    const err = new AdapterError({ kind: 'internal' });

    expect(err.detail).toBeUndefined();
    expect(err.message.length).toBeGreaterThan(0);
  });

  it('message 不含内部错误类名 AdapterError', () => {
    const err = new AdapterError({ kind: 'internal', detail: 'boom' });

    expect(err.message).not.toContain('AdapterError');
  });
});

describe('httpStatusFor', () => {
  it('非 upstream_status 的 kind 按brief映射表返回', () => {
    expect(httpStatusFor('upstream_body')).toBe(502);
    expect(httpStatusFor('upstream_unavailable')).toBe(503);
    expect(httpStatusFor('identity_unavailable')).toBe(503);
    expect(httpStatusFor('invalid_request')).toBe(400);
    expect(httpStatusFor('internal')).toBe(500);
  });

  it('upstream_status 记录 401/403/429/5xx，其余回退 502', () => {
    expect(httpStatusFor('upstream_status', 401)).toBe(401);
    expect(httpStatusFor('upstream_status', 403)).toBe(403);
    expect(httpStatusFor('upstream_status', 429)).toBe(429);
    expect(httpStatusFor('upstream_status', 500)).toBe(500);
    expect(httpStatusFor('upstream_status', 200)).toBe(502);
    expect(httpStatusFor('upstream_status')).toBe(502);
  });
});

describe('toErrorBody', () => {
  it('identity_unavailable 的对外 code 是 internal_error（draft 码不出现在对外响应）', () => {
    const err = new AdapterError({ kind: 'identity_unavailable' });
    const body = toErrorBody(err);

    expect(body.error.code).toBe('internal_error');
    expect(body.error.message.length).toBeGreaterThan(0);
  });

  it('本阶段所有 kind 的对外 code 恒为 internal_error', () => {
    const kinds = [
      'upstream_status',
      'upstream_body',
      'upstream_unavailable',
      'identity_unavailable',
      'invalid_request',
      'internal',
    ] as const;

    for (const kind of kinds) {
      const body = toErrorBody(new AdapterError({ kind }));
      expect(body.error.code).toBe('internal_error');
    }
  });

  it('受控例外 model_not_allowed：对外码即为契约码，type 与 seat-router 准入拒绝同形（tasks 4.2）', () => {
    const err = new AdapterError({ kind: 'model_not_allowed', detail: 'model_not_allowed: gpt-4o' });
    const body = toErrorBody(err);

    expect(body.error.code).toBe('model_not_allowed');
    // 同码同状态同 type：403 + invalid_request_error（AppError 按状态推导的 4xx 粗分类）。
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.message).toBe('model_not_allowed: gpt-4o');
    expect(responseStatusFor(err)).toBe(403);
  });

  it('对外 message 不含内部错误类名，携带脱敏后的 detail', () => {
    const err = new AdapterError({
      kind: 'internal',
      detail: 'Authorization: Bearer abc123 rejected',
    });
    const body = toErrorBody(err);

    expect(body.error.message).not.toContain('AdapterError');
    expect(body.error.message).not.toContain('abc123');
    expect(body.error.message).toContain('[REDACTED]');
  });

  it('传入 requestId 时输出 request_id 字段', () => {
    const err = new AdapterError({ kind: 'internal', detail: 'boom', requestId: 'req-1' });
    const body = toErrorBody(err);

    expect(body.error.request_id).toBe('req-1');
  });

  it('未传 requestId 时不输出 request_id 字段', () => {
    const body = toErrorBody(new AdapterError({ kind: 'internal' }));

    expect('request_id' in body.error).toBe(false);
  });
});

describe('responseStatusFor', () => {
  it('upstream_status 对外统一映射 502，不透传上游状态', () => {
    const err = new AdapterError({ kind: 'upstream_status', upstreamStatus: 429 });

    // httpStatus 字段保留上游状态供指标与台账，对外状态固定 502。
    expect(err.httpStatus).toBe(429);
    expect(responseStatusFor(err)).toBe(502);
  });

  it('其余 kind 的对外状态与 httpStatusFor 映射一致', () => {
    expect(responseStatusFor(new AdapterError({ kind: 'upstream_body' }))).toBe(502);
    expect(responseStatusFor(new AdapterError({ kind: 'upstream_unavailable' }))).toBe(503);
    expect(responseStatusFor(new AdapterError({ kind: 'identity_unavailable' }))).toBe(503);
    expect(responseStatusFor(new AdapterError({ kind: 'invalid_request' }))).toBe(400);
    expect(responseStatusFor(new AdapterError({ kind: 'model_not_allowed' }))).toBe(403);
    expect(responseStatusFor(new AdapterError({ kind: 'internal' }))).toBe(500);
  });
});

describe('outboundCode 显式对外码（add-multimodal-image-input tasks 3.2/3.4）', () => {
  it('合法非 draft 码被接受并输出到错误体（400 invalid_request_error 形态）', () => {
    const err = new AdapterError({
      kind: 'invalid_request',
      detail: 'content part #1: image input is not supported on this channel',
      outboundCode: 'image_input_unsupported',
    });
    expect(err.outboundCode).toBe('image_input_unsupported');
    const body = toErrorBody(err);
    expect(body.error.code).toBe('image_input_unsupported');
    expect(body.error.type).toBe('invalid_request_error');
    expect(responseStatusFor(err)).toBe(400);
  });

  it('draft 码与未登记码在构造期即拒绝', () => {
    expect(
      () =>
        new AdapterError({
          kind: 'invalid_request',
          outboundCode: 'daily_quota_exhausted', // draft 码
        }),
    ).toThrow();
    expect(
      () =>
        new AdapterError({
          kind: 'invalid_request',
          outboundCode: 'not_a_registered_code',
        }),
    ).toThrow();
  });

  it('缺省 outboundCode 保持既有映射（internal_error）', () => {
    const body = toErrorBody(new AdapterError({ kind: 'invalid_request' }));
    expect(body.error.code).toBe('internal_error');
  });
});
