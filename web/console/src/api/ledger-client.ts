import { AdminProtocolError } from './admin-errors.js';
import { LEDGER_PLANE_RULES } from './ledger-errors.js';
import {
  bearerJsonRequest,
  expectArray,
  expectNumber,
  expectOneOf,
  expectOptionalString,
  expectRecord,
  expectString,
} from './transport.js';
import type {
  AttemptRow,
  AttemptStatus,
  AttemptsQuery,
  DatasetResult,
  IdentityAggregateRow,
  IdentityUsageQuery,
  ModelUsageQuery,
  ModelUsageRow,
  ReconciliationQuery,
  ReconciliationReportType,
  ReconciliationRow,
  ReconciliationStatus,
} from './types.js';

/**
 * 台账 API 客户端（add-console-ledger-live task 3）。
 *
 * 对接 services/seat-ledger 的 /ledger/v1 只读查询：Bearer token 取自
 * admin-session（admin/ops 双角色可读），响应是 snake_case，在本文件边界处
 * 转成 camelCase。Bearer 请求骨架、错误解析与形态守卫在 transport.ts（与
 * 管理面共用）；错误码语义在 ledger-errors.ts（LEDGER_PLANE_RULES：任何
 * 401 清凭证，admin_role_denied 降只读）。
 *
 * 线格式事实来源（只读）：services/seat-ledger/src/routes/attempts.ts 的
 * ATTEMPT_PROJECTION（28 列）、routes/aggregate.ts、
 * reconciliation/quota-diff.ts 的 ReconciliationReportRow。bigint 列
 * （token 与对账数值）线格式是字符串，integer 计数列是数字，timestamptz
 * 列经 JSON 序列化为 ISO 字符串。
 */

/** 台账 API 的路径前缀。VITE_LEDGER_API_BASE 未配置时按同源相对路径请求。 */
export function ledgerApiBaseUrl(): string {
  return (import.meta.env.VITE_LEDGER_API_BASE ?? '').replace(/\/+$/, '');
}

const ATTEMPT_STATUSES: readonly AttemptStatus[] = ['started', 'success', 'failed'];
const CHANNELS: readonly ('channel1' | 'channel2' | 'channel3')[] = ['channel1', 'channel2', 'channel3'];
const REPORT_TYPES: readonly ReconciliationReportType[] = ['quota_diff', 'aggregate_check'];
const REPORT_STATUSES: readonly ReconciliationStatus[] = ['flagged', 'ok', 'aggregate_only'];

// ---------- 线格式映射（snake_case → camelCase） ----------

/** 可空整数列（slot、耗时与计数）：线格式是数字，null 保留为 null。 */
function expectOptionalNumber(value: unknown, field: string): number | null {
  return value === null ? null : expectNumber(value, field);
}

function expectBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new AdminProtocolError(`字段 ${field} 缺失或不是布尔值`);
  return value;
}

/**
 * 对账报告的 bigint 计数列（platform_requests 等四列）：pg 驱动把 bigint 以
 * 字符串返回，客户端转成 number 供页面比较；null（导入候选行未回填平台侧）
 * 保留为 null。
 */
function toOptionalCount(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value === 'number') return expectNumber(value, field);
  const text = expectString(value, field);
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) {
    throw new AdminProtocolError(`字段 ${field} 不是合法的数字串：${text}`);
  }
  return parsed;
}

function toAttemptRow(value: unknown): AttemptRow {
  const row = expectRecord(value, '尝试明细行');
  return {
    attemptId: expectString(row.attempt_id, 'attempt_id'),
    correlationId: expectString(row.correlation_id, 'correlation_id'),
    newApiRequestId: expectOptionalString(row.new_api_request_id, 'new_api_request_id'),
    attemptNo: expectNumber(row.attempt_no, 'attempt_no'),
    callerId: expectString(row.caller_id, 'caller_id'),
    model: expectString(row.model, 'model'),
    channel: expectOneOf(row.channel, 'channel', CHANNELS),
    identityId: expectString(row.identity_id, 'identity_id'),
    scope: expectString(row.scope, 'scope'),
    pod: expectOptionalString(row.pod, 'pod'),
    slot: expectOptionalNumber(row.slot, 'slot'),
    internalSessionId: expectString(row.internal_session_id, 'internal_session_id'),
    switchedIdentity: expectBoolean(row.switched_identity, 'switched_identity'),
    status: expectOneOf(row.status, 'status', ATTEMPT_STATUSES),
    errorClass: expectOptionalString(row.error_class, 'error_class'),
    queryCount: expectOptionalNumber(row.query_count, 'query_count'),
    promptTokens: expectOptionalString(row.prompt_tokens, 'prompt_tokens'),
    candidatesTokens: expectOptionalString(row.candidates_tokens, 'candidates_tokens'),
    thoughtsTokens: expectOptionalString(row.thoughts_tokens, 'thoughts_tokens'),
    cachedTokens: expectOptionalString(row.cached_tokens, 'cached_tokens'),
    totalTokens: expectOptionalString(row.total_tokens, 'total_tokens'),
    quotatype: expectOptionalString(row.quotatype, 'quotatype'),
    firstChunkMs: expectOptionalNumber(row.first_chunk_ms, 'first_chunk_ms'),
    totalMs: expectOptionalNumber(row.total_ms, 'total_ms'),
    receivedAt: expectString(row.received_at, 'received_at'),
    startedAt: expectOptionalString(row.started_at, 'started_at'),
    finishedAt: expectOptionalString(row.finished_at, 'finished_at'),
    windowResetAt: expectOptionalString(row.window_reset_at, 'window_reset_at'),
  };
}

function toModelUsageRow(value: unknown): ModelUsageRow {
  const row = expectRecord(value, '模型用量行');
  return {
    model: expectString(row.model, 'model'),
    attemptsCount: expectNumber(row.attempts_count, 'attempts_count'),
    successCount: expectNumber(row.success_count, 'success_count'),
    queryCount: expectNumber(row.query_count, 'query_count'),
    status429Count: expectNumber(row.status_429_count, 'status_429_count'),
    status403Count: expectNumber(row.status_403_count, 'status_403_count'),
    promptTokens: expectString(row.prompt_tokens, 'prompt_tokens'),
    candidatesTokens: expectString(row.candidates_tokens, 'candidates_tokens'),
    thoughtsTokens: expectString(row.thoughts_tokens, 'thoughts_tokens'),
    cachedTokens: expectString(row.cached_tokens, 'cached_tokens'),
    totalTokens: expectString(row.total_tokens, 'total_tokens'),
  };
}

function toIdentityAggregateRow(value: unknown): IdentityAggregateRow {
  const row = expectRecord(value, '坐席用量聚合行');
  return {
    identityId: expectString(row.identity_id, 'identity_id'),
    // daily 分支的聚合表还含保留维度 functional 的行，账种不收窄枚举
    ledgerKind: expectString(row.ledger_kind, 'ledger_kind'),
    windowStart: expectString(row.window_start, 'window_start'),
    model: expectString(row.model, 'model'),
    attemptsCount: expectNumber(row.attempts_count, 'attempts_count'),
    successCount: expectNumber(row.success_count, 'success_count'),
    failedCount: expectNumber(row.failed_count, 'failed_count'),
    queryCount: expectNumber(row.query_count, 'query_count'),
    status429Count: expectNumber(row.status_429_count, 'status_429_count'),
    status403Count: expectNumber(row.status_403_count, 'status_403_count'),
    promptTokens: expectString(row.prompt_tokens, 'prompt_tokens'),
    candidatesTokens: expectString(row.candidates_tokens, 'candidates_tokens'),
    thoughtsTokens: expectString(row.thoughts_tokens, 'thoughts_tokens'),
    cachedTokens: expectString(row.cached_tokens, 'cached_tokens'),
    totalTokens: expectString(row.total_tokens, 'total_tokens'),
    lastUsedAt: expectOptionalString(row.last_used_at, 'last_used_at'),
  };
}

function toReconciliationRow(value: unknown): ReconciliationRow {
  const row = expectRecord(value, '对账报告行');
  return {
    reportId: expectString(row.report_id, 'report_id'),
    reportType: expectOneOf(row.report_type, 'report_type', REPORT_TYPES),
    identityId: expectOptionalString(row.identity_id, 'identity_id'),
    ledgerKind: expectOptionalString(row.ledger_kind, 'ledger_kind'),
    // aggregate_check 候选行的通道为 null，枚举校验只对非空值做
    channel: row.channel === null ? null : expectOneOf(row.channel, 'channel', CHANNELS),
    model: expectOptionalString(row.model, 'model'),
    windowStart: expectString(row.window_start, 'window_start'),
    windowEnd: expectString(row.window_end, 'window_end'),
    platformValue: expectOptionalString(row.platform_value, 'platform_value'),
    officialValue: expectOptionalString(row.official_value, 'official_value'),
    diffValue: expectOptionalString(row.diff_value, 'diff_value'),
    thresholdPct: expectString(row.threshold_pct, 'threshold_pct'),
    platformRequests: toOptionalCount(row.platform_requests, 'platform_requests'),
    officialRequests: toOptionalCount(row.official_requests, 'official_requests'),
    platformSuccesses: toOptionalCount(row.platform_successes, 'platform_successes'),
    officialSuccesses: toOptionalCount(row.official_successes, 'official_successes'),
    status: expectOneOf(row.status, 'status', REPORT_STATUSES),
    note: expectOptionalString(row.note, 'note'),
    createdAt: expectString(row.created_at, 'created_at'),
  };
}

/** 分页数据集响应 { items, total, page, page_size } → DatasetResult。 */
function toDatasetResult<T>(
  body: unknown,
  what: string,
  toRow: (value: unknown) => T,
): DatasetResult<T> {
  const record = expectRecord(body, what);
  return {
    items: expectArray(record.items, 'items').map(toRow),
    total: expectNumber(record.total, 'total'),
    page: expectNumber(record.page, 'page'),
    pageSize: expectNumber(record.page_size, 'page_size'),
  };
}

// ---------- 查询 ----------

/** 由 [线格式键, 值] 列表构造 query 对象：undefined 的条目省略。 */
function toWireQuery(
  entries: ReadonlyArray<readonly [string, string | number | undefined]>,
): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (value !== undefined) query[name] = String(value);
  }
  return query;
}

/**
 * 尝试明细分页查询。from/to 作用在服务端的时间归属表达式
 * coalesce(finished_at, started_at, received_at)，排序 received_at DESC。
 */
export async function fetchAttempts(query: AttemptsQuery, signal?: AbortSignal): Promise<DatasetResult<AttemptRow>> {
  const body = await bearerJsonRequest({
    baseUrl: ledgerApiBaseUrl(),
    method: 'GET',
    path: '/ledger/v1/attempts',
    query: toWireQuery([
      ['page', query.page],
      ['page_size', query.pageSize],
      ['correlation_id', query.correlationId],
      ['caller_id', query.callerId],
      ['channel', query.channel],
      ['status', query.status],
      ['from', query.from],
      ['to', query.to],
    ]),
    rules: LEDGER_PLANE_RULES,
    signal,
  });
  return toDatasetResult(body, '尝试明细响应', toAttemptRow);
}

/** 模型用量分页聚合：按 model 分组，计数语义与坐席聚合一致。 */
export async function fetchModelUsage(query: ModelUsageQuery, signal?: AbortSignal): Promise<DatasetResult<ModelUsageRow>> {
  const body = await bearerJsonRequest({
    baseUrl: ledgerApiBaseUrl(),
    method: 'GET',
    path: '/ledger/v1/aggregate/models',
    query: toWireQuery([
      ['page', query.page],
      ['page_size', query.pageSize],
      ['channel', query.channel],
      ['from', query.from],
      ['to', query.to],
    ]),
    rules: LEDGER_PLANE_RULES,
    signal,
  });
  return toDatasetResult(body, '模型用量响应', toModelUsageRow);
}

/**
 * 坐席身份用量聚合：响应 { items } 不分页。缺省查近 7 天；kinds 是账种
 * 过滤，线格式为逗号分隔的 daily/weekly。
 */
export async function fetchIdentityUsage(
  query: IdentityUsageQuery,
  signal?: AbortSignal,
): Promise<IdentityAggregateRow[]> {
  const body = await bearerJsonRequest({
    baseUrl: ledgerApiBaseUrl(),
    method: 'GET',
    path: '/ledger/v1/aggregate/identities',
    query: toWireQuery([
      ['identity_id', query.identityId],
      ['kinds', query.kinds?.join(',')],
      ['since', query.since],
      ['until', query.until],
    ]),
    rules: LEDGER_PLANE_RULES,
    signal,
  });
  const record = expectRecord(body, '坐席用量响应');
  return expectArray(record.items, 'items').map(toIdentityAggregateRow);
}

/** 对账报告分页查询。服务端还支持 status 与 from/to（按 window_start），当前页面未用到。 */
export async function fetchReconciliation(
  query: ReconciliationQuery,
  signal?: AbortSignal,
): Promise<DatasetResult<ReconciliationRow>> {
  const body = await bearerJsonRequest({
    baseUrl: ledgerApiBaseUrl(),
    method: 'GET',
    path: '/ledger/v1/reconciliation',
    query: toWireQuery([
      ['report_type', query.reportType],
      ['channel', query.channel],
      ['model', query.model],
      ['page', query.page],
      ['page_size', query.pageSize],
    ]),
    rules: LEDGER_PLANE_RULES,
    signal,
  });
  return toDatasetResult(body, '对账报告响应', toReconciliationRow);
}
