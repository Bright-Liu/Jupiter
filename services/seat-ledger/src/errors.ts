/**
 * seat-ledger admin API 的服务局部错误类型。
 *
 * 形态对齐 services/seat-router/src/errors.ts（AppError：code/statusCode），但错误码
 * 是本服务 admin API 的局部码，不占用 contracts 的平台准入码。错误响应体统一为
 * `{ error: { message, code, request_id } }`，由 app.ts 的错误处理器渲染。
 */

/** 本服务 admin API 的稳定错误码。 */
export type AdminErrorCode =
  | 'admin_auth_required'
  | 'admin_role_denied'
  | 'invalid_page_size'
  | 'invalid_parameter'
  | 'not_found'
  | 'internal_error';

const STATUS_BY_CODE: Record<AdminErrorCode, number> = {
  admin_auth_required: 401,
  admin_role_denied: 403,
  invalid_page_size: 400,
  invalid_parameter: 400,
  not_found: 404,
  internal_error: 500,
};

export interface AppErrorInit {
  /** 稳定错误码；注册表之外的码必须显式给 statusCode。 */
  code: AdminErrorCode | (string & {});
  /** 覆盖注册表给出的 HTTP 状态。 */
  statusCode?: number;
  /** 原始错误，仅用于服务端排障，不会进入响应体。 */
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, init: AppErrorInit) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'AppError';
    this.code = init.code;
    const knownStatus =
      init.code in STATUS_BY_CODE ? STATUS_BY_CODE[init.code as AdminErrorCode] : undefined;
    this.statusCode = init.statusCode ?? knownStatus ?? 500;
  }
}
