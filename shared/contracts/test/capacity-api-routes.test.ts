import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { ERROR_CODE_CATALOG } from '../src/error-codes.js';

/**
 * 容量管理 API OpenAPI 与 seat-router 实际注册容量路由的一致性校验
 * （complete-capacity-runtime tasks 5.3；结构与 admin-api-routes.test.ts 同款）。
 *
 * 只把 `services/seat-router/src/` 当作文本读取解析，不 import 其代码，
 * 因此本包依赖列表不包含 services/ 下任何包（spec「独立编译」场景）。
 * capacity-routes.ts / drain-service.ts 路由或错误码变更会在这里直接暴露为失败，
 * 提示同步更新 OpenAPI。
 *
 * 比对方向：
 * - 路由 → OpenAPI：capacity-routes.ts 里每个 /admin/v1/capacity 前缀注册都必须有文档条目；
 * - OpenAPI → 路由：文档里每个路径×方法都必须有实际注册（无已下线路由）；
 * - 错误码：各响应 x-error-codes 与容量源码 `code:` 字面量双向比对，
 *   目录内平台码（internal_error）的 HTTP 状态以错误码目录为准；
 * - 角色：每个操作声明 x-allowed-roles，写操作（post/patch）必须 admin 专属。
 */

const SEAT_ROUTER_SRC = fileURLToPath(new URL('../../../services/seat-router/src/', import.meta.url));
const OPENAPI_PATH = fileURLToPath(new URL('../openapi/capacity-api.yaml', import.meta.url));

/** 容量面错误码的抛出点：路由层（形状/语义校验/渲染）、排空领域服务与管理鉴权。 */
const CAPACITY_SOURCE_FILES = [
  'capacity/capacity-routes.ts',
  'capacity/drain-service.ts',
  'auth/admin-auth.ts',
] as const;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Fastify 注册 → OpenAPI 路径：`/admin/v1/capacity/drain/:drainId/cancel` → `{drainId}`。 */
function fastifyPathToOpenApi(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/** 从 capacity-routes.ts 文本解析 `app.<method>('<path>'` 注册清单，只取 /admin/v1/capacity 前缀。 */
function parseRegisteredCapacityRoutes(source: string): Map<string, Set<Method>> {
  const routes = new Map<string, Set<Method>>();
  for (const match of source.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
    const method = match[1] as Method;
    const fastifyPath = match[2];
    if (fastifyPath === undefined || !fastifyPath.startsWith('/admin/v1/capacity')) continue;
    const path = fastifyPathToOpenApi(fastifyPath);
    const methods = routes.get(path) ?? new Set<Method>();
    methods.add(method);
    routes.set(path, methods);
  }
  if (routes.size === 0) {
    throw new Error('capacity-routes.ts 未解析到任何 /admin/v1/capacity 路由注册，解析器与实现脱节');
  }
  return routes;
}

/** 从 OpenAPI paths 解析 路径 → 方法集合。 */
function parseOpenApiRoutes(doc: { paths?: Record<string, Record<string, unknown>> }): Map<string, Set<Method>> {
  const routes = new Map<string, Set<Method>>();
  const httpMethods: Method[] = ['get', 'post', 'put', 'patch', 'delete'];
  for (const [path, pathItem] of Object.entries(doc.paths ?? {})) {
    for (const method of httpMethods) {
      if (pathItem[method] !== undefined) {
        const methods = routes.get(path) ?? new Set<Method>();
        methods.add(method);
        routes.set(path, methods);
      }
    }
  }
  return routes;
}

/** 容量源码文本中出现过的 `code: 'xxx'` 错误码字面量（跨 CAPACITY_SOURCE_FILES 求并集）。 */
function parseThrownErrorCodes(sources: Map<string, string>): Set<string> {
  const codes = new Set<string>();
  for (const source of sources.values()) {
    for (const match of source.matchAll(/\bcode:\s*'([a-z0-9_]+)'/g)) {
      const code = match[1];
      if (code !== undefined) codes.add(code);
    }
  }
  if (codes.size === 0) {
    throw new Error('容量源码未解析到任何错误码字面量，解析器与实现脱节');
  }
  return codes;
}

/** OpenAPI 各响应的 x-error-codes → 状态码映射（含 $ref 解引用）。 */
function parseDocumentedErrorCodes(doc: {
  paths?: Record<string, Record<string, unknown>>;
  components?: { responses?: Record<string, { 'x-error-codes'?: string[] }> };
}): Map<string, Set<string>> {
  const byStatus = new Map<string, Set<string>>();
  const componentResponses = doc.components?.responses ?? {};

  const collect = (statusCode: string, responseObject: { 'x-error-codes'?: string[] } | undefined): void => {
    const resolved =
      responseObject !== undefined && '$ref' in responseObject
        ? componentResponses[String((responseObject as { $ref: string }).$ref).split('/').pop() ?? '']
        : responseObject;
    for (const code of resolved?.['x-error-codes'] ?? []) {
      const codes = byStatus.get(statusCode) ?? new Set<string>();
      codes.add(code);
      byStatus.set(statusCode, codes);
    }
  };

  for (const pathItem of Object.values(doc.paths ?? {})) {
    for (const responses of Object.values(pathItem ?? {})) {
      const op = responses as { responses?: Record<string, unknown> } | undefined;
      for (const [statusCode, responseObject] of Object.entries(op?.responses ?? {})) {
        collect(statusCode, responseObject as { 'x-error-codes'?: string[] });
      }
    }
  }
  return byStatus;
}

/** 每个操作的 x-allowed-roles 声明（路径 → 方法 → 角色数组）。 */
function parseAllowedRoles(doc: { paths?: Record<string, Record<string, unknown>> }): Map<string, Map<Method, string[]>> {
  const byPath = new Map<string, Map<Method, string[]>>();
  const httpMethods: Method[] = ['get', 'post', 'put', 'patch', 'delete'];
  for (const [path, pathItem] of Object.entries(doc.paths ?? {})) {
    for (const method of httpMethods) {
      const op = pathItem[method] as { 'x-allowed-roles'?: string[] } | undefined;
      if (op === undefined) continue;
      const roles = op['x-allowed-roles'];
      if (roles === undefined) continue;
      const byMethod = byPath.get(path) ?? new Map<Method, string[]>();
      byMethod.set(method, roles);
      byPath.set(path, byMethod);
    }
  }
  return byPath;
}

const openapiDoc = parse(readFileSync(OPENAPI_PATH, 'utf8')) as Parameters<typeof parseOpenApiRoutes>[0] & {
  components?: object;
};
const registered = parseRegisteredCapacityRoutes(readFileSync(`${SEAT_ROUTER_SRC}capacity/capacity-routes.ts`, 'utf8'));
const documented = parseOpenApiRoutes(openapiDoc);

const capacitySources = new Map<string, string>(
  CAPACITY_SOURCE_FILES.map((file) => [file, readFileSync(`${SEAT_ROUTER_SRC}${file}`, 'utf8')]),
);
const thrownCodes = parseThrownErrorCodes(capacitySources);
const documentedCodes = parseDocumentedErrorCodes(openapiDoc);
const catalogStatusByCode = new Map(ERROR_CODE_CATALOG.map((entry) => [entry.code, entry.httpStatus]));
const allowedRoles = parseAllowedRoles(openapiDoc);

describe('OpenAPI 路径清单与 seat-router 容量路由一致性', () => {
  it('capacity-routes.ts 注册的每条容量路由都在 OpenAPI 中（无未文档化路由）', () => {
    for (const [path, methods] of registered) {
      expect(documented.has(path), `OpenAPI 缺少路径 ${path}`).toBe(true);
      for (const method of methods) {
        expect(documented.get(path)?.has(method), `OpenAPI 缺少 ${method.toUpperCase()} ${path}`).toBe(true);
      }
    }
  });

  it('OpenAPI 里每个路径×方法都有实际注册（无已下线路由）', () => {
    for (const [path, methods] of documented) {
      expect(registered.has(path), `OpenAPI 中的 ${path} 未在 capacity-routes.ts 注册`).toBe(true);
      for (const method of methods) {
        expect(registered.get(path)?.has(method), `${method.toUpperCase()} ${path} 未在 capacity-routes.ts 注册`).toBe(true);
      }
    }
  });

  it('路由清单非空、条目数完全一致且恰为八端点', () => {
    const registeredCount = [...registered.values()].reduce((sum, methods) => sum + methods.size, 0);
    const documentedCount = [...documented.values()].reduce((sum, methods) => sum + methods.size, 0);
    expect(registeredCount).toBeGreaterThan(0);
    expect(registeredCount).toBe(documentedCount);
    // 原七端点 + cancel = 8（complete-capacity-runtime 组2）。
    expect(registeredCount).toBe(8);
  });

  it('OpenAPI 只覆盖容量路由，不混入其他前缀', () => {
    for (const path of documented.keys()) {
      expect(path.startsWith('/admin/v1/capacity'), `${path} 不是容量路由前缀`).toBe(true);
    }
  });
});

describe('OpenAPI 错误码与容量路由实现一致性', () => {
  it('文档中的每个错误码都真实存在（错误码目录或容量源码）', () => {
    const catalogCodes = new Set(ERROR_CODE_CATALOG.map((entry) => entry.code));
    for (const [statusCode, codes] of documentedCodes) {
      for (const code of codes) {
        const known = catalogCodes.has(code) || thrownCodes.has(code);
        expect(known, `HTTP ${statusCode} 的错误码 ${code} 在目录与容量源码中都找不到`).toBe(true);
      }
    }
  });

  it('容量源码抛出的每个错误码都被文档覆盖（无遗漏），且恰为带外九码', () => {
    const allDocumented = new Set([...documentedCodes.values()].flatMap((codes) => [...codes]));
    for (const code of thrownCodes) {
      expect(allDocumented.has(code), `容量错误码 ${code} 未出现在任何 x-error-codes 中`).toBe(true);
    }
    // tasks 5.3 钉死集合：九个带外/平台码（不含 limit-check 的上限码）。
    expect([...thrownCodes].sort()).toEqual(
      [
        'admin_forbidden',
        'admin_unauthorized',
        'drain_conflict',
        'drain_not_found',
        'identity_not_found',
        'internal_error',
        'invalid_capacity_params',
        'invalid_capacity_query',
        'invalid_request_body',
      ].sort()
    );
  });

  it('文档错误码在错误码目录内的，HTTP 状态与目录一致', () => {
    for (const [statusCode, codes] of documentedCodes) {
      for (const code of codes) {
        const catalogStatus = catalogStatusByCode.get(code);
        if (catalogStatus !== undefined) {
          expect(Number(statusCode), `错误码 ${code} 的 HTTP 状态与错误码目录不一致`).toBe(catalogStatus);
        }
      }
    }
  });

  it('响应状态码全部显式声明，不使用 default 通配', () => {
    for (const statusCode of documentedCodes.keys()) {
      expect(/^\d{3}$/.test(statusCode), `响应状态码 ${statusCode} 不是显式三位数字`).toBe(true);
    }
  });
});

describe('OpenAPI 角色声明（x-allowed-roles）', () => {
  it('每个操作都声明允许角色；写操作 admin 专属，读操作 admin+ops', () => {
    const operations = [...documented.entries()].flatMap(([path, methods]) =>
      [...methods].map((method) => ({ path, method }))
    );
    expect(operations.length).toBe(8);
    for (const { path, method } of operations) {
      const roles = allowedRoles.get(path)?.get(method);
      expect(roles, `${method.toUpperCase()} ${path} 缺少 x-allowed-roles`).toBeDefined();
      if (method === 'get') {
        expect(roles, `GET ${path} 应 admin+ops 可读`).toEqual(['admin', 'ops']);
      } else {
        expect(roles, `写操作 ${method.toUpperCase()} ${path} 应 admin 专属`).toEqual(['admin']);
      }
    }
  });
});

describe('OpenAPI 文档自身质量', () => {
  it('至少含一条容量路径且 info 标题正确', () => {
    expect(documented.size).toBeGreaterThan(0);
    const info = (openapiDoc as { info?: { title?: string } }).info;
    expect(info?.title).toContain('容量管理 API');
  });

  it('文档中引用的 $ref 都能解析到 components', () => {
    const text = JSON.stringify(openapiDoc);
    for (const match of text.matchAll(/"\$ref":"#\/components\/([a-zA-Z]+)\/([^"]+)"/g)) {
      const section = match[1];
      const name = match[2];
      const components = (openapiDoc as { components?: Record<string, Record<string, unknown>> }).components;
      expect(components?.[section]?.[name], `$ref 无法解析：#/components/${section}/${name}`).toBeDefined();
    }
  });
});
