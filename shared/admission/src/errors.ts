/**
 * 平台统一错误类型。
 *
 * `code` 是对外稳定错误码（caller-access spec 定义），`statusCode` 是 HTTP 状态，
 * `type` 是 OpenAI 兼容 error 对象的粗分类，取值沿用现有原型约定：
 * 4xx 为 `invalid_request_error`，5xx 为 `service_error`。
 *
 * 本文件是运行时正本（自 services/seat-router/src/errors.ts 逐字迁入）；
 * seat-router 同名文件保留注册表字面量，供 shared/contracts 文本测试与
 * 本包 sync-with-seat-router.test.ts 钉住实现一致性。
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

export const STATUS_BY_CODE: Record<AppErrorCode, number> = {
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
export const RETRYABLE_CODES: ReadonlySet<AppErrorCode> = new Set<AppErrorCode>([
  'caller_rpm_limit_exceeded',
  'caller_concurrency_limit_exceeded',
  'admission_store_unavailable',
  'model_dispatch_unavailable',
]);

/** 保守的默认重试间隔（秒）。调用方应按真实窗口余量显式传入覆盖值。 */
export const DEFAULT_RETRY_AFTER_SECONDS = 5;

export interface AppErrorInit {
  /** 稳定错误码。注册表之外的码（如后续管理 API 的 409）允许传入，但必须显式给 statusCode。 */
  code: AppErrorCode | (string & {});
  /** 覆盖注册表给出的 HTTP 状态。 */
  statusCode?: number;
  /** 覆盖按状态推导的 OpenAI 兼容 type。 */
  type?: string;
  /** 覆盖默认 Retry-After（秒）。 */
  retryAfter?: number;
  /** 原始错误，仅用于服务端排障，不会进入响应体。 */
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly type: string;
  readonly retryAfter?: number;

  constructor(message: string, init: AppErrorInit) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'AppError';
    this.code = init.code;
    // 只认自有属性：原型链上的 toString/constructor 不是错误码，不能被 `in` 误判命中。
    const knownStatus = Object.hasOwn(STATUS_BY_CODE, init.code)
      ? STATUS_BY_CODE[init.code as AppErrorCode]
      : undefined;
    this.statusCode = init.statusCode ?? knownStatus ?? 500;
    this.type = init.type ?? (this.statusCode < 500 ? 'invalid_request_error' : 'service_error');
    // 注册表外的带外码拿不到 RETRYABLE_CODES 的默认值：按生效状态补同样的保守兜底（429/503）。
    const statusDefaultRetryAfter =
      this.statusCode === 429 || this.statusCode === 503 ? DEFAULT_RETRY_AFTER_SECONDS : undefined;
    this.retryAfter =
      init.retryAfter ??
      (RETRYABLE_CODES.has(init.code as AppErrorCode) ? DEFAULT_RETRY_AFTER_SECONDS : statusDefaultRetryAfter);
  }
}
