import { vi } from 'vitest';

import {
  ADMIN_TOKEN,
  OPS_TOKEN,
  errorBody,
  jsonResponse,
  type RecordedRequest,
} from './fakeAdminApi.js';

/**
 * 测试用假台账 API（add-console-ledger-live task 4）。
 *
 * 替换全局 fetch，按 services/seat-ledger 的 /ledger/v1 只读查询行为应答，
 * 单元与浏览器级测试都不发真实网络请求。行为逐条对齐只读事实源码：
 * services/seat-ledger/src/routes/attempts.ts（过滤/排序/投影）、
 * src/routes/aggregate.ts（models 聚合与 identities 透传）、
 * src/routes/reconciliation.ts（report_type 两类报告）、src/pagination.ts、
 * src/auth.ts：
 * - 凭证只读 Authorization: Bearer；值等于 ADMIN_TOKEN 或 OPS_TOKEN 才放行
 *   （读端点 admin+ops 双角色可读），否则 401 admin_auth_required；
 * - page 默认 1、page_size 默认 20 上限 100；page_size 非法 400 invalid_page_size，
 *   page 非法 400 invalid_parameter；
 * - channel/status（对账面 report_type/status 同理）非法枚举 400 invalid_parameter；
 * - from/to 对 coalesce(finished_at, started_at, received_at) 做时间过滤，
 *   比较走 Date.parse 数值（timestamptz 语义，task 3.6），排序同列亦然；
 * - attempts 排序 received_at DESC, attempt_id ASC；响应 { items, total, page,
 *   page_size }，total 为过滤后条数（number）；
 * - /aggregate/models 从 attempts 现算 GROUP BY model 聚合，token 列用 BigInt
 *   求和回字符串（对齐 pg bigint 线格式）；
 * - /aggregate/identities 不分页返回 { items }，缺省查近 7 天（since 缺省
 *   now-7d，与 seat-ledger 一致）；
 * - /reconciliation 按 report_type 选数据集：quota_diff → reconQuotaDiff，
 *   aggregate_check → reconAggregate，缺省两者合并。
 */

export { ADMIN_TOKEN, OPS_TOKEN };
export type { RecordedRequest };

/** attempts 表一行线格式：28 列，字段名与 seat-ledger ATTEMPT_PROJECTION 一致。 */
export interface FakeWireAttempt {
  attempt_id: string;
  correlation_id: string;
  new_api_request_id: string | null;
  attempt_no: number;
  caller_id: string;
  model: string;
  channel: 'channel1' | 'channel2' | 'channel3';
  identity_id: string;
  scope: string;
  pod: string | null;
  slot: number | null;
  internal_session_id: string;
  switched_identity: boolean;
  status: 'started' | 'success' | 'failed';
  error_class: string | null;
  query_count: number | null;
  prompt_tokens: string | null;
  candidates_tokens: string | null;
  thoughts_tokens: string | null;
  cached_tokens: string | null;
  total_tokens: string | null;
  quotatype: string | null;
  first_chunk_ms: number | null;
  total_ms: number | null;
  received_at: string;
  started_at: string | null;
  finished_at: string | null;
  window_reset_at: string | null;
}

/** 假台账 API 实例：安装后接管全局 fetch。四个数据数组是可变 seed，测试安装前后都能改。 */
export interface FakeLedgerApi {
  fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;
  /** 按到达顺序记录的请求。 */
  requests: RecordedRequest[];
  /** attempts 表线格式行（GET /ledger/v1/attempts 与 /aggregate/models 的数据源）。 */
  attempts: FakeWireAttempt[];
  /** identity_usage 聚合行（GET /aggregate/identities 的数据源）。 */
  identities: Record<string, unknown>[];
  /** report_type=quota_diff 的对账报告行。 */
  reconQuotaDiff: Record<string, unknown>[];
  /** report_type=aggregate_check 的对账报告行。 */
  reconAggregate: Record<string, unknown>[];
  /** 故障注入：键为 `${method} ${path}`，值为应答工厂；删除前对该路由一直生效，优先于一切行为。 */
  failures: Map<string, () => Response>;
  /** 卸载：恢复全局 fetch 并清空记录。 */
  uninstall(): void;
}

class Rejection {
  constructor(readonly status: number, readonly code: string, readonly message: string) {}
}

/** 与 services/seat-ledger/src/pagination.ts 同规则：只接受纯数字串。 */
const DIGITS_ONLY = /^\d+$/;
const MAX_PAGE_SIZE = 100;

const VALID_CHANNELS: ReadonlySet<string> = new Set(['channel1', 'channel2']);
const VALID_STATUSES: ReadonlySet<string> = new Set(['started', 'success', 'failed']);
const VALID_REPORT_TYPES: ReadonlySet<string> = new Set(['quota_diff', 'aggregate_check']);
const VALID_REPORT_STATUSES: ReadonlySet<string> = new Set(['flagged', 'ok', 'aggregate_only']);
const VALID_KINDS: ReadonlySet<string> = new Set(['daily', 'weekly']);

interface AttemptFilters {
  correlationId?: string;
  callerId?: string;
  identityId?: string;
  model?: string;
  channel?: string;
  status?: string;
  from?: string;
  to?: string;
}

/** 字符串按字典序比较（attempt_id 等文本列的排序键）。 */
function cmpText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 时间列按数值比较（complete-console-operations task 3.6）：真实列是
 * timestamptz，等值判断必须走 Date.parse 而非 ISO 串字典序——不同精度
 * （带不带毫秒）或带偏移量的时间戳字典序会给出与时间序不同的结果。
 */
function cmpTime(a: string, b: string): number {
  const left = Date.parse(a);
  const right = Date.parse(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 从查询串取可选字符串参数（空白视为未提供），对齐 attempts.ts 的 optionalString。 */
function optionalParam(query: URLSearchParams, name: string): string | undefined {
  const value = query.get(name);
  if (value === null) return undefined;
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

/** 解析可选时间戳参数；无法解析抛 400 invalid_parameter，对齐 parseTimestamp。 */
function parseTimestampParam(value: string, name: string): string {
  if (Number.isNaN(new Date(value).getTime())) {
    throw new Rejection(400, 'invalid_parameter', `${name} must be a valid timestamp`);
  }
  return value;
}

/** 分页解析，对齐 services/seat-ledger/src/pagination.ts 的 parsePagination。 */
function parsePagination(query: URLSearchParams): { page: number; pageSize: number; limit: number; offset: number } {
  const pageRaw = query.get('page');
  let page: number | null = null;
  if (pageRaw !== null) {
    if (!DIGITS_ONLY.test(pageRaw)) {
      throw new Rejection(400, 'invalid_parameter', 'page must be a positive integer');
    }
    page = Number(pageRaw);
    if (page === 0) {
      throw new Rejection(400, 'invalid_parameter', 'page must be a positive integer');
    }
  }

  const pageSizeRaw = query.get('page_size');
  let pageSize: number | null = null;
  if (pageSizeRaw !== null) {
    if (!DIGITS_ONLY.test(pageSizeRaw)) {
      throw new Rejection(
        400,
        'invalid_page_size',
        `page_size must be a positive integer no greater than ${MAX_PAGE_SIZE}`,
      );
    }
    pageSize = Number(pageSizeRaw);
    if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
      throw new Rejection(400, 'invalid_page_size', `page_size must not exceed ${MAX_PAGE_SIZE}`);
    }
  }

  const resolvedPage = page ?? 1;
  const resolvedPageSize = pageSize ?? 20;
  return {
    page: resolvedPage,
    pageSize: resolvedPageSize,
    limit: resolvedPageSize,
    offset: (resolvedPage - 1) * resolvedPageSize,
  };
}

/** 尝试明细过滤解析，对齐 attempts.ts 的 parseAttemptFilters（分页之后调用）。 */
function parseAttemptFilters(query: URLSearchParams): AttemptFilters {
  const filters: AttemptFilters = {
    correlationId: optionalParam(query, 'correlation_id'),
    callerId: optionalParam(query, 'caller_id'),
    identityId: optionalParam(query, 'identity_id'),
    model: optionalParam(query, 'model'),
    channel: optionalParam(query, 'channel'),
    status: optionalParam(query, 'status'),
  };
  if (filters.channel !== undefined && !VALID_CHANNELS.has(filters.channel)) {
    throw new Rejection(400, 'invalid_parameter', 'channel must be one of channel1, channel2');
  }
  if (filters.status !== undefined && !VALID_STATUSES.has(filters.status)) {
    throw new Rejection(400, 'invalid_parameter', 'status must be one of started, success, failed');
  }
  const from = optionalParam(query, 'from');
  if (from !== undefined) filters.from = parseTimestampParam(from, 'from');
  const to = optionalParam(query, 'to');
  if (to !== undefined) filters.to = parseTimestampParam(to, 'to');
  return filters;
}

/** 尝试行的时间归属：coalesce(finished_at, started_at, received_at)。 */
function effectiveTime(row: FakeWireAttempt): string {
  return row.finished_at ?? row.started_at ?? row.received_at;
}

/** 尝试明细过滤：精确匹配列 + from/to 闭区间（>= 与 <=，与 SQL 语义一致）。 */
function filterAttempts(rows: FakeWireAttempt[], filters: AttemptFilters): FakeWireAttempt[] {
  return rows.filter((row) => {
    if (filters.correlationId !== undefined && row.correlation_id !== filters.correlationId) return false;
    if (filters.callerId !== undefined && row.caller_id !== filters.callerId) return false;
    if (filters.identityId !== undefined && row.identity_id !== filters.identityId) return false;
    if (filters.model !== undefined && row.model !== filters.model) return false;
    if (filters.channel !== undefined && row.channel !== filters.channel) return false;
    if (filters.status !== undefined && row.status !== filters.status) return false;
    const time = effectiveTime(row);
    if (filters.from !== undefined && cmpTime(time, filters.from) < 0) return false;
    if (filters.to !== undefined && cmpTime(time, filters.to) > 0) return false;
    return true;
  });
}

/** bigint token 列求和：pg 把 sum(bigint) 以字符串返回，这里 BigInt 累加后回字符串。 */
function sumTokenColumn(rows: FakeWireAttempt[], field: 'prompt_tokens' | 'candidates_tokens' | 'thoughts_tokens' | 'cached_tokens' | 'total_tokens'): string {
  let sum = 0n;
  for (const row of rows) {
    const raw = row[field];
    if (raw === null) continue;
    sum += BigInt(raw);
  }
  return sum.toString();
}

/** /aggregate/models 的聚合行：计数列为 number，token 五列为字符串。 */
function aggregateByModel(rows: FakeWireAttempt[]): Record<string, unknown>[] {
  const groups = new Map<string, FakeWireAttempt[]>();
  for (const row of rows) {
    const bucket = groups.get(row.model);
    if (bucket !== undefined) bucket.push(row);
    else groups.set(row.model, [row]);
  }
  const items = [...groups.entries()].map(([model, group]) => ({
    model,
    attempts_count: group.length,
    success_count: group.filter((row) => row.status === 'success').length,
    query_count: group.filter((row) => row.channel === 'channel1' && row.status !== 'started').length,
    status_429_count: group.filter((row) => row.error_class === '429').length,
    status_403_count: group.filter((row) => row.error_class === '403').length,
    prompt_tokens: sumTokenColumn(group, 'prompt_tokens'),
    candidates_tokens: sumTokenColumn(group, 'candidates_tokens'),
    thoughts_tokens: sumTokenColumn(group, 'thoughts_tokens'),
    cached_tokens: sumTokenColumn(group, 'cached_tokens'),
    total_tokens: sumTokenColumn(group, 'total_tokens'),
  }));
  // 与服务端 ORDER BY attempts_count DESC, model ASC 一致
  items.sort((a, b) => b.attempts_count - a.attempts_count || cmpText(a.model, b.model));
  return items;
}

function defaultSeed(): {
  attempts: FakeWireAttempt[];
  identities: Record<string, unknown>[];
  reconQuotaDiff: Record<string, unknown>[];
  reconAggregate: Record<string, unknown>[];
} {
  // 6 条 attempts：1 条 started（finished_at/total_tokens 等 usage 列为 null）、
  // 4 条 channel1、两条共享 corr_seed_0002 且 attempt_no 1/2。时间统一 UTC Z 后缀。
  const attempts: FakeWireAttempt[] = [
    {
      attempt_id: 'att_seed_0001',
      correlation_id: 'corr_seed_0001',
      new_api_request_id: 'req_newapi_0001',
      attempt_no: 1,
      caller_id: 'caller-alpha',
      model: 'agy-gemini-2.5-pro',
      channel: 'channel1',
      identity_id: 'seat-001',
      scope: 'gemini-cli',
      pod: 'pod-7',
      slot: 3,
      internal_session_id: 'sess_seed_0001',
      switched_identity: false,
      status: 'success',
      error_class: null,
      query_count: 1,
      prompt_tokens: null,
      candidates_tokens: null,
      thoughts_tokens: null,
      cached_tokens: null,
      total_tokens: null,
      quotatype: null,
      first_chunk_ms: 350,
      total_ms: 5200,
      received_at: '2026-12-23T01:10:00.000Z',
      started_at: '2026-12-23T01:10:00.100Z',
      finished_at: '2026-12-23T01:10:05.300Z',
      window_reset_at: null,
    },
    {
      attempt_id: 'att_seed_0002',
      correlation_id: 'corr_seed_0002',
      new_api_request_id: 'req_newapi_0002',
      attempt_no: 1,
      caller_id: 'caller-alpha',
      model: 'agy-gemini-2.5-pro',
      channel: 'channel1',
      identity_id: 'seat-001',
      scope: 'gemini-cli',
      pod: 'pod-7',
      slot: 3,
      internal_session_id: 'sess_seed_0002',
      switched_identity: false,
      status: 'failed',
      error_class: '403',
      query_count: null,
      prompt_tokens: null,
      candidates_tokens: null,
      thoughts_tokens: null,
      cached_tokens: null,
      total_tokens: null,
      quotatype: null,
      first_chunk_ms: null,
      total_ms: 1200,
      received_at: '2026-12-23T01:06:00.000Z',
      started_at: '2026-12-23T01:06:00.100Z',
      finished_at: '2026-12-23T01:06:01.300Z',
      window_reset_at: null,
    },
    {
      // 与上一条共享 correlation_id：同一次请求的第 2 次尝试，进行中
      attempt_id: 'att_seed_0003',
      correlation_id: 'corr_seed_0002',
      new_api_request_id: 'req_newapi_0002',
      attempt_no: 2,
      caller_id: 'caller-alpha',
      model: 'agy-gemini-2.5-pro',
      channel: 'channel1',
      identity_id: 'seat-002',
      scope: 'gemini-cli',
      pod: 'pod-7',
      slot: 4,
      internal_session_id: 'sess_seed_0002',
      switched_identity: true,
      status: 'started',
      error_class: null,
      query_count: null,
      prompt_tokens: null,
      candidates_tokens: null,
      thoughts_tokens: null,
      cached_tokens: null,
      total_tokens: null,
      quotatype: null,
      first_chunk_ms: null,
      total_ms: null,
      received_at: '2026-12-23T01:12:00.000Z',
      started_at: '2026-12-23T01:12:00.100Z',
      finished_at: null,
      window_reset_at: null,
    },
    {
      attempt_id: 'att_seed_0004',
      correlation_id: 'corr_seed_0003',
      new_api_request_id: 'req_newapi_0003',
      attempt_no: 1,
      caller_id: 'caller-alpha',
      model: 'agy-gemini-2.5-flash',
      channel: 'channel2',
      identity_id: 'seat-002',
      scope: 'workspace',
      pod: 'pod-8',
      slot: 1,
      internal_session_id: 'sess_seed_0003',
      switched_identity: false,
      status: 'success',
      error_class: null,
      query_count: null,
      prompt_tokens: '1200',
      candidates_tokens: '3400',
      thoughts_tokens: '500',
      cached_tokens: '600',
      total_tokens: '19576',
      quotatype: null,
      first_chunk_ms: 420,
      total_ms: 6100,
      received_at: '2026-12-23T01:08:00.000Z',
      started_at: '2026-12-23T01:08:00.100Z',
      finished_at: '2026-12-23T01:08:06.200Z',
      window_reset_at: null,
    },
    {
      attempt_id: 'att_seed_0005',
      correlation_id: 'corr_seed_0004',
      new_api_request_id: 'req_newapi_0004',
      attempt_no: 1,
      caller_id: 'caller-beta',
      model: 'agy-gemini-2.5-pro',
      channel: 'channel2',
      identity_id: 'seat-001',
      scope: 'workspace',
      pod: 'pod-8',
      slot: 2,
      internal_session_id: 'sess_seed_0004',
      switched_identity: false,
      status: 'failed',
      error_class: '429',
      query_count: null,
      prompt_tokens: null,
      candidates_tokens: null,
      thoughts_tokens: null,
      cached_tokens: null,
      total_tokens: null,
      quotatype: null,
      first_chunk_ms: null,
      total_ms: 900,
      received_at: '2026-12-23T01:04:00.000Z',
      started_at: '2026-12-23T01:04:00.100Z',
      finished_at: '2026-12-23T01:04:01.000Z',
      window_reset_at: '2026-12-23T02:00:00.000Z',
    },
    {
      attempt_id: 'att_seed_0006',
      correlation_id: 'corr_seed_0005',
      new_api_request_id: 'req_newapi_0005',
      attempt_no: 1,
      caller_id: 'caller-beta',
      model: 'agy-gemini-2.5-pro',
      channel: 'channel1',
      identity_id: 'seat-002',
      scope: 'gemini-cli',
      pod: 'pod-7',
      slot: 5,
      internal_session_id: 'sess_seed_0005',
      switched_identity: false,
      status: 'success',
      error_class: null,
      query_count: 3,
      prompt_tokens: null,
      candidates_tokens: null,
      thoughts_tokens: null,
      cached_tokens: null,
      total_tokens: null,
      quotatype: null,
      first_chunk_ms: 300,
      total_ms: 4800,
      received_at: '2026-12-23T01:02:00.000Z',
      started_at: '2026-12-23T01:02:00.100Z',
      finished_at: '2026-12-23T01:02:04.900Z',
      window_reset_at: null,
    },
  ];
  // 2 条 identities：daily + weekly 各一（行形态对齐 shared/ledger-client 的 IdentityUsageRow）
  const identities: Record<string, unknown>[] = [
    {
      identity_id: 'seat-001',
      ledger_kind: 'daily',
      window_start: '2026-12-22T00:00:00.000Z',
      model: 'agy-gemini-2.5-pro',
      attempts_count: 12,
      success_count: 10,
      failed_count: 2,
      query_count: 9,
      status_429_count: 1,
      status_403_count: 1,
      prompt_tokens: '111',
      candidates_tokens: '222',
      thoughts_tokens: '33',
      cached_tokens: '44',
      total_tokens: '555',
      last_used_at: '2026-12-22T23:40:00.000Z',
    },
    {
      identity_id: 'seat-002',
      ledger_kind: 'weekly',
      window_start: '2026-12-17T00:00:00.000Z',
      model: 'agy-gemini-2.5-pro',
      attempts_count: 48,
      success_count: 44,
      failed_count: 4,
      query_count: 0,
      status_429_count: 3,
      status_403_count: 1,
      prompt_tokens: '1200',
      candidates_tokens: '3400',
      thoughts_tokens: '500',
      cached_tokens: '600',
      total_tokens: '19576',
      last_used_at: null,
    },
  ];
  // 对账报告：每种 report_type 各 1 条（行形态对齐 quota-diff.ts 的 ReconciliationReportRow）
  const reconQuotaDiff: Record<string, unknown>[] = [
    {
      report_id: 'rep_qd_0001',
      report_type: 'quota_diff',
      identity_id: 'seat-001',
      ledger_kind: 'daily',
      channel: 'channel1',
      model: 'agy-gemini-2.5-pro',
      window_start: '2026-12-22T00:00:00.000Z',
      window_end: '2026-12-23T00:00:00.000Z',
      platform_value: '9',
      official_value: '10',
      diff_value: '-1',
      threshold_pct: '5',
      platform_requests: '12',
      official_requests: '12',
      platform_successes: '10',
      official_successes: '11',
      status: 'flagged',
      note: '额度差异对账（query_count）',
      created_at: '2026-12-23T01:00:00.000Z',
    },
  ];
  const reconAggregate: Record<string, unknown>[] = [
    {
      report_id: 'rep_ag_0001',
      report_type: 'aggregate_check',
      identity_id: null,
      ledger_kind: null,
      channel: 'channel2',
      model: 'agy-gemini-2.5-pro',
      window_start: '2026-12-22T00:00:00.000Z',
      window_end: '2026-12-23T00:00:00.000Z',
      platform_value: null,
      official_value: null,
      diff_value: null,
      threshold_pct: '5',
      platform_requests: '100',
      official_requests: '98',
      platform_successes: '90',
      official_successes: '90',
      status: 'ok',
      note: '聚合总量核对',
      created_at: '2026-12-23T01:05:00.000Z',
    },
  ];
  return { attempts, identities, reconQuotaDiff, reconAggregate };
}

/**
 * 安装假台账 API 并返回操作句柄。默认预置 6 条 attempts（1 started、含 channel1
 * 与共享 correlation_id 的 attempt_no 1/2 两行）、2 条 identities、两类对账各 1 行。
 * 管理员凭证 ADMIN_TOKEN，只读凭证 OPS_TOKEN，两者都可读全部台账端点。
 */
export function installFakeLedgerApi(): FakeLedgerApi {
  const seed = defaultSeed();
  const attempts: FakeWireAttempt[] = seed.attempts.map((row) => ({ ...row }));
  const identities: Record<string, unknown>[] = seed.identities.map((row) => ({ ...row }));
  const reconQuotaDiff: Record<string, unknown>[] = seed.reconQuotaDiff.map((row) => ({ ...row }));
  const reconAggregate: Record<string, unknown>[] = seed.reconAggregate.map((row) => ({ ...row }));
  const requests: RecordedRequest[] = [];
  const failures = new Map<string, () => Response>();
  let seq = 200;

  const authenticate = (authorization: string | null): void => {
    const presented = authorization !== null ? /^Bearer (\S+)$/.exec(authorization)?.[1] : undefined;
    if (presented !== ADMIN_TOKEN && presented !== OPS_TOKEN) {
      throw new Rejection(401, 'admin_auth_required', 'admin authentication required');
    }
  };

  const paginate = <T>(rows: T[], pagination: { limit: number; offset: number }): T[] =>
    rows.slice(pagination.offset, pagination.offset + pagination.limit);

  const handle = async (ctx: { method: string; path: string; query: URLSearchParams; requestId: string }, authorization: string | null): Promise<Response> => {
    const { method, path, query, requestId } = ctx;
    const ok = (status: number, body: unknown) => jsonResponse(status, body, requestId);
    try {
      const failure = failures.get(`${method} ${path}`);
      if (failure) return failure();

      authenticate(authorization);
      if (method !== 'GET' || !path.startsWith('/ledger/v1/')) {
        throw new Rejection(404, 'not_found', 'route not found');
      }

      if (path === '/ledger/v1/attempts') {
        const pagination = parsePagination(query);
        const filters = parseAttemptFilters(query);
        const filtered = filterAttempts(attempts, filters);
        // 与服务端 ORDER BY received_at DESC, attempt_id ASC 一致（时间列数值比较）
        const sorted = [...filtered].sort(
          (a, b) => cmpTime(b.received_at, a.received_at) || cmpText(a.attempt_id, b.attempt_id),
        );
        return ok(200, {
          items: paginate(sorted, pagination),
          total: filtered.length,
          page: pagination.page,
          page_size: pagination.pageSize,
        });
      }

      if (path === '/ledger/v1/aggregate/models') {
        const pagination = parsePagination(query);
        const filters = parseAttemptFilters(query);
        const filtered = filterAttempts(attempts, filters);
        const items = aggregateByModel(filtered);
        // total 是分组的模型数（对齐 count(DISTINCT model)）
        return ok(200, {
          items: paginate(items, pagination),
          total: items.length,
          page: pagination.page,
          page_size: pagination.pageSize,
        });
      }

      if (path === '/ledger/v1/aggregate/identities') {
        // 不分页，返回 { items }；identity_id 精确匹配，kinds 白名单，since/until 作用在 window_start
        const identityId = optionalParam(query, 'identity_id');
        const kindsRaw = optionalParam(query, 'kinds');
        let kinds: string[] | undefined;
        if (kindsRaw !== undefined) {
          // 空串视为未提供；非法账种 400 invalid_parameter（对齐 parseKinds）
          const parsed = kindsRaw
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
          for (const kind of parsed) {
            if (!VALID_KINDS.has(kind)) {
              throw new Rejection(400, 'invalid_parameter', 'kinds must be a comma-separated list of daily, weekly');
            }
          }
          kinds = parsed.length > 0 ? parsed : undefined;
        }
        const sinceRaw = optionalParam(query, 'since');
        const untilRaw = optionalParam(query, 'until');
        // 缺省查近 7 天；显式给 until 时不再套默认 since（与 seat-ledger 一致）
        const since =
          sinceRaw !== undefined
            ? parseTimestampParam(sinceRaw, 'since')
            : untilRaw !== undefined
              ? undefined
              : new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
        const until = untilRaw !== undefined ? parseTimestampParam(untilRaw, 'until') : undefined;

        const filtered = identities.filter((row) => {
          const record = row as Record<string, unknown>;
          if (identityId !== undefined && record.identity_id !== identityId) return false;
          if (kinds !== undefined && !kinds.includes(String(record.ledger_kind))) return false;
          const windowStart = String(record.window_start);
          if (since !== undefined && cmpTime(windowStart, since) < 0) return false;
          if (until !== undefined && cmpTime(windowStart, until) > 0) return false;
          return true;
        });
        // 与 queryIdentityUsage 的 ORDER BY window_start DESC 一致（时间列数值比较）
        const sorted = [...filtered].sort((a, b) =>
          cmpTime(String(b.window_start), String(a.window_start)),
        );
        return ok(200, { items: sorted });
      }

      if (path === '/ledger/v1/reconciliation') {
        const pagination = parsePagination(query);
        const reportType = optionalParam(query, 'report_type');
        if (reportType !== undefined && !VALID_REPORT_TYPES.has(reportType)) {
          throw new Rejection(400, 'invalid_parameter', 'report_type must be one of quota_diff, aggregate_check');
        }
        const status = optionalParam(query, 'status');
        if (status !== undefined && !VALID_REPORT_STATUSES.has(status)) {
          throw new Rejection(400, 'invalid_parameter', 'status must be one of flagged, ok, aggregate_only');
        }
        const channel = optionalParam(query, 'channel');
        if (channel !== undefined && !VALID_CHANNELS.has(channel)) {
          throw new Rejection(400, 'invalid_parameter', 'channel must be one of channel1, channel2');
        }
        const model = optionalParam(query, 'model');
        const from = optionalParam(query, 'from');
        if (from !== undefined) parseTimestampParam(from, 'from');
        const to = optionalParam(query, 'to');
        if (to !== undefined) parseTimestampParam(to, 'to');

        // report_type 选择数据集；缺省两类合并
        const dataset =
          reportType === 'quota_diff' ? reconQuotaDiff : reportType === 'aggregate_check' ? reconAggregate : [...reconQuotaDiff, ...reconAggregate];
        const filtered = dataset.filter((raw) => {
          const row = raw as Record<string, unknown>;
          if (status !== undefined && row.status !== status) return false;
          if (channel !== undefined && row.channel !== channel) return false;
          if (model !== undefined && row.model !== model) return false;
          const windowStart = String(row.window_start);
          if (from !== undefined && cmpTime(windowStart, from) < 0) return false;
          if (to !== undefined && cmpTime(windowStart, to) > 0) return false;
          return true;
        });
        // 与服务端 ORDER BY window_start DESC, report_type ASC, report_id ASC 一致
        // （window_start 数值比较，其余文本列字典序）
        const sorted = [...filtered].sort((a, b) => {
          const left = a as Record<string, unknown>;
          const right = b as Record<string, unknown>;
          return (
            cmpTime(String(right.window_start), String(left.window_start)) ||
            cmpText(String(left.report_type), String(right.report_type)) ||
            cmpText(String(left.report_id), String(right.report_id))
          );
        });
        return ok(200, {
          items: paginate(sorted, pagination),
          total: filtered.length,
          page: pagination.page,
          page_size: pagination.pageSize,
        });
      }

      throw new Rejection(404, 'not_found', 'route not found');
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
    const authorization = headers.get('authorization');
    requests.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: undefined,
      authorization,
      contentType: headers.get('content-type'),
    });
    seq += 1;
    return handle(
      { method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname, query: url.searchParams, requestId: `req_fake_${seq}` },
      authorization,
    );
  });

  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    requests,
    attempts,
    identities,
    reconQuotaDiff,
    reconAggregate,
    failures,
    uninstall(): void {
      vi.unstubAllGlobals();
    },
  };
}

/** 取某条路由的请求记录。 */
export function requestsToLedger(api: FakeLedgerApi, method: string, path: string): RecordedRequest[] {
  return api.requests.filter((r) => r.method === method && r.path === path);
}
