import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ADMIN_PLANE_RULES } from './admin-client.js';
import {
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminTokenRequiredError,
  describeAdminError,
} from './admin-errors.js';
import { LEDGER_ERROR_TEXT, LEDGER_PLANE_RULES, describeLedgerError } from './ledger-errors.js';

/**
 * 台账 API 本地错误文案表与 401/403 联动规则（add-console-ledger-live task 2）。
 *
 * 台账面的错误码是 seat-ledger 服务局部码，不在 contracts 错误码目录内；
 * 文案表以 services/seat-ledger/src/errors.ts 的 AdminErrorCode 联合类型为
 * 唯一事实来源，本文件直接读源码做双向比对：服务端加码而控制台未跟、
 * 或控制台登记了源码之外的码时，测试失败。
 */
// vitest 的 cwd 是 web/console；jsdom 下 import.meta.url 不是 file: 协议，故用 cwd 拼仓库相对路径
const LEDGER_ERRORS_PATH = join(process.cwd(), '../../services/seat-ledger/src/errors.ts');

/** 从 seat-ledger 源码的 AdminErrorCode 联合类型里提取全部引号错误码。 */
function extractLedgerErrorCodes(): string[] {
  const source = readFileSync(LEDGER_ERRORS_PATH, 'utf8');
  const union = /export type AdminErrorCode\s*=\s*([\s\S]*?);/.exec(source);
  expect(union, 'seat-ledger errors.ts 应保留 AdminErrorCode 联合类型').not.toBeNull();
  return [...(union?.[1].matchAll(/'([^']+)'/g) ?? [])].map((match) => match[1]);
}

describe('台账错误文案表与 seat-ledger 源码一致', () => {
  it('文案表键集合与源码联合类型完全相等（双向）', () => {
    const extracted = extractLedgerErrorCodes();
    expect(extracted.length, '源码应登记至少一个错误码').toBeGreaterThan(0);
    expect(Object.keys(LEDGER_ERROR_TEXT).sort()).toEqual([...extracted].sort());
  });
});

describe('describeLedgerError 文案分支与 describeAdminError 同构', () => {
  it('凭证缺失码提示重新输入并带关联 ID', () => {
    const text = describeLedgerError(new AdminApiError(401, 'admin_auth_required', 'req_x', ''));
    expect(text).toContain('重新输入');
    expect(text).toContain('关联 ID req_x');
  });

  it('越权码提示无权访问台账接口', () => {
    expect(describeLedgerError(new AdminApiError(403, 'admin_role_denied', null, ''))).toContain('无权');
  });

  it('分页与查询参数类错误回显服务端原始消息', () => {
    const pageSize = describeLedgerError(
      new AdminApiError(400, 'invalid_page_size', 'req_x', 'page_size must be between 1 and 100'),
    );
    expect(pageSize).toContain('page_size must be between 1 and 100');
    const parameter = describeLedgerError(
      new AdminApiError(400, 'invalid_parameter', null, 'status must be started|success|failed'),
    );
    expect(parameter).toContain('status must be started|success|failed');
  });

  it('非校验类错误不回显服务端原始消息', () => {
    const text = describeLedgerError(
      new AdminApiError(401, 'admin_auth_required', 'req_x', 'admin credentials required'),
    );
    expect(text).not.toContain('admin credentials required');
  });

  it('网络、协议与未输入凭证三类失败各有提示', () => {
    expect(describeLedgerError(new AdminNetworkError(new TypeError('Failed to fetch')))).toContain(
      '无法连接台账 API',
    );
    expect(describeLedgerError(new AdminProtocolError('响应不是 JSON'))).toContain('台账 API 的响应与预期不符');
    expect(describeLedgerError(new AdminTokenRequiredError())).toContain('尚未输入');
  });

  it('没有关联 ID 时不拼空的关联段', () => {
    expect(describeLedgerError(new AdminApiError(404, 'not_found', null, ''))).not.toContain('关联 ID');
  });

  it('未登记的错误码提示错误码未登记，保留状态', () => {
    const text = describeLedgerError(new AdminApiError(418, 'teapot_error', null, ''));
    expect(text).toContain('未登记');
    expect(text).toContain('418');
  });

  it('错误体不是契约对象时（无错误码）按状态提示', () => {
    const text = describeLedgerError(new AdminApiError(502, null, 'req_x', ''));
    expect(text).toContain('502');
    expect(text).toContain('req_x');
  });

  it('非台账 API 的异常原样显示消息，非异常值显示未知错误', () => {
    expect(describeLedgerError(new Error('业务校验失败'))).toBe('业务校验失败');
    expect(describeLedgerError('boom')).toBe('未知错误');
  });
});

describe('台账面联动规则 LEDGER_PLANE_RULES', () => {
  it('任何 401 视为凭证被拒，403 不是', () => {
    expect(LEDGER_PLANE_RULES.authRejected(new AdminApiError(401, 'admin_auth_required', null, ''))).toBe(true);
    expect(LEDGER_PLANE_RULES.authRejected(new AdminApiError(403, 'admin_role_denied', null, ''))).toBe(false);
  });

  it('admin_role_denied 触发只读降级，凭证缺失码不触发', () => {
    expect(LEDGER_PLANE_RULES.readOnlyDemoted(new AdminApiError(403, 'admin_role_denied', null, ''))).toBe(true);
    expect(LEDGER_PLANE_RULES.readOnlyDemoted(new AdminApiError(401, 'admin_auth_required', null, ''))).toBe(false);
  });

  it('describeError 指向台账文案翻译', () => {
    expect(LEDGER_PLANE_RULES.describeError).toBe(describeLedgerError);
  });
});

describe('管理面联动规则 ADMIN_PLANE_RULES 导出', () => {
  it('仅 401 admin_unauthorized 清凭证，403 admin_forbidden 降只读', () => {
    expect(ADMIN_PLANE_RULES.authRejected(new AdminApiError(401, 'admin_unauthorized', null, ''))).toBe(true);
    expect(ADMIN_PLANE_RULES.authRejected(new AdminApiError(401, 'admin_auth_required', null, ''))).toBe(false);
    expect(ADMIN_PLANE_RULES.readOnlyDemoted(new AdminApiError(403, 'admin_forbidden', null, ''))).toBe(true);
    expect(ADMIN_PLANE_RULES.readOnlyDemoted(new AdminApiError(403, 'admin_role_denied', null, ''))).toBe(false);
  });

  it('describeError 指向管理面文案翻译', () => {
    expect(ADMIN_PLANE_RULES.describeError).toBe(describeAdminError);
  });
});
