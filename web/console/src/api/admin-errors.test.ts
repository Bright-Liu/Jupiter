import { ERROR_CODE_CATALOG } from '@jupiter/contracts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { ADMIN_OPERATIONS } from './admin-client.js';
import {
  ADMIN_PLANE_ERROR_TEXT,
  FRAMEWORK_ERROR_TEXT,
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminTokenRequiredError,
  describeAdminError,
} from './admin-errors.js';

/**
 * 错误提示语义（spec「接入方页接线」：错误提示 MUST 使用 contracts 错误码目录的语义）。
 *
 * 管理 API 的错误码分两处登记：
 * - 平台层码在 contracts 错误码目录（ERROR_CODE_CATALOG），提示直接取目录的 description；
 * - 管理面带外码不在目录内。callers/audit 面的 10 个码以 admin-api.yaml 的响应
 *   description 为准，与契约文档做双向比对；scheduling/capacity 面的码
 *   （complete-console-operations task 2.3.2）目前只在 seat-router 服务源码，
 *   OpenAPI 回填归后端 change（tasks 1.6），本地文案表以服务源码码值登记，
 *   本文件只断言「文档码 ⊆ 本地表」且新码不与目录重叠。
 */
// vitest 的 cwd 是 web/console；jsdom 下 import.meta.url 不是 file: 协议，故用 cwd 拼仓库相对路径
const OPENAPI_PATH = join(process.cwd(), '../../shared/contracts/openapi/admin-api.yaml');

interface OpenApiDoc {
  info?: { description?: string };
  paths: Record<string, Record<string, unknown>>;
  components: { responses: Record<string, { 'x-error-codes'?: string[]; description?: string }> };
}

const openapi = parse(readFileSync(OPENAPI_PATH, 'utf8')) as OpenApiDoc;
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/** 文档各响应 x-error-codes 的并集。 */
function documentedErrorCodes(): Set<string> {
  const codes = new Set<string>();
  for (const response of Object.values(openapi.components.responses)) {
    for (const code of response['x-error-codes'] ?? []) codes.add(code);
  }
  return codes;
}

/** 文档登记的「方法 路径」集合。 */
function documentedOperations(): Set<string> {
  const ops = new Set<string>();
  for (const [path, pathItem] of Object.entries(openapi.paths)) {
    for (const method of HTTP_METHODS) {
      if (pathItem[method] !== undefined) ops.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return ops;
}

const catalogCodes = new Set(ERROR_CODE_CATALOG.map((entry) => entry.code));
const documentedCodes = documentedErrorCodes();

describe('错误提示按错误码来源映射', () => {
  it('错误码目录内的码直接使用目录的 description', () => {
    const entry = ERROR_CODE_CATALOG.find((e) => e.code === 'internal_error');
    expect(entry).toBeDefined();
    const text = describeAdminError(new AdminApiError(500, 'internal_error', 'req_abc12345', 'internal server error'));
    expect(text).toContain(entry?.description);
    expect(text).toContain('internal_error');
  });

  it('管理面带外码使用本地文案，并给出可操作指引', () => {
    expect(describeAdminError(new AdminApiError(409, 'caller_conflict', null, ''))).toContain('caller_id 已存在');
    expect(describeAdminError(new AdminApiError(403, 'admin_forbidden', null, ''))).toContain('只读');
    expect(describeAdminError(new AdminApiError(401, 'admin_unauthorized', null, ''))).toContain('重新输入');
    expect(describeAdminError(new AdminApiError(409, 'caller_delete_not_allowed', null, ''))).toContain('停用');
    expect(describeAdminError(new AdminApiError(404, 'key_not_found', null, ''))).toContain('key');
  });

  it('校验类错误附带服务端的具体原因', () => {
    const text = describeAdminError(
      new AdminApiError(400, 'invalid_caller_input', 'req_abc12345', 'rpm_limit must be a positive integer (1..2147483647)'),
    );
    expect(text).toContain('取值非法');
    expect(text).toContain('rpm_limit must be a positive integer (1..2147483647)');
  });

  it('非校验类错误不回显服务端原始消息', () => {
    const text = describeAdminError(new AdminApiError(401, 'admin_unauthorized', 'req_abc12345', 'admin credentials required'));
    expect(text).not.toContain('admin credentials required');
  });

  it('提示带关联 ID，便于按 correlation_id 反查服务端日志', () => {
    const text = describeAdminError(new AdminApiError(500, 'internal_error', 'req_abc12345', ''));
    expect(text).toContain('req_abc12345');
  });

  it('没有关联 ID 时不拼空的关联段', () => {
    expect(describeAdminError(new AdminApiError(404, 'caller_not_found', null, ''))).not.toContain('关联 ID');
  });

  it('未登记的错误码回落到通用文案，保留错误码与状态', () => {
    const text = describeAdminError(new AdminApiError(418, 'teapot_error', null, ''));
    expect(text).toContain('teapot_error');
    expect(text).toContain('418');
  });

  it('错误体不是契约对象时（无错误码）按状态提示', () => {
    const text = describeAdminError(new AdminApiError(502, null, 'req_abc12345', ''));
    expect(text).toContain('502');
    expect(text).toContain('req_abc12345');
  });

  it('平台框架层带外码有专属文案', () => {
    expect(describeAdminError(new AdminApiError(415, 'invalid_request', null, ''))).toContain('Content-Type');
    expect(FRAMEWORK_ERROR_TEXT).toHaveProperty('invalid_request');
  });

  it('网络、协议与未输入凭证三类失败各有提示', () => {
    expect(describeAdminError(new AdminNetworkError(new TypeError('Failed to fetch')))).toContain('无法连接管理 API');
    expect(describeAdminError(new AdminProtocolError('响应不是 JSON'))).toContain('契约');
    expect(describeAdminError(new AdminTokenRequiredError())).toContain('尚未输入');
  });

  it('非管理 API 的异常原样显示消息，非异常值显示未知错误', () => {
    expect(describeAdminError(new Error('业务校验失败'))).toBe('业务校验失败');
    expect(describeAdminError('boom')).toBe('未知错误');
    expect(describeAdminError(undefined)).toBe('未知错误');
  });
});

/** scheduling/capacity 面的带外码（complete-console-operations task 2.3.2，码值取自 seat-router 服务源码；OpenAPI 回填归后端 change）。 */
const SCHEDULING_CAPACITY_CODES = [
  'invalid_scheduling_query',
  'invalid_policy_params',
  'invalid_capacity_query',
  'invalid_capacity_params',
  'drain_not_found',
  'invalid_breaker_scope',
] as const;

describe('管理面带外码文案表与 admin-api.yaml 一致', () => {
  it('文档 x-error-codes 里恰好 18 个码在错误码目录之外', () => {
    const outOfBand = [...documentedCodes].filter((code) => !catalogCodes.has(code));
    expect(outOfBand).toHaveLength(18);
    expect(outOfBand).toEqual(expect.arrayContaining(['admin_unauthorized', 'admin_forbidden', 'caller_conflict']));
  });

  it('本地文案表包含文档的全部管理面带外码与调度/容量面新码', () => {
    const outOfBand = [...documentedCodes].filter((code) => !catalogCodes.has(code)).sort();
    const localKeys = Object.keys(ADMIN_PLANE_ERROR_TEXT).sort();
    expect(localKeys).toEqual(expect.arrayContaining(outOfBand));
    // 调度/容量面的码逐个在表内（码值与服务源码一致）
    for (const code of SCHEDULING_CAPACITY_CODES) {
      expect(localKeys).toContain(code);
    }
    // 超出「文档带外码 ∪ 调度/容量新码」的键视为登记漂移，不允许悄悄加码
    expect(localKeys.filter((code) => !outOfBand.includes(code) && !(SCHEDULING_CAPACITY_CODES as readonly string[]).includes(code))).toEqual([]);
  });

  it('本地文案表不收目录内已有的码，两处语义不重叠', () => {
    for (const code of Object.keys(ADMIN_PLANE_ERROR_TEXT)) {
      expect(catalogCodes.has(code), `${code} 已在错误码目录内，不应重复登记`).toBe(false);
    }
  });

  it('文档登记的每个错误码控制台都能解释：要么在目录内，要么在带外码文案表内', () => {
    for (const code of documentedCodes) {
      const covered = catalogCodes.has(code) || code in ADMIN_PLANE_ERROR_TEXT;
      expect(covered, `文档错误码 ${code} 在控制台没有对应文案`).toBe(true);
    }
  });

  it('文档错误码非空：解析器与文档结构未脱节', () => {
    expect(documentedCodes.size).toBeGreaterThan(0);
    expect(openapi.components.responses).toHaveProperty('AdminUnauthorized');
  });

  it('框架层码 invalid_request 不在 x-error-codes 内，但在文档正文有说明', () => {
    expect(documentedCodes.has('invalid_request')).toBe(false);
    expect(openapi.info?.description).toContain('invalid_request');
    expect(FRAMEWORK_ERROR_TEXT).toHaveProperty('invalid_request');
  });
});

describe('管理 API 调用清单与 admin-api.yaml 一致', () => {
  it('控制台发起的每个「方法 路径」都在文档内', () => {
    const documented = documentedOperations();
    for (const operation of Object.values(ADMIN_OPERATIONS)) {
      const key = `${operation.method} ${operation.path}`;
      expect(documented.has(key), `admin-api.yaml 没有登记 ${key}`).toBe(true);
    }
  });

  it('文档里未实现的操作：callers 物理删除（恒 409）与 PAYG 八操作（PAYG 管理页归 add-admin-console）', () => {
    const implemented = new Set(Object.values(ADMIN_OPERATIONS).map((o) => `${o.method} ${o.path}`));
    const documented = documentedOperations();
    const unimplemented = [...documented].filter((key) => !implemented.has(key)).sort();
    expect(unimplemented).toEqual([
      'DELETE /admin/v1/callers/{callerId}',
      'GET /admin/v1/payg/budget',
      'GET /admin/v1/payg/policies',
      'GET /admin/v1/payg/policies/{policyId}',
      'GET /admin/v1/payg/settings',
      'PATCH /admin/v1/payg/policies/{policyId}',
      'PATCH /admin/v1/payg/settings',
      'POST /admin/v1/payg/kill-switch',
      'POST /admin/v1/payg/policies',
    ]);
    expect(documented.size).toBeGreaterThan(1);
  });

  it('路径模板占位符与文档一致', () => {
    expect(ADMIN_OPERATIONS.getCaller.path).toBe('/admin/v1/callers/{callerId}');
    expect(ADMIN_OPERATIONS.revokeKey.path).toBe('/admin/v1/callers/{callerId}/keys/{keyId}/revoke');
    expect(openapi.paths).toHaveProperty('/admin/v1/callers/{callerId}/keys/{keyId}/revoke');
  });

  it('每个操作带请求体时文档也声明了请求体，方法与文档一致', () => {
    for (const [name, operation] of Object.entries(ADMIN_OPERATIONS)) {
      const pathItem = openapi.paths[operation.path];
      expect(pathItem, `文档缺少路径 ${operation.path}`).toBeDefined();
      const op = pathItem[operation.method.toLowerCase()] as { requestBody?: unknown } | undefined;
      expect(op, `文档缺少 ${operation.method} ${operation.path}`).toBeDefined();
      const sendsBody = name === 'createCaller' || name === 'updateCaller' || name === 'createKey';
      expect(op?.requestBody !== undefined, `${name} 的请求体声明与实现不一致`).toBe(sendsBody);
    }
  });
});
