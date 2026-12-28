import { IDENTITY_STATE_VALUES, type IdentityState } from '@jupiter/contracts';

import {
  AdminProtocolError,
} from './admin-errors.js';
import { ADMIN_PLANE_RULES, adminApiBaseUrl } from './admin-client.js';
import {
  bearerJsonRequest,
  expectArray,
  expectNumber,
  expectOneOf,
  expectOptionalString,
  expectRecord,
  expectString,
  isRecord,
  type PlaneRules,
} from './transport.js';
import {
  BREAKER_EVENT_KINDS,
  type BreakerStatus,
  type IdentityAdminRow,
  type PolicyRecord,
  type SchedulingEventRow,
  type SchedulingEventsQuery,
  type SchedulingStateQuery,
  type SchedulingStateRow,
} from './types.js';

/**
 * 调度侧 live 客户端（complete-console-operations task 1.1）。
 *
 * 端点与方法严格对齐 services/seat-router/src/admin/scheduling-routes.ts:171-242：
 * - GET /admin/v1/identities（reader，无分页）
 * - GET/PATCH /admin/v1/scheduling/policy（读 reader、写 admin）
 * - GET /admin/v1/scheduling/state（reader；query identity_id/state/channel/limit/offset）
 * - GET /admin/v1/scheduling/events（reader；query identity_id/kind/limit/offset）
 * - POST /admin/v1/scheduling/breakers/:scope/restore（admin；scope=pool|channel:channel2）
 *
 * snake_case 响应在本文件边界转成 camelCase（types.ts 投影类型），字段白名单
 * 与路由 DTO 一一对应；枚举用 expectOneOf 与 contracts 七态对齐，未知枚举按
 * 协议错误处理，不静默渲染。查询参数在线格式是 snake_case，请求体是 camelCase
 * （与 admin-client 约定一致）。ops 写请求得到 403 admin_forbidden，由传输层
 * 降级只读会话。
 */

/** 调度状态查询的条数上限（服务端 zod：1..200，缺省 50）。 */
export const SCHEDULING_QUERY_LIMIT_MAX = 200;

/** 把投影查询的 limit/offset 夹到服务端允许域，避免 400 invalid_scheduling_query。 */
export function clampSchedulingLimit(limit: number): number {
  return Math.min(Math.max(1, Math.trunc(limit)), SCHEDULING_QUERY_LIMIT_MAX);
}

async function schedulingRequest(options: {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  query?: Record<string, string>;
  body?: object;
  signal?: AbortSignal;
}): Promise<unknown> {
  return bearerJsonRequest({
    baseUrl: adminApiBaseUrl(),
    method: options.method,
    path: options.path,
    query: options.query,
    body: options.body,
    rules: ADMIN_PLANE_RULES as PlaneRules,
    signal: options.signal,
  });
}

// ---------- 投影（snake_case DTO → camelCase 行类型） ----------

/** identityDto 十六字段白名单（scheduling-routes.ts:53-73）。 */
export function toIdentityAdminRow(value: unknown): IdentityAdminRow {
  const row = expectRecord(value, '身份记录');
  return {
    identityId: expectString(row.identity_id, 'identity_id'),
    channel: expectString(row.channel, 'channel'),
    projectRef: expectString(row.project_ref, 'project_ref'),
    credentialRef: expectString(row.credential_ref, 'credential_ref'),
    allowedModels: expectStringArrayField(row.allowed_models, 'allowed_models'),
    maxConcurrency: expectNumber(row.max_concurrency, 'max_concurrency'),
    enabled: expectBoolean(row.enabled, 'enabled'),
    tosFrozen: expectBoolean(row.tos_frozen, 'tos_frozen'),
    cooldownUntil: expectOptionalString(row.cooldown_until, 'cooldown_until'),
    quotaExhausted: expectBoolean(row.quota_exhausted, 'quota_exhausted'),
    notes: expectOptionalString(row.notes, 'notes'),
    createdAt: expectString(row.created_at, 'created_at'),
    updatedAt: expectString(row.updated_at, 'updated_at'),
    state: expectOptionalState(row.state, 'state'),
    pod: expectOptionalString(row.pod, 'pod'),
    inflight: expectOptionalNumber(row.inflight, 'inflight'),
  };
}

/** schedulingStateDto 十字段白名单（scheduling-routes.ts:89-102）。 */
export function toSchedulingStateRow(value: unknown): SchedulingStateRow {
  const row = expectRecord(value, '调度状态行');
  return {
    identityId: expectString(row.identity_id, 'identity_id'),
    channel: expectString(row.channel, 'channel'),
    state: expectOneOf(row.state, 'state', IDENTITY_STATE_VALUES),
    pod: expectOptionalString(row.pod, 'pod'),
    inflight: expectOptionalNumber(row.inflight, 'inflight'),
    maxConcurrency: expectOptionalNumber(row.max_concurrency, 'max_concurrency'),
    allowedModels: expectOptionalStringArray(row.allowed_models, 'allowed_models'),
    cooldownUntil: expectOptionalString(row.cooldown_until, 'cooldown_until'),
    quotaExhausted: expectOptionalBoolean(row.quota_exhausted, 'quota_exhausted'),
    lastErrorClass: expectOptionalString(row.last_error_class, 'last_error_class'),
  };
}

/** schedulingEventDto 十二字段白名单（scheduling-routes.ts:108-123）。 */
export function toSchedulingEventRow(value: unknown): SchedulingEventRow {
  const row = expectRecord(value, '调度事件行');
  return {
    eventId: expectNumber(row.event_id, 'event_id'),
    ts: expectString(row.ts, 'ts'),
    identityId: expectOptionalString(row.identity_id, 'identity_id'),
    callerId: expectOptionalString(row.caller_id, 'caller_id'),
    kind: expectString(row.kind, 'kind'),
    reason: expectOptionalString(row.reason, 'reason'),
    correlationId: expectOptionalString(row.correlation_id, 'correlation_id'),
    actor: expectOptionalString(row.actor, 'actor'),
    sourceIp: expectOptionalString(row.source_ip, 'source_ip'),
    beforeState: expectOptionalString(row.before_state, 'before_state'),
    afterState: expectOptionalString(row.after_state, 'after_state'),
    details: row.details === undefined || row.details === null ? {} : expectDetails(row.details, 'details'),
  };
}

/** policyDto 白名单（scheduling-routes.ts:76-83）；policy_data 必须是 JSON 对象。 */
export function toPolicyRecord(value: unknown): PolicyRecord {
  const row = expectRecord(value, '策略记录');
  const policyData = row.policy_data;
  if (!isRecord(policyData)) {
    throw new AdminProtocolError('字段 policy_data 缺失或不是 JSON 对象');
  }
  return {
    policyData: { ...policyData },
    version: expectNumber(row.version, 'version'),
    updatedBy: expectString(row.updated_by, 'updated_by'),
    updatedAt: expectString(row.updated_at, 'updated_at'),
  };
}

// ---------- 守卫的变体（transport 家族在本文件的补充，含可选值版） ----------

function expectBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new AdminProtocolError(`字段 ${field} 缺失或不是布尔值`);
  return value;
}

function expectStringArrayField(value: unknown, field: string): string[] {
  return expectArray(value, `字段 ${field}`).map((item) => expectString(item, field));
}

function expectOptionalStringArray(value: unknown, field: string): string[] | null {
  return value === null || value === undefined ? null : expectStringArrayField(value, field);
}

function expectOptionalBoolean(value: unknown, field: string): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'boolean') throw new AdminProtocolError(`字段 ${field} 缺失或不是布尔值`);
  return value;
}

function expectOptionalNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AdminProtocolError(`字段 ${field} 缺失或不是数字`);
  }
  return value;
}

function expectOptionalState(value: unknown, field: string): IdentityState | null {
  if (value === null || value === undefined) return null;
  return expectOneOf(value, field, IDENTITY_STATE_VALUES);
}

function expectDetails(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) throw new AdminProtocolError(`字段 ${field} 不是 JSON 对象`);
  return value;
}

// ---------- 查询 ----------

/** 身份全量列表（无分页；储备子视图与总览储备计数用）。 */
export async function fetchIdentities(signal?: AbortSignal): Promise<IdentityAdminRow[]> {
  const body = expectRecord(await schedulingRequest({ method: 'GET', path: '/admin/v1/identities', signal }), '身份列表响应');
  return expectArray(body.identities, 'identities').map(toIdentityAdminRow);
}

/**
 * 调度状态分页查询。state 不传 = 全部（七态混排）；limit 传 1..200。
 * 响应 { identities, total }，total 用于分页器。
 */
export async function fetchSchedulingState(
  query: SchedulingStateQuery,
  signal?: AbortSignal,
): Promise<{ rows: SchedulingStateRow[]; total: number }> {
  const wireQuery: Record<string, string> = {
    limit: String(clampSchedulingLimit(query.limit)),
    offset: String(Math.max(0, Math.trunc(query.offset))),
  };
  if (query.identityId !== undefined) wireQuery.identity_id = query.identityId;
  if (query.state !== undefined) wireQuery.state = query.state;
  if (query.channel !== undefined) wireQuery.channel = query.channel;
  const body = expectRecord(
    await schedulingRequest({ method: 'GET', path: '/admin/v1/scheduling/state', query: wireQuery, signal }),
    '调度状态响应',
  );
  return {
    rows: expectArray(body.identities, 'identities').map(toSchedulingStateRow),
    total: expectNumber(body.total, 'total'),
  };
}

/**
 * 调度事件分页查询。仓库层按 event_id 升序（bigserial，等价时间序）；
 * 告警页的流视图在页内反序展示，熔断重建按「取末页」策略取最新事件。
 */
export async function fetchSchedulingEvents(
  query: SchedulingEventsQuery,
  signal?: AbortSignal,
): Promise<{ events: SchedulingEventRow[]; total: number }> {
  const wireQuery: Record<string, string> = {
    limit: String(clampSchedulingLimit(query.limit)),
    offset: String(Math.max(0, Math.trunc(query.offset))),
  };
  if (query.identityId !== undefined) wireQuery.identity_id = query.identityId;
  if (query.kind !== undefined) wireQuery.kind = query.kind;
  const body = expectRecord(
    await schedulingRequest({ method: 'GET', path: '/admin/v1/scheduling/events', query: wireQuery, signal }),
    '调度事件响应',
  );
  return {
    events: expectArray(body.events, 'events').map(toSchedulingEventRow),
    total: expectNumber(body.total, 'total'),
  };
}

/** 读当前调度策略：服务端尚未写入策略时 policy 为 null（页面显示空态而非报错）。 */
export async function fetchSchedulingPolicy(signal?: AbortSignal): Promise<PolicyRecord | null> {
  const body = expectRecord(
    await schedulingRequest({ method: 'GET', path: '/admin/v1/scheduling/policy', signal }),
    '策略响应',
  );
  return body.policy === null ? null : toPolicyRecord(body.policy);
}

/**
 * 整对象 PATCH 调度策略：请求体 { policyData: <对象> }，服务端以响应的
 * policy（含新 version）为准。空对象/非对象由前端与 422/400 双层拦截。
 */
export async function patchSchedulingPolicy(
  policyData: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PolicyRecord> {
  const body = expectRecord(
    await schedulingRequest({ method: 'PATCH', path: '/admin/v1/scheduling/policy', body: { policyData }, signal }),
    '策略更新响应',
  );
  if (body.policy === null) throw new AdminProtocolError('策略更新响应的 policy 为 null');
  return toPolicyRecord(body.policy);
}

/** 恢复熔断（admin）：scope 只接受 pool 与 channel:channel2；响应 { scope, restored }。 */
export async function restoreBreaker(
  scope: 'pool' | 'channel:channel2',
  signal?: AbortSignal,
): Promise<{ scope: string; restored: boolean }> {
  const body = expectRecord(
    await schedulingRequest({
      method: 'POST',
      path: `/admin/v1/scheduling/breakers/${encodeURIComponent(scope)}/restore`,
      signal,
    }),
    '熔断恢复响应',
  );
  return {
    scope: expectString(body.scope, 'scope'),
    restored: expectBoolean(body.restored, 'restored'),
  };
}

// ---------- 熔断当前态重建（design 4.5） ----------
//
// 后端当前没有「查询熔断器当前状态」GET 端点（complete-console-operations
// tasks 1.6 记录的事实；complete-capacity-runtime 正在并行实施取消排空端点，
// 若其后续补状态查询端点，本重建策略整体替换）。过渡方案：分别取 kind ∈
// {pool_breaked, channel_frozen, channel_restored} 的最新一条事件（bigserial
// 单调，取「最新」= 以 limit=1 读 total、再取末页 1 条，两次请求/kind；事件
// 量超过单页也不漏），按 event_id 取三个 kind 里最后一条：
// - 是 freeze 类 → 该 scope 熔断中；
// - 是 channel_restored 或无事件 → 无熔断。
// 该取数策略在投影测试中固定；后端补状态端点后整体替换。

/** 从冻结事件推导 scope：pool 熔断 kind 即 scope；通道冻结回退 channel:channel2。 */
export function breakerScopeOf(kind: 'pool_breaked' | 'channel_frozen', details: Record<string, unknown>): string {
  if (kind === 'pool_breaked') return 'pool';
  const scope = details.scope;
  return typeof scope === 'string' && scope.length > 0 ? scope : 'channel:channel2';
}

/** 纯函数：对一批三类事件按 event_id 取各 kind 最新一条再合成当前态（投影测试用）。 */
export function rebuildBreakerStatus(events: SchedulingEventRow[]): BreakerStatus {
  let latest: SchedulingEventRow | null = null;
  for (const event of events) {
    if (!BREAKER_EVENT_KINDS.includes(event.kind as (typeof BREAKER_EVENT_KINDS)[number])) continue;
    if (latest === null || event.eventId > latest.eventId) latest = event;
  }
  if (latest === null || latest.kind === 'channel_restored') return { active: false };
  const kind = latest.kind as 'pool_breaked' | 'channel_frozen';
  return {
    active: true,
    kind,
    scope: breakerScopeOf(kind, latest.details),
    event: latest,
  };
}

/** 取一类事件的最新一条：limit=1 读 total，total>0 再取末页 1 条（两次请求）。 */
async function latestEventOfKind(kind: string, signal?: AbortSignal): Promise<SchedulingEventRow | null> {
  const probe = await fetchSchedulingEvents({ kind, limit: 1, offset: 0 }, signal);
  if (probe.total === 0) return null;
  const tail = await fetchSchedulingEvents({ kind, limit: 1, offset: probe.total - 1 }, signal);
  return tail.events[0] ?? null;
}

/** 熔断当前态（告警页横幅数据源）：三类事件各取最新，事件序最大的决定状态。 */
export async function fetchBreakerStatus(signal?: AbortSignal): Promise<BreakerStatus> {
  const latest = await Promise.all([
    latestEventOfKind('pool_breaked', signal),
    latestEventOfKind('channel_frozen', signal),
    latestEventOfKind('channel_restored', signal),
  ]);
  return rebuildBreakerStatus(latest.filter((event): event is SchedulingEventRow => event !== null));
}
