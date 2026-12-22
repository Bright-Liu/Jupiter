/**
 * agy-shell 错误映射（tasks.md 1.2）：把上游拒绝与本地熔断态统一映射为
 * { httpStatus, code, retryable, upstreamClass }，供 HTTP 层与台账 errorClass 使用。
 *
 * 纪律（tasks.md 1.2 / contracts error-codes.ts）：错误码只允许
 * - contracts 的 AVAILABLE_ERROR_CODES（非 draft）；
 * - POC 本地类（identity_cooldown / channel_frozen / upstream_error），
 *   其中 channel_frozen 语义保持 POC 断言：TOS 冻结后 503 + channel_frozen。
 * draft 码（identity_unavailable、channel_frozen_by_tos、daily_quota_exhausted）禁用。
 */
import { AVAILABLE_ERROR_CODES } from '@jupiter/contracts';
import { BreakerError, classifyUpstreamRejection } from './breaker.js';

/** POC 已在线上使用的本地错误码（contracts 目录未登记，本服务过渡期沿用）。 */
export const POC_LOCAL_ERROR_CODES: readonly string[] = [
  'identity_cooldown',
  'channel_frozen',
  'upstream_error',
];

/** 判断一个错误码是否允许出现在本服务的错误响应中。 */
export function isMappedCodeAllowed(code: string): boolean {
  return POC_LOCAL_ERROR_CODES.includes(code) || AVAILABLE_ERROR_CODES.includes(code);
}

/** mapUpstreamError 的返回形状（简报接口定义）。 */
export interface MappedUpstreamError {
  httpStatus: number;
  code: string;
  retryable: boolean;
  /** 上游拒绝分类：rate_limit / tos_violation / auth / other（简报称 unknown）；本地熔断两态原样返回。 */
  upstreamClass: string;
}

/**
 * 错误 → HTTP 语义映射：
 * - BreakerError（本地熔断）优先：503 + kind 码，cooldown 可重试、frozen 不可重试；
 * - rate_limit：502 + upstream_error，可重试（上游配额类，退避后重试有意义）；
 * - tos_violation：502 + upstream_error，不可重试（条款类，需要人工介入）；
 * - auth：502 + upstream_error，不可重试（凭据问题，重试无意义）；
 * - other（简报称 unknown）：500 + internal_error（contracts 非 draft 码），不可重试。
 */
export function mapUpstreamError(err: unknown): MappedUpstreamError {
  if (err instanceof BreakerError) {
    return {
      httpStatus: 503,
      code: err.kind,
      retryable: err.kind === 'identity_cooldown',
      upstreamClass: err.kind,
    };
  }
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  const kind = classifyUpstreamRejection(message);
  if (kind === 'other') {
    return { httpStatus: 500, code: 'internal_error', retryable: false, upstreamClass: 'other' };
  }
  return {
    httpStatus: 502,
    code: 'upstream_error',
    // 仅 rate_limit 可重试：tos_violation 与 auth 重试都无意义。
    retryable: kind === 'rate_limit',
    upstreamClass: kind,
  };
}
