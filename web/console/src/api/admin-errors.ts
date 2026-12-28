import { findErrorCodeEntry } from '@jupiter/contracts';

/**
 * 管理 API 的错误类型与提示语义（spec「接入方页接线」：错误提示 MUST 使用
 * contracts 错误码目录的语义）。
 *
 * 管理 API 的错误码分两处登记，提示文案也按这两处取：
 * - 平台层码：在 contracts 的错误码目录内，提示直接取目录条目的 description；
 * - 管理面带外码：seat-router errors.ts 注册表之外的码，不在目录内，
 *   语义以 shared/contracts/openapi/admin-api.yaml 的响应 description 为准，
 *   由下面的本地文案表承载，并与契约文档做一致性测试。
 */
export class AdminTokenRequiredError extends Error {
  constructor() {
    super('尚未输入管理 token');
    this.name = 'AdminTokenRequiredError';
  }
}

/** 管理 API 返回的错误响应：HTTP 状态、稳定错误码、关联 ID 与服务端原始消息。 */
export class AdminApiError extends Error {
  constructor(
    readonly status: number,
    /** 契约错误对象里的 code；错误体不是契约对象时为 null。 */
    readonly code: string | null,
    /** 关联 ID（correlation_id）：与响应头 X-Request-Id 同值，用于反查服务端日志。 */
    readonly requestId: string | null,
    /** 服务端原始消息。只对校验类错误回显，其余错误不回显。 */
    readonly serverMessage: string,
  ) {
    super(serverMessage || `管理 API 请求失败（HTTP ${status}${code !== null ? `，${code}` : ''}）`);
    this.name = 'AdminApiError';
  }
}

/** 请求没能到达管理 API：网络不通、跨域被拦或服务未启动。 */
export class AdminNetworkError extends Error {
  constructor(cause: unknown) {
    super('无法连接管理 API', { cause });
    this.name = 'AdminNetworkError';
  }
}

/**
 * 请求超时（complete-console-operations task 3.1）：服务端在 timeoutMs 内未响应。
 * 继承 AdminNetworkError 的会话语义——超时不属于凭证被拒或越权，
 * MUST NOT 清除 token 或降级角色；文案在 describeAdminError 单独给出。
 */
export class AdminRequestTimeoutError extends AdminNetworkError {
  constructor(readonly timeoutMs: number) {
    super(new DOMException('request timeout', 'TimeoutError'));
    this.name = 'AdminRequestTimeoutError';
  }
}

/** 管理 API 的响应形态与 admin-api.yaml 不符。 */
export class AdminProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminProtocolError';
  }
}

/** 接入方已创建成功，但随后的 key 签发失败。调用方需提示管理员补发。 */
export class CallerCreatedKeyFailedError extends Error {
  constructor(
    readonly callerId: string,
    readonly cause: unknown,
  ) {
    super(`接入方 ${callerId} 已创建，但 key 未生成`);
    this.name = 'CallerCreatedKeyFailedError';
  }
}

/** 管理面带外码文案。键集合与 admin-api.yaml 的 x-error-codes 逐条比对，见 admin-errors.test.ts。 */
export const ADMIN_PLANE_ERROR_TEXT: Readonly<Record<string, string>> = {
  admin_unauthorized: '管理凭证缺失或无效，请重新输入 token',
  admin_forbidden: '当前凭证是 ops 只读角色，无权执行写操作',
  invalid_request_body: '请求体不是合法的 JSON 对象',
  invalid_audit_query: '审计查询参数非法',
  invalid_caller_input: '接入方字段缺失、类型错误或取值非法',
  invalid_key_input: 'key 的过期时刻非法或不在未来',
  caller_not_found: '接入方不存在',
  caller_conflict: 'caller_id 已存在，请换一个',
  caller_delete_not_allowed: '不支持物理删除，请改用停用',
  key_not_found: 'key 不存在、不属于该接入方或已吊销',

  // 调度/容量面错误码（complete-console-operations task 2.3.2）：码值取自
  // seat-router 服务源码（scheduling-routes.ts / capacity-routes.ts），OpenAPI
  // 回填归后端 change（tasks 1.6）。
  invalid_scheduling_query: '调度状态/事件查询参数非法',
  invalid_policy_params: '调度策略字段非法或取值不符',
  invalid_capacity_query: '容量事件查询参数非法',
  invalid_capacity_params: '容量配置参数非法（含 auto 模式 E4/E7 未校准被拒）',
  drain_not_found: '排空任务不存在',
  invalid_breaker_scope: '熔断 scope 非法（只接受 pool 与 channel:channel2）',
  // PAYG 管理面（add-payg-fallback-guard O1 五端点；控制台 PAYG 页归 add-admin-console）。
  payg_secret_rejected: '请求体携带密钥类字段被拒绝，凭据只允许走 Secret 通道配置',
  invalid_payg_confirm: '启用 PAYG 兜底缺少 confirmEnable:true 二次确认',
  payg_settings_conflict: 'PAYG 配置被并发修改（version 冲突），请刷新后重试',
  payg_policy_invalid: 'fallback policy 字段缺失、类型错误或取值非法',
  payg_policy_not_found: 'fallback policy 不存在',
  payg_policy_conflict: 'policy_id 已存在，请换一个',
  invalid_kill_switch_request: 'kill-switch 请求缺少非空说明文字（≤200 字符）',
  invalid_payg_budget_query: '预算查询参数非法（policy_id 形态不符或 period 不是 day/month）',
};

/**
 * 平台框架层带外码。请求不是合法 JSON、Content-Type 不符或路由不存在时，
 * 由 seat-router 的统一错误处理器给出；它不在 x-error-codes 内，只在文档正文说明。
 */
export const FRAMEWORK_ERROR_TEXT: Readonly<Record<string, string>> = {
  invalid_request: '请求格式、Content-Type 或接口路径不符',
};

/** 回显服务端原始消息的错误码：只有这些码的消息写明了具体哪个字段不合法。 */
const SERVER_MESSAGE_CODES: ReadonlySet<string> = new Set([
  'invalid_caller_input',
  'invalid_key_input',
  'invalid_request_body',
  'invalid_audit_query',
  'invalid_request',

  // 调度/容量面的校验类错误消息写明了具体拒绝原因（如 auto 的 E4/E7 说明、
  // active_target 越上限的上限名），与审计类同口径回显。
  'invalid_scheduling_query',
  'invalid_policy_params',
  'invalid_capacity_query',
  'invalid_capacity_params',
  'invalid_payg_confirm',
  'invalid_kill_switch_request',
  'invalid_payg_budget_query',
  'payg_policy_invalid',
]);

export function isAdminApiError(error: unknown): error is AdminApiError {
  return error instanceof AdminApiError;
}

/** 把一次失败翻译成给管理员看的提示：错误码语义、可选的服务端原因、关联 ID。 */
export function describeAdminError(error: unknown): string {
  if (error instanceof AdminTokenRequiredError) return '尚未输入管理 token';
  if (error instanceof AdminRequestTimeoutError) {
    return `请求超时（${Math.round(error.timeoutMs / 1000)} 秒），请检查网络或稍后重试`;
  }
  if (error instanceof AdminNetworkError) return '无法连接管理 API，请检查网络或服务是否已启动';
  if (error instanceof AdminProtocolError) return `管理 API 的响应与契约不符：${error.message}`;
  if (!(error instanceof AdminApiError)) {
    return error instanceof Error ? error.message : '未知错误';
  }

  let base: string;
  if (error.code === null) {
    base = `管理 API 返回了 HTTP ${error.status}，响应里没有契约定义的错误对象`;
  } else {
    const semantic =
      ADMIN_PLANE_ERROR_TEXT[error.code] ??
      FRAMEWORK_ERROR_TEXT[error.code] ??
      findErrorCodeEntry(error.code)?.description;
    base =
      semantic !== undefined
        ? `${semantic}（${error.code}）`
        : `管理 API 拒绝了请求（HTTP ${error.status}，错误码 ${error.code} 未登记）`;
    if (error.serverMessage.length > 0 && SERVER_MESSAGE_CODES.has(error.code)) {
      base += `：${error.serverMessage}`;
    }
  }
  return error.requestId !== null ? `${base} · 关联 ID ${error.requestId}` : base;
}
