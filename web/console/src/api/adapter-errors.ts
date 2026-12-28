import { findErrorCodeEntry } from '@jupiter/contracts';

import {
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminRequestTimeoutError,
  AdminTokenRequiredError,
} from './admin-errors.js';
import type { PlaneRules } from './transport.js';

/**
 * assistant-adapter 面的错误提示语义（task 4.3）。
 *
 * adapter 的对外错误码全部落在 contracts 错误码目录（caller_api_key_required、
 * caller_api_key_invalid、internal_error 等，见 shared/contracts/src/error-codes.ts），
 * 提示以 findErrorCodeEntry 的 description 为兜底；下面的本地文案表只覆盖
 * 控制台语境下需要更具体说法的码（如提示重新输入 caller key）。
 *
 * adapter 面没有只读降级语义：403 是接入方被停用或来源/模型被拒，不是
 * 「凭证有效但权限不足可降级只读」，因此 readOnlyDemoted 恒 false。
 */

/** adapter 面本地文案。键是 contracts 目录内的码，语义与目录条目一致、说法更贴控制台。 */
export const ADAPTER_ERROR_TEXT: Readonly<Record<string, string>> = {
  caller_api_key_required: '尚未输入 adapter caller key，请在下方输入',
  caller_api_key_invalid: 'adapter caller key 无效、已吊销或已过期，请重新输入',
  caller_disabled: '该 caller key 所属接入方已被停用',
  source_ip_not_allowed: '控制台来源地址不在该接入方的白名单网段内',
  admission_store_unavailable: 'adapter 准入共享存储不可用，稍后重试',
};

/** 把一次失败翻译成给管理员看的提示：错误码语义、可选的服务端原因、关联 ID。 */
export function describeAdapterError(error: unknown): string {
  if (error instanceof AdminTokenRequiredError) return '尚未输入 adapter caller key';
  if (error instanceof AdminRequestTimeoutError) {
    return `assistant-adapter 请求超时（${Math.round(error.timeoutMs / 1000)} 秒），请检查网络或稍后重试`;
  }
  if (error instanceof AdminNetworkError) return '无法连接 assistant-adapter，请检查网络或服务是否已部署';
  if (error instanceof AdminProtocolError) return `assistant-adapter 的响应与预期不符：${error.message}`;
  if (!(error instanceof AdminApiError)) {
    return error instanceof Error ? error.message : '未知错误';
  }

  let base: string;
  if (error.code === null) {
    base = `assistant-adapter 返回了 HTTP ${error.status}，响应里没有契约定义的错误对象`;
  } else {
    const semantic = ADAPTER_ERROR_TEXT[error.code] ?? findErrorCodeEntry(error.code)?.description;
    base =
      semantic !== undefined
        ? `${semantic}（${error.code}）`
        : `assistant-adapter 拒绝了请求（HTTP ${error.status}，错误码 ${error.code} 未登记）`;
  }
  return error.requestId !== null ? `${base} · 关联 ID ${error.requestId}` : base;
}

/**
 * adapter 面的错误语义（传输层据此联动会话，码值按 shared/admission errors.ts）：
 * - 任何 401（caller_api_key_required / caller_api_key_invalid）：caller key
 *   被拒，清 adapter 凭证回到重新输入，拒绝原因走 describeAdapterError；
 * - 403/5xx 不降级：adapter 面没有只读视图语义，失败按错误提示呈现。
 */
export const ADAPTER_PLANE_RULES: PlaneRules = {
  authRejected: (e) => e.status === 401,
  readOnlyDemoted: () => false,
  describeError: describeAdapterError,
};
