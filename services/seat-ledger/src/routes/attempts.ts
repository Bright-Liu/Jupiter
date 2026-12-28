/**
 * 尝试明细查询路由（task 9）：列表与单条详情，直查 seat_ledger.attempts。
 *
 * SQL 全参数化：过滤值一律走占位符，拼进 SQL 文本的只有常量白名单（投影列名、
 * 固定的比较片段）。投影按 correlation/seat/result/usage/time 五组字段显式列白名单，
 * 台账表本就不含员工邮箱、令牌、提示词与员工计费金额，白名单守住投影不引入额外来源。
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

import { requireAnyAdmin } from '../auth.js';
import type { LedgerConfig } from '../config.js';
import { AppError } from '../errors.js';
import { parsePagination } from '../pagination.js';
import { resolveTimeRange } from '../time-range.js';

/** 单行白名单投影：五组字段（correlation/seat/result/usage/time），显式列出。 */
export const ATTEMPT_PROJECTION = [
  // correlation：请求关联
  'attempt_id',
  'correlation_id',
  'new_api_request_id',
  'attempt_no',
  // seat：坐席定位与请求维度
  'caller_id',
  'model',
  'channel',
  'identity_id',
  'scope',
  'pod',
  'slot',
  'internal_session_id',
  'switched_identity',
  // result：结果
  'status',
  'error_class',
  // usage：用量
  'query_count',
  'prompt_tokens',
  'candidates_tokens',
  'thoughts_tokens',
  'cached_tokens',
  'total_tokens',
  'quotatype',
  // time：时间与耗时
  'first_chunk_ms',
  'total_ms',
  'received_at',
  'started_at',
  'finished_at',
  'window_reset_at',
] as const;

const PROJECTION_SQL = ATTEMPT_PROJECTION.join(', ');

/** 尝试行的时间归属表达式，与 shared/ledger-client 聚合的窗口规则一致。 */
const EFFECTIVE_TIME_SQL = 'coalesce(finished_at, started_at, received_at)';

const VALID_CHANNELS = new Set(['channel1', 'channel2']);
const VALID_STATUSES = new Set(['started', 'success', 'failed']);

export interface AttemptFilters {
  correlationId?: string;
  callerId?: string;
  identityId?: string;
  model?: string;
  channel?: string;
  status?: string;
  from?: Date;
  to?: Date;
}

/** 从查询串取可选字符串参数（空串视为未提供）。 */
export function optionalString(query: Record<string, unknown>, name: string): string | undefined {
  const value = query[name];
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text.length > 0 ? text : undefined;
}

/** 解析可选时间戳参数；无法解析抛 400 invalid_parameter。 */
export function parseTimestamp(value: string, name: string): Date {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) {
    throw new AppError(`${name} must be a valid timestamp`, { code: 'invalid_parameter' });
  }
  return time;
}

/**
 * 解析明细/聚合共用的过滤参数。channel/status 是枚举列，非法值 400 invalid_parameter；
 * from/to 不在此解析——tasks 3.4 起由 routes/time-range.ts 的 resolveTimeRange
 * 统一收敛（缺省 7 天、跨度上限 LEDGER_QUERY_MAX_RANGE_DAYS），路由层把收敛
 * 结果填回 filters.from/to，再经 buildAttemptWhere 按 EFFECTIVE_TIME_SQL（结束
 * 优先的时间线）比较，与聚合的窗口规则一致。
 */
export function parseAttemptFilters(query: Record<string, unknown>): AttemptFilters {
  const filters: AttemptFilters = {
    correlationId: optionalString(query, 'correlation_id'),
    callerId: optionalString(query, 'caller_id'),
    identityId: optionalString(query, 'identity_id'),
    model: optionalString(query, 'model'),
    channel: optionalString(query, 'channel'),
    status: optionalString(query, 'status'),
  };
  if (filters.channel !== undefined && !VALID_CHANNELS.has(filters.channel)) {
    throw new AppError('channel must be one of channel1, channel2', { code: 'invalid_parameter' });
  }
  if (filters.status !== undefined && !VALID_STATUSES.has(filters.status)) {
    throw new AppError('status must be one of started, success, failed', {
      code: 'invalid_parameter',
    });
  }
  return filters;
}

/**
 * 由过滤条件构造 WHERE 片段。返回的 sql 只包含固定比较片段与参数下标，
 * 全部值经 params 占位符传入。
 */
export function buildAttemptWhere(filters: AttemptFilters): { sql: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const addCondition = (fragment: string, value: unknown): void => {
    params.push(value);
    conditions.push(`${fragment}$${params.length}`);
  };

  if (filters.correlationId !== undefined) addCondition('correlation_id = ', filters.correlationId);
  if (filters.callerId !== undefined) addCondition('caller_id = ', filters.callerId);
  if (filters.identityId !== undefined) addCondition('identity_id = ', filters.identityId);
  if (filters.model !== undefined) addCondition('model = ', filters.model);
  if (filters.channel !== undefined) addCondition('channel = ', filters.channel);
  if (filters.status !== undefined) addCondition('status = ', filters.status);
  if (filters.from !== undefined) addCondition(`${EFFECTIVE_TIME_SQL} >= `, filters.from);
  if (filters.to !== undefined) addCondition(`${EFFECTIVE_TIME_SQL} <= `, filters.to);

  return { sql: conditions.length > 0 ? conditions.join(' AND ') : 'TRUE', params };
}

/** 注册明细查询路由。 */
export function registerAttemptRoutes(
  app: FastifyInstance,
  deps: { config: LedgerConfig; pool: Pool }
): void {
  const preHandler = requireAnyAdmin(deps.config);

  app.get('/ledger/v1/attempts', { preHandler }, async (request: FastifyRequest) => {
    const query = request.query as Record<string, unknown>;
    const pagination = parsePagination(query);
    const filters = parseAttemptFilters(query);
    // 时间窗口统一收敛（tasks 3.4）：缺省近 7 天，跨度 ≤ queryMaxRangeDays
    const range = resolveTimeRange(query, { defaultDays: 7, maxDays: deps.config.queryMaxRangeDays });
    filters.from = range.from;
    filters.to = range.to;
    const where = buildAttemptWhere(filters);

    // count 用 ::bigint 避免 int4 溢出；JS 侧转 number，保持响应计数类型
    // 与 ledger-client IdentityUsageRow 一致（counts 为 number）。
    const rowsResult = await deps.pool.query(
      `SELECT ${PROJECTION_SQL} FROM attempts WHERE ${where.sql} ` +
        `ORDER BY received_at DESC, attempt_id ASC LIMIT $${where.params.length + 1} ` +
        `OFFSET $${where.params.length + 2}`,
      [...where.params, pagination.limit, pagination.offset]
    );
    const totalResult = await deps.pool.query<{ total: string }>(
      `SELECT count(*)::bigint AS total FROM attempts WHERE ${where.sql}`,
      where.params
    );

    return {
      items: rowsResult.rows,
      total: Number(totalResult.rows[0]?.total ?? 0),
      page: pagination.page,
      page_size: pagination.pageSize,
    };
  });

  app.get('/ledger/v1/attempts/:attemptId', { preHandler }, async (request: FastifyRequest) => {
    const { attemptId } = request.params as { attemptId: string };
    const result = await deps.pool.query(
      `SELECT ${PROJECTION_SQL} FROM attempts WHERE attempt_id = $1`,
      [attemptId]
    );
    if (result.rows.length === 0) {
      throw new AppError('attempt not found', { code: 'not_found' });
    }
    return result.rows[0];
  });
}
