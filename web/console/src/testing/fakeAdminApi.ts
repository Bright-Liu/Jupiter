import { vi } from 'vitest';

/**
 * 测试用假管理 API（task 2.2）。
 *
 * 替换全局 fetch，按 shared/contracts/openapi/admin-api.yaml 的行为应答，
 * 单元与浏览器级测试都不发真实网络请求。行为逐条对齐
 * services/seat-router/src/admin/routes.ts 与 callers/validation.ts：
 * - 凭证只读 Authorization: Bearer；缺失或未知返回 401 admin_unauthorized；
 * - ops 凭证访问写操作或审计查询返回 403 admin_forbidden；
 * - 请求体字段必须是 camelCase，snake_case 或未知字段返回 400 invalid_caller_input；
 * - 请求体不是 JSON 对象返回 422 invalid_request_body；
 * - caller_id 重复返回 409 caller_conflict；未知接入方返回 404 caller_not_found；
 * - key 吊销只接受 active 状态，否则返回 404 key_not_found；
 * - 物理删除恒返回 409 caller_delete_not_allowed。
 */

export const ADMIN_TOKEN = 'test-admin-token';
export const OPS_TOKEN = 'test-ops-token';

export interface FakeCaller {
  caller_id: string;
  display_name: string;
  owner: string;
  status: 'enabled' | 'disabled';
  rpm_limit: number;
  max_concurrency: number;
  allowed_cidrs: string[];
  created_at: string;
  updated_at: string;
  model_patterns: string[];
}

export interface FakeKey {
  key_id: string;
  caller_id: string;
  key_prefix: string;
  status: 'active' | 'revoked';
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface FakeAuditEvent {
  audit_id: string;
  actor: string;
  actor_role: string;
  action: string;
  caller_id: string | null;
  key_id: string | null;
  correlation_id: string | null;
  source_ip: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  created_at: string;
}

/** 被记录的一次请求：断言接线形态用。 */
export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  /** 已 JSON.parse 的请求体；没有请求体时为 undefined。 */
  body: unknown;
  authorization: string | null;
  contentType: string | null;
}

interface HandleContext {
  method: string;
  path: string;
  query: URLSearchParams;
  requestId: string;
}

type Role = 'admin' | 'ops';

/** OpenAI 兼容错误对象（components/schemas/Error）。 */
export function errorBody(code: string, message: string, requestId: string): Record<string, unknown> {
  return {
    error: {
      message,
      type: code.startsWith('internal') || code === 'admission_store_unavailable' ? 'service_error' : 'invalid_request_error',
      code,
      request_id: requestId,
    },
  };
}

export function jsonResponse(status: number, body: unknown, requestId = 'req_fake'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'x-request-id': requestId,
      'x-oneapi-request-id': requestId,
    },
  });
}

const CALLER_ID_PATTERN = /^[a-z][a-z0-9-]{2,63}$/;
const CREATE_FIELDS: ReadonlySet<string> = new Set([
  'callerId', 'displayName', 'owner', 'status', 'rpmLimit', 'maxConcurrency', 'allowedCidrs', 'modelPatterns',
]);
const UPDATE_FIELDS: ReadonlySet<string> = new Set([...CREATE_FIELDS].filter((k) => k !== 'callerId'));
const AUDIT_QUERY_FIELDS: ReadonlySet<string> = new Set(['caller_id', 'action', 'from', 'to', 'limit']);
const AUDIT_QUERY_LIMIT_MAX = 200;

class Rejection {
  constructor(readonly status: number, readonly code: string, readonly message: string) {}
}

function invalidInput(message: string): Rejection {
  return new Rejection(400, 'invalid_caller_input', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw invalidInput(`${field} must be a non-empty string`);
  return value;
}

function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw invalidInput(`${field} must be a positive integer (1..2147483647)`);
  }
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw invalidInput(`${field} must be an array of strings`);
  }
  return value as string[];
}

/** 创建载荷校验：结果字段转成线格式（snake_case），与真实服务落库形态一致。 */
function validateCreate(body: Record<string, unknown>): Omit<FakeCaller, 'created_at' | 'updated_at'> {
  for (const key of Object.keys(body)) {
    if (!CREATE_FIELDS.has(key)) throw invalidInput(`caller input rejected: field '${key}' is not accepted`);
  }
  const callerId = nonEmptyString(body.callerId, 'caller_id');
  if (!CALLER_ID_PATTERN.test(callerId)) throw invalidInput('caller_id must match ^[a-z][a-z0-9-]{2,63}$');
  const status = body.status === undefined ? 'enabled' : body.status;
  if (status !== 'enabled' && status !== 'disabled') throw invalidInput('status must be enabled or disabled');
  return {
    caller_id: callerId,
    display_name: nonEmptyString(body.displayName, 'display_name'),
    owner: nonEmptyString(body.owner, 'owner'),
    status,
    rpm_limit: positiveInt(body.rpmLimit, 'rpm_limit'),
    max_concurrency: positiveInt(body.maxConcurrency, 'max_concurrency'),
    allowed_cidrs: body.allowedCidrs === undefined ? [] : cidrList(body.allowedCidrs),
    model_patterns: body.modelPatterns === undefined ? [] : stringArray(body.modelPatterns, 'modelPatterns'),
  };
}

/** 部分更新载荷校验：至少一个字段，callerId 不可改。返回线格式字段。 */
function validateUpdate(body: Record<string, unknown>): Partial<FakeCaller> & { model_patterns?: string[] } {
  for (const key of Object.keys(body)) {
    if (!UPDATE_FIELDS.has(key)) {
      throw invalidInput(
        key === 'callerId' ? 'caller_id cannot be changed after creation' : `caller input rejected: field '${key}' is not accepted`,
      );
    }
  }
  const patch: Partial<FakeCaller> = {};
  if (body.displayName !== undefined) patch.display_name = nonEmptyString(body.displayName, 'display_name');
  if (body.owner !== undefined) patch.owner = nonEmptyString(body.owner, 'owner');
  if (body.status !== undefined) {
    if (body.status !== 'enabled' && body.status !== 'disabled') throw invalidInput('status must be enabled or disabled');
    patch.status = body.status as FakeCaller['status'];
  }
  if (body.rpmLimit !== undefined) patch.rpm_limit = positiveInt(body.rpmLimit, 'rpm_limit');
  if (body.maxConcurrency !== undefined) patch.max_concurrency = positiveInt(body.maxConcurrency, 'max_concurrency');
  if (body.allowedCidrs !== undefined) patch.allowed_cidrs = cidrList(body.allowedCidrs);
  if (body.modelPatterns !== undefined) (patch as { model_patterns?: string[] }).model_patterns = stringArray(body.modelPatterns, 'modelPatterns');
  if (Object.keys(patch).length === 0) throw invalidInput('update patch must contain at least one supported field');
  return patch;
}

const SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** IPv4 点分十进制或 CIDR 的严格形态；IPv6 只做粗略放行。与服务端一样拒绝 999.1.1.1 这类越界八位组。 */
function isCidrEntry(value: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/\d{1,2})?$/.exec(value);
  if (v4) {
    return v4.slice(1, 5).every((octet) => Number(octet) <= 255) && (v4[5] === undefined || Number(v4[5].slice(1)) <= 32);
  }
  return /^[0-9A-Fa-f:]+(\/\d{1,3})?$/.test(value);
}

function cidrList(value: unknown): string[] {
  const list = stringArray(value, 'allowedCidrs');
  for (const entry of list) {
    if (!isCidrEntry(entry)) {
      throw invalidInput(`allowedCidrs entry must be a valid IP or CIDR, got ${JSON.stringify(entry)}`);
    }
  }
  return list;
}

/** 与 services/seat-router/src/callers/api-keys.ts 同形态：sk-seat-<uuid 去连字符>.<43 位随机串>。 */
function mintKeyMaterial(seq: number): { keyId: string; secret: string; prefix: string } {
  const keyId = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
  const random = Array.from({ length: 43 }, () => SECRET_ALPHABET[Math.floor(Math.random() * SECRET_ALPHABET.length)]).join('');
  return {
    keyId,
    secret: `sk-seat-${keyId.replaceAll('-', '')}.${random}`,
    prefix: `sk-seat-${random.slice(0, 8)}`,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function defaultSeed(): { callers: FakeCaller[]; keys: FakeKey[]; audit: FakeAuditEvent[] } {
  const callers: FakeCaller[] = [
    {
      caller_id: 'caller-alpha',
      display_name: '生产实例',
      owner: '平台组',
      status: 'enabled',
      rpm_limit: 600,
      max_concurrency: 40,
      allowed_cidrs: ['10.0.0.0/8'],
      created_at: '2026-12-18T02:00:00.000Z',
      updated_at: '2026-12-22T02:30:00.000Z',
      model_patterns: ['agy-gemini-*', 'ge-assistant-*'],
    },
    {
      caller_id: 'caller-beta',
      display_name: '研发测试',
      owner: '测试组',
      status: 'disabled',
      rpm_limit: 120,
      max_concurrency: 8,
      allowed_cidrs: [],
      created_at: '2026-12-19T01:00:00.000Z',
      updated_at: '2026-12-20T01:00:00.000Z',
      model_patterns: ['ge-assistant-*'],
    },
  ];
  const keys: FakeKey[] = [
    {
      key_id: '11111111-1111-4111-8111-111111111111',
      caller_id: 'caller-alpha',
      key_prefix: 'sk-seat-Alpha001',
      status: 'active',
      expires_at: null,
      last_used_at: '2026-12-23T01:02:03.000Z',
      created_at: '2026-12-18T02:00:00.000Z',
      revoked_at: null,
    },
    {
      key_id: '22222222-2222-4222-8222-222222222222',
      caller_id: 'caller-alpha',
      key_prefix: 'sk-seat-Alpha002',
      status: 'active',
      expires_at: null,
      last_used_at: null,
      created_at: '2026-12-22T02:30:00.000Z',
      revoked_at: null,
    },
    {
      key_id: '33333333-3333-4333-8333-333333333333',
      caller_id: 'caller-beta',
      key_prefix: 'sk-seat-Beta0001',
      status: 'revoked',
      expires_at: null,
      last_used_at: '2026-12-20T01:00:00.000Z',
      created_at: '2026-12-19T01:00:00.000Z',
      revoked_at: '2026-12-20T01:00:00.000Z',
    },
  ];
  const audit: FakeAuditEvent[] = [
    {
      audit_id: '1',
      actor: 'admin:0a1b2c3d',
      actor_role: 'admin',
      action: 'caller.create',
      caller_id: 'caller-alpha',
      key_id: null,
      correlation_id: 'req_seed_0001',
      source_ip: '10.0.0.9',
      before: null,
      after: { callerId: 'caller-alpha', displayName: '生产实例' },
      created_at: '2026-12-18T02:00:00.000Z',
    },
  ];
  return { callers, keys, audit };
}

/** 假管理 API 实例：安装后接管全局 fetch。 */
export interface FakeAdminApi {
  fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;
  /** 按到达顺序记录的请求。 */
  requests: RecordedRequest[];
  callers: Map<string, FakeCaller>;
  keys: FakeKey[];
  audit: FakeAuditEvent[];
  /** 故障注入：键为 `${method} ${path}`，值为应答工厂；删除前对该路由一直生效。 */
  failures: Map<string, () => Response>;
  /** 签发过的全部明文 key，供测试断言「明文只在一次性区域出现」。 */
  issuedSecrets: string[];
  /** token 到角色的映射。测试可改动它，模拟凭证中途失效或被降为只读。 */
  tokens: Map<string, Role>;
  /** 卸载：恢复全局 fetch 并清空记录。 */
  uninstall(): void;
}

/**
 * 安装假管理 API 并返回操作句柄。默认预置两个接入方（caller-alpha 启用、caller-beta 停用）。
 * 管理员凭证 ADMIN_TOKEN，只读凭证 OPS_TOKEN。
 */
export function installFakeAdminApi(): FakeAdminApi {
  const seed = defaultSeed();
  const callers = new Map(seed.callers.map((c) => [c.caller_id, c]));
  const keys: FakeKey[] = seed.keys.map((k) => ({ ...k }));
  const audit: FakeAuditEvent[] = seed.audit.map((a) => ({ ...a }));
  const requests: RecordedRequest[] = [];
  const failures = new Map<string, () => Response>();
  const issuedSecrets: string[] = [];
  const tokens = new Map<string, Role>([
    [ADMIN_TOKEN, 'admin'],
    [OPS_TOKEN, 'ops'],
  ]);
  let seq = 100;
  let auditSeq = seed.audit.length;

  const summaryDto = (c: FakeCaller): Record<string, unknown> => ({
    caller_id: c.caller_id,
    display_name: c.display_name,
    owner: c.owner,
    status: c.status,
    rpm_limit: c.rpm_limit,
    max_concurrency: c.max_concurrency,
    allowed_cidrs: c.allowed_cidrs,
    created_at: c.created_at,
    updated_at: c.updated_at,
  });
  const detailDto = (c: FakeCaller): Record<string, unknown> => ({ ...summaryDto(c), model_patterns: c.model_patterns });
  const keyDto = (k: FakeKey): Record<string, unknown> => ({
    key_id: k.key_id,
    caller_id: k.caller_id,
    key_prefix: k.key_prefix,
    status: k.status,
    expires_at: k.expires_at,
    last_used_at: k.last_used_at,
    created_at: k.created_at,
    revoked_at: k.revoked_at,
  });

  const authenticate = (authorization: string | null): Role => {
    const presented = authorization !== null ? /^Bearer (\S+)$/.exec(authorization)?.[1] : undefined;
    const role = presented !== undefined ? tokens.get(presented) : undefined;
    if (role !== undefined) return role;
    throw new Rejection(401, 'admin_unauthorized', 'admin credentials required');
  };

  const requireCaller = (callerId: string): FakeCaller => {
    const caller = callers.get(callerId);
    if (!caller) throw new Rejection(404, 'caller_not_found', `caller '${callerId}' does not exist`);
    return caller;
  };

  const appendAudit = (role: Role, action: string, callerId: string | null, keyId: string | null, requestId: string, after: Record<string, unknown>, before: Record<string, unknown> | null = null): void => {
    auditSeq += 1;
    audit.unshift({
      audit_id: String(auditSeq),
      actor: `${role}:0a1b2c3d`,
      actor_role: role,
      action,
      caller_id: callerId,
      key_id: keyId,
      correlation_id: requestId,
      source_ip: '10.0.0.9',
      before,
      after,
      created_at: nowIso(),
    });
  };

  const handle = async (ctx: HandleContext, authorization: string | null, rawBody: string | null, contentType: string | null): Promise<Response> => {
    const { method, path, query, requestId } = ctx;
    const ok = (status: number, body: unknown) => jsonResponse(status, body, requestId);
    try {
      const failure = failures.get(`${method} ${path}`);
      if (failure) return failure();

      const role = authenticate(authorization);
      let body: unknown;
      if (rawBody !== null) {
        if (contentType === null || !contentType.startsWith('application/json')) {
          throw new Rejection(415, 'invalid_request', 'invalid request');
        }
        body = JSON.parse(rawBody);
      }
      const requireAdmin = (): void => {
        if (role !== 'admin') throw new Rejection(403, 'admin_forbidden', 'ops credentials are read-only; admin role required');
      };

      let m: RegExpExecArray | null;

      if (method === 'GET' && path === '/admin/v1/callers') {
        return ok(200, { callers: [...callers.values()].map(summaryDto) });
      }

      if (method === 'POST' && path === '/admin/v1/callers') {
        requireAdmin();
        if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
        if (callers.has(String(body.callerId))) throw new Rejection(409, 'caller_conflict', `caller_id '${String(body.callerId)}' already exists`);
        const created: FakeCaller = { ...validateCreate(body), created_at: nowIso(), updated_at: nowIso() };
        callers.set(created.caller_id, created);
        appendAudit(role, 'caller.create', created.caller_id, null, requestId, { callerId: created.caller_id, displayName: created.display_name });
        return ok(201, detailDto(created));
      }

      if ((m = /^\/admin\/v1\/callers\/([^/]+)$/.exec(path))) {
        const callerId = decodeURIComponent(m[1] ?? '');
        if (method === 'GET') {
          return ok(200, detailDto(requireCaller(callerId)));
        }
        if (method === 'PATCH') {
          requireAdmin();
          if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
          const caller = requireCaller(callerId);
          const patch = validateUpdate(body);
          const before: Record<string, unknown> = summaryDto(caller);
          Object.assign(caller, patch);
          caller.updated_at = nowIso();
          appendAudit(role, 'caller.update', callerId, null, requestId, summaryDto(caller), before);
          return ok(200, detailDto(caller));
        }
        if (method === 'DELETE') {
          requireAdmin();
          throw new Rejection(409, 'caller_delete_not_allowed', 'physical delete is not allowed; deactivate the caller instead (停用: PATCH status="disabled")');
        }
      }

      if ((m = /^\/admin\/v1\/callers\/([^/]+)\/keys$/.exec(path))) {
        const callerId = decodeURIComponent(m[1] ?? '');
        // 存在性校验：未知接入方返回 404 caller_not_found
        requireCaller(callerId);
        if (method === 'GET') {
          return ok(200, { keys: keys.filter((k) => k.caller_id === callerId).map(keyDto) });
        }
        if (method === 'POST') {
          requireAdmin();
          if (!isRecord(body)) throw new Rejection(422, 'invalid_request_body', 'request body must be a JSON object with fields of valid JSON types');
          for (const key of Object.keys(body)) {
            if (key !== 'expiresAt') throw new Rejection(422, 'invalid_request_body', `request body rejected: field '${key}' is not accepted`);
          }
          if (body.expiresAt !== undefined) {
            const expiry = typeof body.expiresAt === 'string' ? new Date(body.expiresAt) : new Date(NaN);
            if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.now()) {
              throw new Rejection(400, 'invalid_key_input', 'expiresAt must be in the future');
            }
          }
          const material = mintKeyMaterial(++seq);
          issuedSecrets.push(material.secret);
          const created: FakeKey = {
            key_id: material.keyId,
            caller_id: callerId,
            key_prefix: material.prefix,
            status: 'active',
            expires_at: body.expiresAt !== undefined ? new Date(body.expiresAt as string).toISOString() : null,
            last_used_at: null,
            created_at: nowIso(),
            revoked_at: null,
          };
          keys.push(created);
          appendAudit(role, 'key.create', callerId, created.key_id, requestId, { keyId: created.key_id, keyPrefix: created.key_prefix });
          return ok(201, { ...keyDto(created), secret: material.secret });
        }
      }

      if ((m = /^\/admin\/v1\/callers\/([^/]+)\/keys\/([^/]+)\/revoke$/.exec(path)) && method === 'POST') {
        requireAdmin();
        const callerId = decodeURIComponent(m[1] ?? '');
        requireCaller(callerId);
        const keyId = decodeURIComponent(m[2] ?? '');
        const key = keys.find((k) => k.key_id === keyId && k.caller_id === callerId && k.status === 'active');
        if (!key) throw new Rejection(404, 'key_not_found', `no active key '${keyId}' for caller '${callerId}'`);
        key.status = 'revoked';
        key.revoked_at = nowIso();
        appendAudit(role, 'key.revoke', callerId, keyId, requestId, keyDto(key), { ...keyDto(key), status: 'active', revoked_at: null });
        return ok(200, keyDto(key));
      }

      if (method === 'GET' && path === '/admin/v1/audit') {
        requireAdmin();
        for (const name of query.keys()) {
          if (!AUDIT_QUERY_FIELDS.has(name)) throw new Rejection(400, 'invalid_audit_query', 'invalid audit query parameters');
        }
        const limitText = query.get('limit');
        const limit = limitText === null ? 50 : Number(limitText);
        if (!Number.isInteger(limit) || limit < 1 || limit > AUDIT_QUERY_LIMIT_MAX) {
          throw new Rejection(400, 'invalid_audit_query', 'invalid audit query parameters');
        }
        return ok(200, { events: audit.slice(0, limit) });
      }

      throw new Rejection(404, 'invalid_request', 'route not found');
    } catch (error) {
      if (error instanceof Rejection) {
        return jsonResponse(error.status, errorBody(error.code, error.message, requestId), requestId);
      }
      throw error;
    }
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://localhost:3000/');
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === 'string' ? init.body : null;
    const authorization = headers.get('authorization');
    requests.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: rawBody !== null ? JSON.parse(rawBody) : undefined,
      authorization,
      contentType: headers.get('content-type'),
    });
    seq += 1;
    return handle(
      { method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname, query: url.searchParams, requestId: `req_fake_${seq}` },
      authorization,
      rawBody,
      headers.get('content-type'),
    );
  });

  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    requests,
    callers,
    keys,
    audit,
    failures,
    issuedSecrets,
    tokens,
    uninstall(): void {
      vi.unstubAllGlobals();
    },
  };
}

/** 取某条路由的请求记录。 */
export function requestsTo(api: FakeAdminApi, method: string, path: string): RecordedRequest[] {
  return api.requests.filter((r) => r.method === method && r.path === path);
}
