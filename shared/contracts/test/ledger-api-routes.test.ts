import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

/**
 * 台账 OpenAPI 与 seat-ledger 实际注册路由的一致性校验（design.md D2）。
 *
 * 只把 `services/seat-ledger/src/` 当作文本读取解析，不 import 其代码，
 * 因此本包依赖列表不包含 services/ 下任何包（spec「独立编译」场景）。
 * seat-ledger 路由、守卫或局部错误码变更会在这里直接暴露为失败，
 * 提示同步更新 openapi/ledger-api.yaml。
 *
 * 比对方向：
 * - 路由 → OpenAPI：routes/*.ts 里每条 /ledger/v1/ 注册都必须有文档条目（无未文档化路由）；
 * - OpenAPI → 路由：文档里每个路径×方法都必须有实际注册（无已下线路由）；
 * - 角色：路由文件内守卫变量赋值（requireAdmin → admin；requireAnyAdmin → admin+ops）
 *   与路由 options 的 preHandler 引用推出每个操作的预期角色，与 x-allowed-roles 逐一比对；
 * - 局部错误码：errors.ts 的 AdminErrorCode 联合类型与 STATUS_BY_CODE 映射，
 *   与文档各响应 x-error-codes 声明的错误码及 HTTP 状态双向比对。
 *
 * 预期排除：/health/live、/health/ready、/metrics 不入文档（与 admin-api.yaml 口径一致），
 * 只取 /ledger/v1/ 前缀注册参与比对。解析不到任何台账路由时直接抛错，
 * 避免「空集合也算一致」（design.md Risks 第二条）。
 */

const SEAT_LEDGER_SRC = fileURLToPath(new URL('../../../services/seat-ledger/src/', import.meta.url));
const OPENAPI_PATH = fileURLToPath(new URL('../openapi/ledger-api.yaml', import.meta.url));

/** 台账路由前缀；health/metrics 等非该前缀注册不参与比对。 */
const LEDGER_PREFIX = '/ledger/v1/';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
const HTTP_METHODS: Method[] = ['get', 'post', 'put', 'patch', 'delete'];

type Role = 'admin' | 'ops' | 'writer';

/** 一条从源码解析出的台账路由注册（路径已转 OpenAPI 形态）。 */
interface RegisteredOperation {
  method: Method;
  path: string;
  roles: Set<Role>;
}

/** Fastify 注册 → OpenAPI 路径：`/ledger/v1/attempts/:attemptId` → `/ledger/v1/attempts/{attemptId}`。 */
function fastifyPathToOpenApi(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/** 守卫工厂函数 → 角色集合。 */
function rolesOfGuardFactory(factory: string): Role[] {
  if (factory === 'requireAdmin') return ['admin'];
  // ingest 写入守卫（complete-ledger-pipeline 1.5）：writer 令牌放行，
  // admin break-glass 同样放行；ops 与 caller key 被 403。
  if (factory === 'requireWriter') return ['admin', 'writer'];
  return ['admin', 'ops'];
}

/** 解析路由文件里的守卫变量赋值：`const adminOnly = requireAdmin(...)` → 变量名 → 角色集合。 */
function parseGuardVariables(source: string, fileName: string): Map<string, Role[]> {
  const guards = new Map<string, Role[]>();
  for (const match of source.matchAll(/\bconst\s+([A-Za-z0-9_]+)\s*=\s*(requireAdmin|requireAnyAdmin|requireWriter)\s*\(/g)) {
    const name = match[1];
    const factory = match[2];
    if (name === undefined || factory === undefined) continue;
    guards.set(name, rolesOfGuardFactory(factory));
  }
  if (guards.size === 0) {
    throw new Error(`${fileName} 未解析到任何 requireAdmin/requireAnyAdmin 守卫赋值，解析器与实现脱节`);
  }
  return guards;
}

/** 从注册 options 文本解析 preHandler 的预期角色：内联调用、具名变量、shorthand 三种形态。 */
function resolvePreHandlerRoles(
  optionsText: string,
  guards: Map<string, Role[]>,
  where: string
): Role[] {
  const direct = optionsText.match(/\bpreHandler\s*:\s*(requireAdmin|requireAnyAdmin)\s*\(/);
  if (direct?.[1] !== undefined) return rolesOfGuardFactory(direct[1]);

  const named = optionsText.match(/\bpreHandler\s*:\s*([A-Za-z0-9_]+)/);
  if (named?.[1] !== undefined) {
    const roles = guards.get(named[1]);
    if (roles === undefined) {
      throw new Error(`${where}：preHandler 变量 ${named[1]} 没有对应的守卫赋值，解析器与实现脱节`);
    }
    return roles;
  }

  if (/\bpreHandler\b/.test(optionsText)) {
    const roles = guards.get('preHandler');
    if (roles === undefined) {
      throw new Error(`${where}：shorthand preHandler 没有对应的守卫赋值，解析器与实现脱节`);
    }
    return roles;
  }

  throw new Error(`${where}：注册 options 中未识别到 preHandler 守卫，解析器与实现脱节`);
}

/**
 * 从单个路由文件文本解析 /ledger/v1/ 前缀的注册清单。
 * 正则容忍 `app.post(` 与路径字面量之间的换行与空白（reconciliation.ts 的多行注册形态）。
 */
function parseRegisteredLedgerOperations(source: string, fileName: string): RegisteredOperation[] {
  const guards = parseGuardVariables(source, fileName);
  const operations: RegisteredOperation[] = [];
  for (const match of source.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*(['"])([^'"]+)\2/g)) {
    const method = match[1] as Method;
    const fastifyPath = match[3];
    if (method === undefined || fastifyPath === undefined) continue;
    if (!fastifyPath.startsWith(LEDGER_PREFIX)) continue;
    const path = fastifyPathToOpenApi(fastifyPath);

    const rest = source.slice((match.index ?? 0) + match[0].length);
    const options = rest.match(/^\s*,\s*\{([^}]*)\}/);
    if (options?.[1] === undefined) {
      throw new Error(`${fileName} 的 ${method.toUpperCase()} ${path}：注册未带 options 对象，解析器与实现脱节`);
    }
    const where = `${fileName} 的 ${method.toUpperCase()} ${path}`;
    const roles = new Set<Role>(resolvePreHandlerRoles(options[1], guards, where));
    operations.push({ method, path, roles });
  }
  return operations;
}

/** 从 OpenAPI paths 解析 路径×方法 → x-allowed-roles（未声明的操作不进映射，由比对断言报出）。 */
function parseDocumentedRoles(doc: {
  paths?: Record<string, Record<string, unknown>>;
}): Map<string, string[]> {
  const roles = new Map<string, string[]>();
  for (const [path, pathItem] of Object.entries(doc.paths ?? {})) {
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method] as { 'x-allowed-roles'?: string[] } | undefined;
      if (operation === undefined) continue;
      const allowed = operation['x-allowed-roles'];
      if (allowed !== undefined) roles.set(`${method} ${path}`, allowed);
    }
  }
  return roles;
}

/** errors.ts 的 AdminErrorCode 联合类型值集合与 STATUS_BY_CODE 的 code→HTTP 状态映射。 */
function parseLocalErrorCatalog(source: string): {
  codes: Set<string>;
  statusByCode: Map<string, number>;
} {
  const unionBlock = source.match(/export\s+type\s+AdminErrorCode\s*=\s*([^;]+);/);
  const codes = new Set<string>(
    [...(unionBlock?.[1] ?? '').matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1] ?? '')
  );

  const statusBlock = source.match(/const\s+STATUS_BY_CODE\b[^=]*=\s*\{([^}]*)\}/);
  const statusByCode = new Map<string, number>(
    [...(statusBlock?.[1] ?? '').matchAll(/([A-Za-z0-9_]+)\s*:\s*(\d{3})/g)].map((m) => [
      m[1] ?? '',
      Number(m[2]),
    ])
  );

  if (unionBlock === null || codes.size === 0) {
    throw new Error('errors.ts 未解析到 AdminErrorCode 联合类型，解析器与实现脱节');
  }
  if (statusBlock === null || statusByCode.size === 0) {
    throw new Error('errors.ts 未解析到 STATUS_BY_CODE 映射，解析器与实现脱节');
  }
  return { codes, statusByCode };
}

/** OpenAPI 各响应 x-error-codes 声明的 code → 出现过的 HTTP 状态集合（含 $ref 解引用）。 */
function parseDocumentedErrorStatuses(doc: {
  paths?: Record<string, Record<string, unknown>>;
  components?: { responses?: Record<string, { 'x-error-codes'?: string[] }> };
}): Map<string, Set<string>> {
  const byCode = new Map<string, Set<string>>();
  const componentResponses = doc.components?.responses ?? {};

  const collect = (statusCode: string, responseObject: { 'x-error-codes'?: string[] } | undefined): void => {
    const resolved =
      responseObject !== undefined && '$ref' in responseObject
        ? componentResponses[String((responseObject as { $ref: string }).$ref).split('/').pop() ?? '']
        : responseObject;
    for (const code of resolved?.['x-error-codes'] ?? []) {
      const statuses = byCode.get(code) ?? new Set<string>();
      statuses.add(statusCode);
      byCode.set(code, statuses);
    }
  };

  for (const pathItem of Object.values(doc.paths ?? {})) {
    for (const maybeOperation of Object.values(pathItem ?? {})) {
      const operation = maybeOperation as { responses?: Record<string, unknown> } | undefined;
      for (const [statusCode, responseObject] of Object.entries(operation?.responses ?? {})) {
        collect(statusCode, responseObject as { 'x-error-codes'?: string[] });
      }
    }
  }
  if (byCode.size === 0) {
    throw new Error('OpenAPI 未解析到任何 x-error-codes 声明，解析器与实现脱节');
  }
  return byCode;
}

const openapiDoc = parse(readFileSync(OPENAPI_PATH, 'utf8')) as Parameters<
  typeof parseDocumentedErrorStatuses
>[0];

const routeFiles = readdirSync(`${SEAT_LEDGER_SRC}routes/`)
  .filter((name) => name.endsWith('.ts'))
  .sort();
const registeredOperations = routeFiles.flatMap((fileName) =>
  parseRegisteredLedgerOperations(readFileSync(`${SEAT_LEDGER_SRC}routes/${fileName}`, 'utf8'), fileName)
);
if (registeredOperations.length === 0) {
  throw new Error('seat-ledger routes/ 未解析到任何 /ledger/v1/ 路由注册，解析器与实现脱节');
}

const operationKey = (method: Method, path: string): string => `${method} ${path}`;
const registered = new Map<string, RegisteredOperation>(
  registeredOperations.map((operation) => [operationKey(operation.method, operation.path), operation])
);
if (registered.size !== registeredOperations.length) {
  throw new Error('同一路径×方法被重复注册，解析结果异常');
}

const documentedRoutes = new Map<string, Set<Method>>();
for (const [path, pathItem] of Object.entries(openapiDoc.paths ?? {})) {
  for (const method of HTTP_METHODS) {
    if (pathItem[method] !== undefined) {
      const methods = documentedRoutes.get(path) ?? new Set<Method>();
      methods.add(method);
      documentedRoutes.set(path, methods);
    }
  }
}

const documentedRoles = parseDocumentedRoles(openapiDoc);
const localErrorCatalog = parseLocalErrorCatalog(
  readFileSync(`${SEAT_LEDGER_SRC}errors.ts`, 'utf8')
);
const documentedErrorStatuses = parseDocumentedErrorStatuses(openapiDoc);

describe('OpenAPI 路径清单与 seat-ledger 台账路由一致性', () => {
  it('seat-ledger 注册的每条 /ledger/v1/ 路由都在 OpenAPI 中（无未文档化路由）', () => {
    for (const [key, operation] of registered) {
      expect(documentedRoutes.has(operation.path), `OpenAPI 缺少路径 ${operation.path}`).toBe(true);
      expect(
        documentedRoutes.get(operation.path)?.has(operation.method),
        `OpenAPI 缺少 ${key}`
      ).toBe(true);
    }
  });

  it('OpenAPI 里每个路径×方法都有实际注册（无已下线路由）', () => {
    for (const [path, methods] of documentedRoutes) {
      for (const method of methods) {
        expect(registered.has(operationKey(method, path)), `OpenAPI 中的 ${method} ${path} 未在 routes/ 注册`).toBe(true);
      }
    }
  });

  it('路由清单非空且条目数完全一致', () => {
    const documentedCount = [...documentedRoutes.values()].reduce((sum, methods) => sum + methods.size, 0);
    expect(registeredOperations.length).toBeGreaterThan(0);
    expect(registeredOperations.length).toBe(documentedCount);
  });

  it('OpenAPI 只覆盖台账路由，不混入其他前缀', () => {
    for (const path of documentedRoutes.keys()) {
      expect(path.startsWith(LEDGER_PREFIX), `${path} 不是台账路由前缀`).toBe(true);
    }
  });
});

describe('OpenAPI x-allowed-roles 与路由守卫一致性', () => {
  it('每个已注册操作的角色集合与文档 x-allowed-roles 完全一致', () => {
    for (const [key, operation] of registered) {
      const expected = [...operation.roles].sort();
      expect(documentedRoles.has(key), `OpenAPI 操作 ${key} 未声明 x-allowed-roles`).toBe(true);
      expect(
        [...(documentedRoles.get(key) ?? [])].sort(),
        `操作 ${key} 的 x-allowed-roles 与路由守卫不一致（守卫期望 ${expected.join(', ')}）`
      ).toEqual(expected);
    }
  });

  it('文档中每个操作都声明了非空且取值合法的 x-allowed-roles', () => {
    expect(documentedRoles.size).toBe(registered.size);
    for (const [key, roles] of documentedRoles) {
      expect(roles.length, `操作 ${key} 的 x-allowed-roles 为空`).toBeGreaterThan(0);
      for (const role of roles) {
        expect(['admin', 'ops', 'writer'], `操作 ${key} 的角色 ${role} 不是 admin/ops/writer`).toContain(role);
      }
    }
  });
});

describe('OpenAPI 局部错误码与 seat-ledger errors.ts 一致性', () => {
  it('文档声明的错误码集合与 AdminErrorCode 联合类型完全一致', () => {
    const documented = [...documentedErrorStatuses.keys()].sort();
    const local = [...localErrorCatalog.codes].sort();
    expect(
      documented,
      'OpenAPI 声明的局部错误码集合与 errors.ts AdminErrorCode 联合类型不一致'
    ).toEqual(local);
  });

  it('每个错误码在文档中的 HTTP 状态都与 STATUS_BY_CODE 一致', () => {
    for (const [code, statuses] of documentedErrorStatuses) {
      const expected = localErrorCatalog.statusByCode.get(code);
      if (expected === undefined) {
        throw new Error(`错误码 ${code} 不在 errors.ts STATUS_BY_CODE 中`);
      }
      for (const status of statuses) {
        expect(
          Number(status),
          `错误码 ${code} 在文档中声明为 HTTP ${status}，与 STATUS_BY_CODE 的 ${expected} 不一致`
        ).toBe(expected);
      }
    }
  });
});
