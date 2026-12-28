/**
 * 平台统一错误类型。
 *
 * `code` 是对外稳定错误码（caller-access spec 定义），`statusCode` 是 HTTP 状态，
 * `type` 是 OpenAI 兼容 error 对象的粗分类，取值沿用现有原型约定：
 * 4xx 为 `invalid_request_error`，5xx 为 `service_error`。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/errors.ts）；
 * 本文件保留错误码注册表字面量，供 shared/contracts 文本测试与
 * 共享包 sync-with-seat-router.test.ts 钉住实现一致性。
 */

/** caller-access spec 与错误处理器已定义的稳定错误码。 */
export type AppErrorCode =
  | 'caller_api_key_required'
  | 'caller_api_key_invalid'
  | 'caller_disabled'
  | 'model_not_allowed'
  | 'source_ip_not_allowed'
  | 'caller_rpm_limit_exceeded'
  | 'caller_concurrency_limit_exceeded'
  | 'admission_store_unavailable'
  | 'model_dispatch_not_implemented'
  | 'model_dispatch_unavailable'
  | 'model_dispatch_upstream_error'
  | 'model_dispatch_timeout'
  | 'payg_budget_exceeded'
  | 'unsupported_content'
  | 'image_input_unsupported'
  | 'internal_error';

const STATUS_BY_CODE: Record<AppErrorCode, number> = {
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
  unsupported_content: 400,
  image_input_unsupported: 400,
  internal_error: 500,
};

/** 规格要求这些拒绝必须携带秒级 Retry-After；未显式给值时用保守默认值兜底。 */
const RETRYABLE_CODES: ReadonlySet<AppErrorCode> = new Set<AppErrorCode>([
  'caller_rpm_limit_exceeded',
  'caller_concurrency_limit_exceeded',
  'admission_store_unavailable',
  'model_dispatch_unavailable',
]);

/** 保守的默认重试间隔（秒）。调用方应按真实窗口余量显式传入覆盖值。 */
const DEFAULT_RETRY_AFTER_SECONDS = 5;

export type { AppErrorInit } from '@jupiter/admission';

/**
 * 平台统一错误：直接 re-export 共享包运行时正本（与 correlationHook 等 shim 同法）。
 *
 * 说明：brief 原定「export class AppError extends SharedAppError {}」空子类，但
 * seat-router 现有运行时（auth/caller-auth.ts 等的 `error instanceof AppError` 重抛分类）
 * 与 source-ip.test.ts 的 7 处 instanceof 断言都依赖类同一性；空子类会把共享包抛出的
 * 403 source_ip_not_allowed 误分类成 503。改为纯 re-export 后 instanceof 语义与抽取前
 * 完全一致，行为零变化。
 */
export { AppError } from '@jupiter/admission';
