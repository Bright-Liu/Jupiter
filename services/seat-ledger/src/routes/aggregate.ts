/**
 * 聚合查询路由（task 9）。
 *
 * /aggregate/models：直查 seat_ledger.attempts 按 model 分组聚合，计数语义与
 * shared/ledger-client 的 recomputeAggregates（Task 7）一致：
 * - attempts_count = count(*)
 * - success_count = count(status='success')
 * - query_count = count(channel='channel1' AND status<>'started')（通道一按次计量）
 * - status_429/403_count 按 error_class 数字字符串精确匹配
 * - token 五列 = sum(...)，空组 COALESCE 成 0
 * /aggregate/identities：透传 shared/ledger-client 的 queryIdentityUsage，
 * 本模块不重写聚合 SQL。
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { queryIdentityUsage } from '@jupiter/ledger-client';

import { requireAnyAdmin } from '../auth.js';
import type { LedgerConfig } from '../config.js';
import { AppError } from '../errors.js';
import { parsePagination } from '../pagination.js';
import {
  buildAttemptWhere,
  optionalString,
  parseAttemptFilters,
  parseTimestamp,
} from './attempts.js';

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
    const where = buildAttemptWhere(filters);

    const rowsResult = await deps.pool.query(
      `SELECT model, ` +
        `count(*)::int AS attempts_count, ` +
        `count(*) FILTER (WHERE status = 'success')::int AS success_count, ` +
        `count(*) FILTER (WHERE channel = 'channel1' AND status <> 'started')::int AS query_count, ` +
        `count(*) FILTER (WHERE error_class = '429')::int AS status_429_count, ` +
        `count(*) FILTER (WHERE error_class = '403')::int AS status_403_count, ` +
        `${TOKEN_SUMS_SQL} ` +
        `FROM attempts WHERE ${where.sql} ` +
        `GROUP BY model ORDER BY attempts_count DESC, model ASC ` +
        `LIMIT $${where.params.length + 1} OFFSET $${where.params.length + 2}`,
      [...where.params, pagination.limit, pagination.offset]
    );
    const totalResult = await deps.pool.query<{ total: number }>(
      `SELECT count(DISTINCT model)::int AS total FROM attempts WHERE ${where.sql}`,
      where.params
    );

    return {
      items: rowsResult.rows,
      total: totalResult.rows[0]?.total ?? 0,
      page: pagination.page,
      page_size: pagination.pageSize,
    };
  });

  app.get('/ledger/v1/aggregate/identities', { preHandler }, async (request: FastifyRequest) => {
    const query = request.query as Record<string, unknown>;
    const identityId = optionalString(query, 'identity_id');
    const kinds = parseKinds(query);
    const sinceRaw = optionalString(query, 'since');
    const untilRaw = optionalString(query, 'until');
    // 缺省查近 7 天的窗口；调用方显式给定 until 时不再套默认 since，
    // 否则历史回看（until 早于 7 天前）会被默认下界静默清空。
    const since =
      sinceRaw !== undefined
        ? parseTimestamp(sinceRaw, 'since')
        : untilRaw !== undefined
          ? undefined
          : new Date(Date.now() - 7 * 24 * 3600 * 1000);

    const rows = await queryIdentityUsage(deps.pool, {
      identity_id: identityId,
      kinds,
      since: since !== undefined ? since.toISOString() : undefined,
      until: untilRaw !== undefined ? parseTimestamp(untilRaw, 'until').toISOString() : undefined,
    });
    return { items: rows };
  });
}
