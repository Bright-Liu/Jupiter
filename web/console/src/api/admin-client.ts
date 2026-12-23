import { clearAdminToken, demoteToReadOnly, getAdminToken } from './admin-session.js';
import {
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminTokenRequiredError,
  describeAdminError,
} from './admin-errors.js';

/**
 * 管理 API 客户端（task 2.2）。
 *
 * 路径、方法、请求体与响应形态严格按 shared/contracts/openapi/admin-api.yaml：
 * - 凭证只走 Authorization: Bearer 头，与接入方 APIKey（sk-seat-…）体系独立；
 * - 请求体字段是 camelCase（callerId、rpmLimit、expiresAt），响应体是 snake_case，
 *   响应在本文件边界处转成 camelCase；
 * - 物理删除恒返回 409 caller_delete_not_allowed，客户端不提供也不发起该操作。
 */

/** 审计查询条数上限。契约规定 limit 缺省 50、最大 200。 */
export const ADMIN_API_AUDIT_LIMIT_MAX = 200;

/** 客户端能发起的 HTTP 方法。物理删除恒被服务端拒绝，故意不在此列。 */
type Method = 'GET' | 'POST' | 'PATCH';

/**
 * 调用清单：每条对应 admin-api.yaml 的一个操作。
 * 契约对齐测试把本表与文档的路径、方法双向比对。
 */
export const ADMIN_OPERATIONS = {
  listCallers: { method: 'GET', path: '/admin/v1/callers' },
  createCaller: { method: 'POST', path: '/admin/v1/callers' },
  getCaller: { method: 'GET', path: '/admin/v1/callers/{callerId}' },
  updateCaller: { method: 'PATCH', path: '/admin/v1/callers/{callerId}' },
  listKeys: { method: 'GET', path: '/admin/v1/callers/{callerId}/keys' },
  createKey: { method: 'POST', path: '/admin/v1/callers/{callerId}/keys' },
  revokeKey: { method: 'POST', path: '/admin/v1/callers/{callerId}/keys/{keyId}/revoke' },
  listAudit: { method: 'GET', path: '/admin/v1/audit' },
} as const satisfies Record<string, { method: Method; path: string }>;

// ---------- 线格式类型（snake_case 响应转成 camelCase 后的形态） ----------

export type CallerStatus = 'enabled' | 'disabled';
export type KeyStatus = 'active' | 'revoked';

/** 接入方列表项（components/schemas/CallerSummary），不含模型授权。 */
export interface CallerSummary {
  callerId: string;
  displayName: string;
  owner: string;
  status: CallerStatus;
  rpmLimit: number;
  maxConcurrency: number;
  /** 来源 IP 白名单（精确 IP 或 CIDR）；空数组表示不限制。 */
  allowedCidrs: string[];
  createdAt: string;
  updatedAt: string;
}

/** 接入方详情（components/schemas/CallerDetail）：列表项字段加模型授权列表。 */
export interface CallerDetail extends CallerSummary {
  /** 模型授权：精确模型名或以单个 * 结尾的前缀；空列表表示全部拒绝。 */
  modelPatterns: string[];
}

/** 创建接入方的请求体（components/schemas/CreateCallerInput）。 */
export interface CreateCallerInput {
  callerId: string;
  displayName: string;
  owner: string;
  status?: CallerStatus;
  rpmLimit: number;
  maxConcurrency: number;
  allowedCidrs?: string[];
  modelPatterns?: string[];
}

/** 部分更新接入方的请求体（components/schemas/UpdateCallerInput）：至少一个字段，callerId 不可改。 */
export type UpdateCallerInput = Partial<Omit<CreateCallerInput, 'callerId'>>;

/** key 元数据（components/schemas/KeyMeta）：不含哈希与明文。 */
export interface KeyMeta {
  keyId: string;
  callerId: string;
  keyPrefix: string;
  status: KeyStatus;
  /** null 表示永不过期。 */
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

/** 创建 key 的一次性响应（components/schemas/KeyCreated）：secret 只在本次出现。 */
export interface KeyCreated extends Omit<KeyMeta, 'lastUsedAt' | 'revokedAt'> {
  secret: string;
}

/** 创建 key 的请求体（components/schemas/CreateKeyInput）。 */
export interface CreateKeyInput {
  /** 过期时刻，ISO 8601 带时区；省略表示永不过期。必须是未来时刻。 */
  expiresAt?: string;
}

/** 管理操作审计事件（components/schemas/AuditEvent）。 */
export interface AuditEvent {
  auditId: string;
  actor: string;
  actorRole: string;
  action: string;
  callerId: string | null;
  keyId: string | null;
  correlationId: string | null;
  sourceIp: string | null;
  createdAt: string;
}

/** 审计查询条件。查询参数在线格式里是 snake_case，由本客户端转换。 */
export interface AuditQuery {
  callerId?: string;
  action?: string;
  from?: string;
  to?: string;
  /** 返回条数上限，1 到 200；不传时由服务端取缺省值 50。 */
  limit?: number;
}

// ---------- 请求 ----------

/** 管理 API 的路径前缀。VITE_ADMIN_API_BASE 未配置时按同源相对路径请求。 */
export function adminApiBaseUrl(): string {
  return (import.meta.env.VITE_ADMIN_API_BASE ?? '').replace(/\/+$/, '');
}

interface RequestOptions {
  pathParams?: Record<string, string>;
  body?: object;
  query?: Record<string, string>;
}

/** 把路径模板的占位符替换成编码后的参数值：/admin/v1/callers/{callerId}。 */
function fillPath(template: string, params: Record<string, string> = {}): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = params[name];
    if (value === undefined) throw new AdminProtocolError(`路径参数缺失：${name}`);
    return encodeURIComponent(value);
  });
}

function buildUrl(path: string, query?: Record<string, string>): string {
  const search = query !== undefined ? new URLSearchParams(query).toString() : '';
  const prefix = adminApiBaseUrl();
  return `${prefix}${path}${search.length > 0 ? `?${search}` : ''}`;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new AdminProtocolError('成功响应不是 JSON');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把错误响应转成 AdminApiError，并联动会话：401 清凭证，ops 越权降为只读。 */
async function toAdminApiError(response: Response): Promise<AdminApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // 错误体不是 JSON（如网关返回的 HTML 页）：按没有错误码处理，状态照常保留
  }
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const code = typeof error?.code === 'string' ? error.code : null;
  const serverMessage = typeof error?.message === 'string' ? error.message : '';
  const requestId =
    typeof error?.request_id === 'string' ? error.request_id : response.headers.get('x-request-id');
  const failure = new AdminApiError(response.status, code, requestId, serverMessage);

  if (failure.status === 401 && failure.code === 'admin_unauthorized') {
    // 凭证被管理 API 拒绝：立刻从内存清除，页面回到重新输入
    clearAdminToken(describeAdminError(failure));
  } else if (failure.code === 'admin_forbidden') {
    // ops 凭证触碰了仅 admin 可用的操作：降级为只读视图
    demoteToReadOnly();
  }
  return failure;
}

async function adminRequest(
  operation: (typeof ADMIN_OPERATIONS)[keyof typeof ADMIN_OPERATIONS],
  options: RequestOptions = {},
): Promise<unknown> {
  const token = getAdminToken();
  if (token === null) throw new AdminTokenRequiredError();

  const url = buildUrl(fillPath(operation.path, options.pathParams), options.query);
  const hasBody = options.body !== undefined;
  let response: Response;
  try {
    response = await fetch(url, {
      method: operation.method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(options.body) : undefined,
      // 凭证只来自 Bearer 头；带一次性明文的响应不得进入缓存
      credentials: 'omit',
      cache: 'no-store',
    });
  } catch (cause) {
    throw new AdminNetworkError(cause);
  }
  if (!response.ok) {
    throw await toAdminApiError(response);
  }
  return readJson(response);
}

// ---------- 响应形态守卫 ----------

function expectRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new AdminProtocolError(`${what} 不是 JSON 对象`);
  return value;
}

function expectArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new AdminProtocolError(`${what} 不是数组`);
  return value;
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new AdminProtocolError(`字段 ${field} 缺失或不是字符串`);
  return value;
}

function expectOptionalString(value: unknown, field: string): string | null {
  return value === null ? null : expectString(value, field);
}

function expectNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new AdminProtocolError(`字段 ${field} 缺失或不是数字`);
  return value;
}

function expectStringArray(value: unknown, field: string): string[] {
  return expectArray(value, `字段 ${field}`).map((item) => expectString(item, field));
}

function expectOneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  const text = expectString(value, field);
  if (!(allowed as readonly string[]).includes(text)) throw new AdminProtocolError(`字段 ${field} 的取值 ${text} 不在契约枚举内`);
  return text as T;
}

const CALLER_STATUSES: readonly CallerStatus[] = ['enabled', 'disabled'];
const KEY_STATUSES: readonly KeyStatus[] = ['active', 'revoked'];

function toCallerSummary(value: unknown): CallerSummary {
  const row = expectRecord(value, '接入方记录');
  return {
    callerId: expectString(row.caller_id, 'caller_id'),
    displayName: expectString(row.display_name, 'display_name'),
    owner: expectString(row.owner, 'owner'),
    status: expectOneOf(row.status, 'status', CALLER_STATUSES),
    rpmLimit: expectNumber(row.rpm_limit, 'rpm_limit'),
    maxConcurrency: expectNumber(row.max_concurrency, 'max_concurrency'),
    allowedCidrs: expectStringArray(row.allowed_cidrs, 'allowed_cidrs'),
    createdAt: expectString(row.created_at, 'created_at'),
    updatedAt: expectString(row.updated_at, 'updated_at'),
  };
}

function toCallerDetail(value: unknown): CallerDetail {
  const summary = toCallerSummary(value);
  const row = expectRecord(value, '接入方详情');
  return { ...summary, modelPatterns: expectStringArray(row.model_patterns, 'model_patterns') };
}

function toKeyMeta(value: unknown): KeyMeta {
  const row = expectRecord(value, 'key 元数据');
  return {
    keyId: expectString(row.key_id, 'key_id'),
    callerId: expectString(row.caller_id, 'caller_id'),
    keyPrefix: expectString(row.key_prefix, 'key_prefix'),
    status: expectOneOf(row.status, 'status', KEY_STATUSES),
    expiresAt: expectOptionalString(row.expires_at, 'expires_at'),
    lastUsedAt: expectOptionalString(row.last_used_at, 'last_used_at'),
    createdAt: expectString(row.created_at, 'created_at'),
    revokedAt: expectOptionalString(row.revoked_at, 'revoked_at'),
  };
}

function toAuditEvent(value: unknown): AuditEvent {
  const row = expectRecord(value, '审计事件');
  return {
    auditId: expectString(row.audit_id, 'audit_id'),
    actor: expectString(row.actor, 'actor'),
    actorRole: expectString(row.actor_role, 'actor_role'),
    action: expectString(row.action, 'action'),
    callerId: expectOptionalString(row.caller_id, 'caller_id'),
    keyId: expectOptionalString(row.key_id, 'key_id'),
    correlationId: expectOptionalString(row.correlation_id, 'correlation_id'),
    sourceIp: expectOptionalString(row.source_ip, 'source_ip'),
    createdAt: expectString(row.created_at, 'created_at'),
  };
}

// ---------- 操作 ----------

/** 接入方列表（不含模型授权）。admin 与 ops 均可调用。 */
export async function listCallers(): Promise<CallerSummary[]> {
  const body = expectRecord(await adminRequest(ADMIN_OPERATIONS.listCallers), '接入方列表响应');
  return expectArray(body.callers, 'callers').map(toCallerSummary);
}

/** 接入方详情，含模型授权列表。 */
export async function getCaller(callerId: string): Promise<CallerDetail> {
  return toCallerDetail(await adminRequest(ADMIN_OPERATIONS.getCaller, { pathParams: { callerId } }));
}

/** 创建接入方（含初始模型授权）。caller_id 重复时服务端返回 409 caller_conflict。 */
export async function createCaller(input: CreateCallerInput): Promise<CallerDetail> {
  return toCallerDetail(await adminRequest(ADMIN_OPERATIONS.createCaller, { body: input }));
}

/** 部分更新接入方。停用即传入 { status: 'disabled' }。 */
export async function updateCaller(callerId: string, patch: UpdateCallerInput): Promise<CallerDetail> {
  return toCallerDetail(
    await adminRequest(ADMIN_OPERATIONS.updateCaller, { pathParams: { callerId }, body: patch }),
  );
}

/** 接入方名下的全部 key 元数据，含已吊销与已过期的行。 */
export async function listKeys(callerId: string): Promise<KeyMeta[]> {
  const body = expectRecord(
    await adminRequest(ADMIN_OPERATIONS.listKeys, { pathParams: { callerId } }),
    'key 列表响应',
  );
  return expectArray(body.keys, 'keys').map(toKeyMeta);
}

/** 创建 key。明文 secret 只在本次响应出现一次。 */
export async function createKey(callerId: string, input: CreateKeyInput): Promise<KeyCreated> {
  // 契约要求请求体必填：没有过期时刻时也必须发送一个空对象
  const body = input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {};
  const row = expectRecord(
    await adminRequest(ADMIN_OPERATIONS.createKey, { pathParams: { callerId }, body }),
    'key 创建响应',
  );
  const meta = toKeyMeta({ ...row, last_used_at: null, revoked_at: null });
  return {
    keyId: meta.keyId,
    callerId: meta.callerId,
    keyPrefix: meta.keyPrefix,
    status: meta.status,
    expiresAt: meta.expiresAt,
    createdAt: meta.createdAt,
    secret: expectString(row.secret, 'secret'),
  };
}

/** 吊销 key。单向：只有 active 的 key 可吊销，否则服务端返回 404 key_not_found。 */
export async function revokeKey(callerId: string, keyId: string): Promise<KeyMeta> {
  return toKeyMeta(
    await adminRequest(ADMIN_OPERATIONS.revokeKey, { pathParams: { callerId, keyId } }),
  );
}

/** 管理操作审计查询。仅 admin 可调用，ops 凭证得到 403 admin_forbidden。 */
export async function listAudit(query: AuditQuery = {}): Promise<AuditEvent[]> {
  const wireQuery: Record<string, string> = {};
  if (query.callerId !== undefined) wireQuery.caller_id = query.callerId;
  if (query.action !== undefined) wireQuery.action = query.action;
  if (query.from !== undefined) wireQuery.from = query.from;
  if (query.to !== undefined) wireQuery.to = query.to;
  if (query.limit !== undefined) {
    const limit = Math.trunc(query.limit);
    wireQuery.limit = String(Math.min(Math.max(1, limit), ADMIN_API_AUDIT_LIMIT_MAX));
  }
  const body = expectRecord(await adminRequest(ADMIN_OPERATIONS.listAudit, { query: wireQuery }), '审计查询响应');
  return expectArray(body.events, 'events').map(toAuditEvent);
}
