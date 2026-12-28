/**
 * 聚合查询路由（task 9）。
 *
 * /aggregate/models：直查 seat_ledger.attempts 按 model 分组聚合，计数语义与
 * shared/ledger-client 的 recomputeAggregates（Task 7）一致：
 * - attempts_count = count(*)
 * - success_count = count(status='success')
 * - query_count = count(channel='channel1' AND status<>'started')（通道一按次计量）
 * - status_429/403_count 按 contracts 分类桶成员数组 ANY 匹配（tasks 3.1，
 *   与 shared/ledger-client 的 recomputeAggregates 共用同一导出，禁止字面量）
 * - token 五列 = sum(...)，空组 COALESCE 成 0
 * /aggregate/identities：透传 shared/ledger-client 的 queryIdentityUsage，
 * 本模块不重写聚合 SQL；tasks 3.3 起接 parsePagination，响应为
 * {items, total, page, page_size}（total 为满足过滤条件的行数，不受分页影响）。
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { FORBIDDEN_ERROR_CLASSES, RATE_LIMITED_ERROR_CLASSES } from '@jupiter/contracts';
import { queryIdentityUsage } from '@jupiter/ledger-client';

import { requireAnyAdmin } from '../auth.js';
import type { LedgerConfig } from '../config.js';
import { AppError } from '../errors.js';
import { parsePagination } from '../pagination.js';
import {
  buildAttemptWhere,
  optionalString,
  parseAttemptFilters,
} from './attempts.js';
import { resolveTimeRange } from '../time-range.js';

/** token 列的聚合输出（COALESCE 成 0，bigint 经 ::text 保持字符串形态）。 */
const TOKEN_SUMS_SQL =
  'COALESCE(sum(prompt_tokens), 0)::text AS prompt_tokens, ' +
  'COALESCE(sum(candidates_tokens), 0)::text AS candidates_tokens, ' +
  'COALESCE(sum(thoughts_tokens), 0)::text AS thoughts_tokens, ' +
  'COALESCE(sum(cached_tokens), 0)::text AS cached_tokens, ' +
  'COALESCE(sum(total_tokens), 0)::text AS total_tokens';

/** /aggregate/identities 的账种白名单：逗号分隔，映射到 daily/weekly 两表选取。 */
const VALID_KINDS = new Set(['daily', 'weekly']);

function parseKinds(query: Record<string, unknown>): ('daily' | 'weekly')[] | undefined {
  const raw = optionalString(query, 'kinds');
  if (raw === undefined) return undefined;
  const kinds = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (kinds.length === 0) return undefined;
  for (const kind of kinds) {
    if (!VALID_KINDS.has(kind)) {
      throw new AppError('kinds must be a comma-separated list of daily, weekly', {
        code: 'invalid_parameter',
      });
    }
  }
  return kinds as ('daily' | 'weekly')[];
}

/** 注册聚合查询路由。 */
export function registerAggregateRoutes(
  app: FastifyInstance,
  deps: { config: LedgerConfig; pool: Pool }
): void {
  const preHandler = requireAnyAdmin(deps.config);

  app.get('/ledger/v1/aggregate/models', { preHandler }, async (request: FastifyRequest) => {
    const query = request.query as Record<string, unknown>;
    const pagination = parsePagination(query);
    const filters = parseAttemptFilters(query);
    // 时间窗口统一收敛（tasks 3.4）：缺省近 7 天，跨度 ≤ queryMaxRangeDays
    const range = resolveTimeRange(query, { defaultDays: 7, maxDays: deps.config.queryMaxRangeDays });
    filters.from = range.from;
    filters.to = range.to;
    const where = buildAttemptWhere(filters);

    // 计数列用 ::bigint 避免 int4 溢出；pg 驱动把 bigint 以字符串返回，
    // JS 侧转回 number 保持计数类型与 ledger-client IdentityUsageRow 一致。
    // 分类桶数组占位在 where 参数之后、limit/offset 之前（$n+1 / $n+2）。
    const rowsResult = await deps.pool.query<{
      model: string;
      attempts_count: string;
      success_count: string;
      query_count: string;
      status_429_count: string;
      status_403_count: string;
      prompt_tokens: string;
      candidates_tokens: string;
      thoughts_tokens: string;
      cached_tokens: string;
      total_tokens: string;
    }>(
      `SELECT model, ` +
        `count(*)::bigint AS attempts_count, ` +
        `count(*) FILTER (WHERE status = 'success')::bigint AS success_count, ` +
        `count(*) FILTER (WHERE channel = 'channel1' AND status <> 'started')::bigint AS query_count, ` +
        `count(*) FILTER (WHERE error_class = ANY($${where.params.length + 1}::text[]))::bigint AS status_429_count, ` +
        `count(*) FILTER (WHERE error_class = ANY($${where.params.length + 2}::text[]))::bigint AS status_403_count, ` +
        `${TOKEN_SUMS_SQL} ` +
        `FROM attempts WHERE ${where.sql} ` +
        `GROUP BY model ORDER BY attempts_count DESC, model ASC ` +
        `LIMIT $${where.params.length + 3} OFFSET $${where.params.length + 4}`,
      [
        ...where.params,
        [...RATE_LIMITED_ERROR_CLASSES],
        [...FORBIDDEN_ERROR_CLASSES],
        pagination.limit,
        pagination.offset,
      ]
    );
    const totalResult = await deps.pool.query<{ total: string }>(
      `SELECT count(DISTINCT model)::bigint AS total FROM attempts WHERE ${where.sql}`,
      where.params
    );

    const items = rowsResult.rows.map((row) => ({
      model: row.model,
      attempts_count: Number(row.attempts_count),
      success_count: Number(row.success_count),
      query_count: Number(row.query_count),
      status_429_count: Number(row.status_429_count),
      status_403_count: Number(row.status_403_count),
      prompt_tokens: row.prompt_tokens,
      candidates_tokens: row.candidates_tokens,
      thoughts_tokens: row.thoughts_tokens,
      cached_tokens: row.cached_tokens,
      total_tokens: row.total_tokens,
    }));

    return {
      items,
      total: Number(totalResult.rows[0]?.total ?? 0),
      page: pagination.page,
      page_size: pagination.pageSize,
    };
  });

  app.get('/ledger/v1/aggregate/identities', { preHandler }, async (request: FastifyRequest) => {
    const query = request.query as Record<string, unknown>;
    const pagination = parsePagination(query);
    const identityId = optionalString(query, 'identity_id');
    const kinds = parseKinds(query);
    // 时间窗口统一收敛（tasks 3.4，取代旧的「显式 until 不加默认 since」分支）：
    // 缺省近 7 天、单端按 maxDays 补齐、跨度超限 400——历史回看同样被上限截断。
    const range = resolveTimeRange(query, {
      defaultDays: 7,
      maxDays: deps.config.queryMaxRangeDays,
      fromName: 'since',
      toName: 'until',
    });

    const { rows, total } = await queryIdentityUsage(deps.pool, {
      identity_id: identityId,
      kinds,
      since: range.from.toISOString(),
      until: range.to.toISOString(),
      limit: pagination.limit,
      offset: pagination.offset,
    });
    return {
      items: rows,
      total,
      page: pagination.page,
      page_size: pagination.pageSize,
    };
  });
}
