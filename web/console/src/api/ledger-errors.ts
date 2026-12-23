import { findErrorCodeEntry } from '@jupiter/contracts';

import {
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminTokenRequiredError,
} from './admin-errors.js';
import type { PlaneRules } from './transport.js';

/**
 * 台账 API 的错误提示语义（add-console-ledger-live）。
 *
 * 台账面的错误码是 seat-ledger 服务局部码（services/seat-ledger/src/errors.ts
 * 的 AdminErrorCode），不在 contracts 错误码目录内。语义以该源码为唯一事实
 * 来源，由下面的本地文案表承载，并与源码做一致性测试（ledger-errors.test.ts）。
 */

/** 台账面局部码文案。键集合与 seat-ledger errors.ts 的 AdminErrorCode 逐条比对，见 ledger-errors.test.ts。 */
export const LEDGER_ERROR_TEXT: Readonly<Record<string, string>> = {
  admin_auth_required: '凭证缺失或无效，请重新输入 token',
  admin_role_denied: '当前凭证无权访问该台账接口',
  invalid_page_size: '分页参数非法：page_size 必须在 1 到 100 之间',
  invalid_parameter: '查询参数非法',
  not_found: '查询的对象不存在',
  internal_error: '台账服务内部错误',
};

/** 回显服务端原始消息的错误码：只有这些码的消息写明了具体哪个参数不合法。 */
const SERVER_MESSAGE_CODES: ReadonlySet<string> = new Set(['invalid_page_size', 'invalid_parameter']);

/** 把一次失败翻译成给管理员看的提示：错误码语义、可选的服务端原因、关联 ID。 */
export function describeLedgerError(error: unknown): string {
  if (error instanceof AdminTokenRequiredError) return '尚未输入管理 token';
  if (error instanceof AdminNetworkError) return '无法连接台账 API，请检查网络或服务是否已启动';
  if (error instanceof AdminProtocolError) return `台账 API 的响应与预期不符：${error.message}`;
  if (!(error instanceof AdminApiError)) {
    return error instanceof Error ? error.message : '未知错误';
  }

  let base: string;
  if (error.code === null) {
    base = `台账 API 返回了 HTTP ${error.status}，响应里没有契约定义的错误对象`;
  } else {
    const semantic = LEDGER_ERROR_TEXT[error.code] ?? findErrorCodeEntry(error.code)?.description;
    base =
      semantic !== undefined
        ? `${semantic}（${error.code}）`
        : `台账 API 拒绝了请求（HTTP ${error.status}，错误码 ${error.code} 未登记）`;
    if (error.serverMessage.length > 0 && SERVER_MESSAGE_CODES.has(error.code)) {
      base += `：${error.serverMessage}`;
    }
  }
  return error.requestId !== null ? `${base} · 关联 ID ${error.requestId}` : base;
}

/**
 * 台账面的错误语义（传输层据此联动会话，码值按 seat-ledger errors.ts）：
 * - 任何 401：凭证被拒（台账面唯一的 401 码是 admin_auth_required），
 *   清凭证回到重新输入，拒绝原因走 describeLedgerError；
 * - admin_role_denied：凭证有效但角色无权读台账，降级为只读视图。
 */
export const LEDGER_PLANE_RULES: PlaneRules = {
  authRejected: (e) => e.status === 401,
  readOnlyDemoted: (e) => e.code === 'admin_role_denied',
  describeError: describeLedgerError,
};
