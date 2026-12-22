// Task 2 Step 5：错误映射的失败测试（简报 Step 5）。
// 简报称第四类为 unknown，breaker 实际类型名是 'other'——同一语义（未分类），测试按实际类型断言。
// 纪律（tasks.md 1.2）：错误码只用 contracts 可用集合或 POC 本地类，draft 码一律禁用。
import { describe, expect, test } from 'vitest';
import { AVAILABLE_ERROR_CODES } from '@jupiter/contracts';
import { BreakerError, classifyUpstreamRejection } from '../../src/breaker.ts';
import { isMappedCodeAllowed, mapUpstreamError, POC_LOCAL_ERROR_CODES } from '../../src/errors.ts';

/** 每类一条代表性上游拒绝消息（与 POC breaker 测试同源）。 */
const CLASS_MESSAGES: ReadonlyArray<{ expected: 'rate_limit' | 'tos_violation' | 'auth' | 'other'; message: string }> = [
  { expected: 'rate_limit', message: 'RESOURCE_EXHAUSTED (code 429): quota exceeded for project' },
  { expected: 'tos_violation', message: 'TOS_VIOLATION (code 403): terms of service triggered' },
  { expected: 'auth', message: 'UNAUTHENTICATED: invalid credential' },
  { expected: 'other', message: 'upstream child process crashed unexpectedly' },
];

const ALLOWED_CODES: ReadonlySet<string> = new Set([...AVAILABLE_ERROR_CODES, ...POC_LOCAL_ERROR_CODES]);
const DRAFT_CODES: readonly string[] = ['daily_quota_exhausted', 'identity_unavailable', 'channel_frozen_by_tos'];

describe('mapUpstreamError', () => {
  test('四类上游拒绝分别映射：rate_limit 502 可重试、tos 502 不可重试、auth 502、unknown(other) 500 internal_error', () => {
    for (const { expected, message } of CLASS_MESSAGES) {
      expect(classifyUpstreamRejection(message), message).toBe(expected);
      const mapped = mapUpstreamError(new Error(message));
      expect(mapped.upstreamClass, message).toBe(expected);
      expect(mapped.httpStatus, message).toBe(expected === 'other' ? 500 : 502);
      if (expected === 'rate_limit') expect(mapped.retryable, message).toBe(true);
      if (expected === 'tos_violation') expect(mapped.retryable, message).toBe(false);
      if (expected === 'other') {
        expect(mapped.code, message).toBe('internal_error');
        expect(mapped.retryable, message).toBe(false);
      }
    }
    // auth 类：502、凭据问题重试无意义 → 不可重试
    const auth = mapUpstreamError(new Error('UNAUTHENTICATED: invalid credential'));
    expect(auth.httpStatus).toBe(502);
    expect(auth.retryable).toBe(false);
  });

  test('code 永远落在 AVAILABLE_ERROR_CODES ∪ POC 本地类集合内', () => {
    for (const { message } of CLASS_MESSAGES) {
      const mapped = mapUpstreamError(new Error(message));
      expect(ALLOWED_CODES.has(mapped.code), `${message} -> ${mapped.code}`).toBe(true);
    }
    // 本地熔断两态同样落在集合内
    expect(ALLOWED_CODES.has(mapUpstreamError(new BreakerError('channel_frozen')).code)).toBe(true);
    expect(ALLOWED_CODES.has(mapUpstreamError(new BreakerError('identity_cooldown', 1000)).code)).toBe(true);
  });

  test('BreakerError 保持 POC 断言语义：503 + 本地码；cooldown 可重试、frozen 不可重试', () => {
    const frozen = mapUpstreamError(new BreakerError('channel_frozen'));
    expect(frozen.httpStatus).toBe(503);
    expect(frozen.code).toBe('channel_frozen');
    expect(frozen.retryable).toBe(false);
    const cooldown = mapUpstreamError(new BreakerError('identity_cooldown', 42_000));
    expect(cooldown.httpStatus).toBe(503);
    expect(cooldown.code).toBe('identity_cooldown');
    expect(cooldown.retryable).toBe(true);
    expect(cooldown.upstreamClass).toBe('identity_cooldown');
  });

  test('draft 码永远不会出现在映射结果里', () => {
    for (const { message } of CLASS_MESSAGES) {
      expect(DRAFT_CODES).not.toContain(mapUpstreamError(new Error(message)).code);
    }
    expect(DRAFT_CODES).not.toContain(mapUpstreamError(new BreakerError('channel_frozen')).code);
  });

  test('补充：字符串输入与 Error 输入同语义；isMappedCodeAllowed 判定与集合一致', () => {
    expect(mapUpstreamError('RESOURCE_EXHAUSTED (code 429): quota').upstreamClass).toBe('rate_limit');
    expect(isMappedCodeAllowed('internal_error')).toBe(true);
    expect(isMappedCodeAllowed('upstream_error')).toBe(true);
    expect(isMappedCodeAllowed('channel_frozen')).toBe(true);
    expect(isMappedCodeAllowed('identity_unavailable')).toBe(false);
    expect(isMappedCodeAllowed('not_even_a_code')).toBe(false);
  });
});
