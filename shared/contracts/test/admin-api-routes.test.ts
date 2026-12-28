import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { ERROR_CODE_CATALOG } from '../src/error-codes.js';

/**
 * 管理 API OpenAPI 与 seat-router 实际注册管理路由的一致性校验（Task 2.6，
 * add-payg-fallback-guard 任务 3.7 扩展到 payg 路由）。
 *
 * 只把 `services/seat-router/src/` 当作文本读取解析，不 import 其代码，
 * 因此本包依赖列表不包含 services/ 下任何包（spec「独立编译」场景）。
 * seat-router 管理路由变更会在这里直接暴露为失败，提示同步更新 OpenAPI。
 *
 * 比对方向：
 * - 路由 → OpenAPI：管理路由源文件里每个 /admin/ 前缀注册都必须有文档条目（无未文档化路由）；
 * - OpenAPI → 路由：文档里每个路径×方法都必须有实际注册（无已下线路由）；
 * - 错误码：各响应 x-error-codes 与路由层可触达错误码双向比对，
 *   目录内平台码（internal_error）的 HTTP 状态以错误码目录为准。
 */

const SEAT_ROUTER_SRC = fileURLToPath(new URL('../../../services/seat-router/src/', import.meta.url));
const OPENAPI_PATH = fileURLToPath(new URL('../openapi/admin-api.yaml', import.meta.url));

/** 管理面错误码的抛出点：路由层、鉴权、领域服务与输入校验。 */
const ADMIN_SOURCE_FILES = [
  'admin/routes.ts',
  'admin/payg-routes.ts',
  'auth/admin-auth.ts',
  'callers/service.ts',
  'callers/validation.ts',
] as const;

/** 路由注册清单的解析来源：基础管理路由 + PAYG 管理路由（admin/payg-routes.ts）。 */
const REGISTRATION_SOURCE_FILES = ['admin/routes.ts', 'admin/payg-routes.ts'] as const;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Fastify 注册 → OpenAPI 路径：`/admin/v1/callers/:callerId` → `/admin/v1/callers/{callerId}`。 */
function fastifyPathToOpenApi(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/** 从单个管理路由源文件文本解析 `app.<method>('<path>'` 注册清单，只取 /admin/ 前缀。 */
function parseRegisteredAdminRoutes(source: string, file: string): Map<string, Set<Method>> {
  const routes = new Map<string, Set<Method>>();
  for (const match of source.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
    const method = match[1] as Method;
    const fastifyPath = match[2];
    if (fastifyPath === undefined || !fastifyPath.startsWith('/admin/')) continue;
    const path = fastifyPathToOpenApi(fastifyPath);
    const methods = routes.get(path) ?? new Set<Method>();
    methods.add(method);
    routes.set(path, methods);
  }
  if (routes.size === 0) {
    throw new Error(`${file} 未解析到任何 /admin/ 路由注册，解析器与实现脱节`);
  }
  return routes;
}

/** 跨全部注册源文件合并注册清单（admin/routes.ts 与 admin/payg-routes.ts 各自非空守卫）。 */
function parseAllRegisteredAdminRoutes(): Map<string, Set<Method>> {
  const merged = new Map<string, Set<Method>>();
  for (const file of REGISTRATION_SOURCE_FILES) {
    const routes = parseRegisteredAdminRoutes(readFileSync(`${SEAT_ROUTER_SRC}${file}`, 'utf8'), file);
    for (const [path, methods] of routes) {
      const existing = merged.get(path) ?? new Set<Method>();
      for (const method of methods) existing.add(method);
      merged.set(path, existing);
    }
  }
  return merged;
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

/** 管理面源码文本中出现过的 `code: 'xxx'` 错误码字面量（跨 ADMIN_SOURCE_FILES 求并集）。 */
function parseThrownErrorCodes(sources: Map<string, string>): Set<string> {
  const codes = new Set<string>();
  for (const source of sources.values()) {
    for (const match of source.matchAll(/\bcode:\s*'([a-z0-9_]+)'/g)) {
      const code = match[1];
      if (code !== undefined) codes.add(code);
    }
  }
  if (codes.size === 0) {
    throw new Error('管理面源码未解析到任何错误码字面量，解析器与实现脱节');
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

const openapiDoc = parse(readFileSync(OPENAPI_PATH, 'utf8')) as Parameters<typeof parseOpenApiRoutes>[0] & {
  components?: object;
};
const registered = parseAllRegisteredAdminRoutes();
const documented = parseOpenApiRoutes(openapiDoc);

const adminSources = new Map<string, string>(
  ADMIN_SOURCE_FILES.map((file) => [file, readFileSync(`${SEAT_ROUTER_SRC}${file}`, 'utf8')]),
);
const thrownCodes = parseThrownErrorCodes(adminSources);
const documentedCodes = parseDocumentedErrorCodes(openapiDoc);
const catalogStatusByCode = new Map(ERROR_CODE_CATALOG.map((entry) => [entry.code, entry.httpStatus]));

describe('OpenAPI 路径清单与 seat-router 管理路由一致性', () => {
  it('seat-router 注册的每条管理路由都在 OpenAPI 中（无未文档化路由）', () => {
    for (const [path, methods] of registered) {
      expect(documented.has(path), `OpenAPI 缺少路径 ${path}`).toBe(true);
      for (const method of methods) {
        expect(documented.get(path)?.has(method), `OpenAPI 缺少 ${method.toUpperCase()} ${path}`).toBe(true);
      }
    }
  });

  it('OpenAPI 里每个路径×方法都有实际注册（无已下线路由）', () => {
    for (const [path, methods] of documented) {
      expect(registered.has(path), `OpenAPI 中的 ${path} 未在管理路由源文件注册`).toBe(true);
      for (const method of methods) {
        expect(registered.get(path)?.has(method), `${method.toUpperCase()} ${path} 未在管理路由源文件注册`).toBe(true);
      }
    }
  });

  it('路由清单非空且条目数完全一致', () => {
    const registeredCount = [...registered.values()].reduce((sum, methods) => sum + methods.size, 0);
    const documentedCount = [...documented.values()].reduce((sum, methods) => sum + methods.size, 0);
    expect(registeredCount).toBeGreaterThan(0);
    expect(registeredCount).toBe(documentedCount);
  });

  it('OpenAPI 只覆盖管理路由，不混入其他前缀', () => {
    for (const path of documented.keys()) {
      expect(path.startsWith('/admin/'), `${path} 不是管理路由前缀`).toBe(true);
    }
  });
});

describe('OpenAPI 错误码与路由实现一致性', () => {
  it('文档中的每个错误码都真实存在（错误码目录或管理面源码）', () => {
    const catalogCodes = new Set(ERROR_CODE_CATALOG.map((entry) => entry.code));
    for (const [statusCode, codes] of documentedCodes) {
      for (const code of codes) {
        const known = catalogCodes.has(code) || thrownCodes.has(code);
        expect(known, `HTTP ${statusCode} 的错误码 ${code} 在目录与管理面源码中都找不到`).toBe(true);
      }
    }
  });

  it('管理面源码抛出的每个错误码都被文档覆盖（无遗漏）', () => {
    const allDocumented = new Set([...documentedCodes.values()].flatMap((codes) => [...codes]));
    for (const code of thrownCodes) {
      expect(allDocumented.has(code), `管理面错误码 ${code} 未出现在任何 x-error-codes 中`).toBe(true);
    }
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

  it('错误码目录中的平台码如被管理面抛出，必须已文档化', () => {
    const allDocumented = new Set([...documentedCodes.values()].flatMap((codes) => [...codes]));
    for (const code of thrownCodes) {
      const inCatalog = catalogStatusByCode.has(code);
      if (inCatalog) {
        expect(allDocumented.has(code), `平台错误码 ${code} 被管理路由抛出但未文档化`).toBe(true);
      }
    }
  });
});

describe('OpenAPI 文档自身质量', () => {
  it('至少含一条管理路径且 info 标题正确', () => {
    expect(documented.size).toBeGreaterThan(0);
    const info = (openapiDoc as { info?: { title?: string } }).info;
    expect(info?.title).toContain('管理 API');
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

  it('openapi 目录下的待维护文档恰为 admin-api.yaml、ledger-api.yaml 与 capacity-api.yaml 三个（多或少都失败）', () => {
    const dir = fileURLToPath(new URL('../openapi/', import.meta.url));
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.yaml') || name.endsWith('.yml'))
      .sort();
    expect(files).toEqual(['admin-api.yaml', 'capacity-api.yaml', 'ledger-api.yaml']);
  });
});
