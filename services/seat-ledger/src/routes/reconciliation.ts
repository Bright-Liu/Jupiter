/**
 * 对账报告路由（task 12）。
 *
 * - POST /ledger/v1/reconciliation/newapi-import：仅 admin。New API 聚合计数的
 *   显式导入（requests/successes/source），直接落 reconciliation_reports 一条
 *   status='aggregate_only' 候选行（official_* 存导入值、platform_* 为 NULL、
 *   note 记 source），供 runAggregateCheck 就地回填平台侧计数。不建立任何到
 *   New API 的数据库或 HTTP 连接——官方数值只来自本请求体。
 * - POST /ledger/v1/reconciliation/run：仅 admin。kind=quota_diff 走
 *   runQuotaDiff，kind=aggregate_check 走 runAggregateCheck；flagged 行数累加
 *   jupiter_ledger_reconciliation_diffs_total（label report_type）。
 * - GET /ledger/v1/reconciliation：admin+ops。分页复用 task 9 规则，支持
 *   report_type/status/channel/model 与窗口（from/to 按 window_start）过滤。
 *
 * 校验失败 400 invalid_parameter，消息只含字段路径不回显提交值（与 snapshots
 * 路由同一姿态）；错误码与响应形态复用 task 9 的 AppError 处理器。
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

import { requireAdmin, requireAnyAdmin } from '../auth.js';
import type { LedgerConfig } from '../config.js';
import { AppError } from '../errors.js';
import type { LedgerMetrics } from '../metrics.js';
import { parsePagination } from '../pagination.js';
import { runAggregateCheck } from '../reconciliation/aggregate-check.js';
import {
  REPORT_PROJECTION_SQL,
  type ReconciliationReportRow,
  runQuotaDiff,
} from '../reconciliation/quota-diff.js';
import { optionalString } from './attempts.js';
import { assertWindowSpan, resolveTimeRange } from '../time-range.js';

/** ISO 8601 时间串，允许非 UTC 偏移（与快照路由同一形态）。 */
const isoDatetime = z.iso.datetime({ offset: true });

const LEDGER_KINDS = ['daily', 'weekly', 'functional'] as const;
const CHANNELS = ['channel1', 'channel2'] as const;

const runBodySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('quota_diff'),
      window_start: isoDatetime,
      window_end: isoDatetime,
      ledger_kind: z.enum(LEDGER_KINDS),
      threshold_pct: z.number().positive().max(100).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('aggregate_check'),
      window_start: isoDatetime,
      window_end: isoDatetime,
      channel: z.enum(CHANNELS).optional(),
      model: z.string().min(1).optional(),
    })
    .strict(),
]);

const importBodySchema = z
  .object({
    window_start: isoDatetime,
    window_end: isoDatetime,
    channel: z.enum(CHANNELS).optional(),
    model: z.string().min(1).optional(),
    requests: z.number().int().nonnegative(),
    successes: z.number().int().nonnegative(),
    /** 导出来源标识（如 log_export_csv），记入候选行 note。 */
    source: z.string().min(1).max(200),
  })
  .strict();

/** 校验失败消息只补第一个问题的字段路径（字段名，不是值），不回显提交值。 */
function firstIssuePathSuffix(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return '';
  const path = issue.path.map(String).join('.');
  return path.length > 0 ? ` at ${path}` : '';
}

function parseRunBody(body: unknown): z.infer<typeof runBodySchema> {
  const parsed = runBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(`request body failed validation${firstIssuePathSuffix(parsed.error)}`, {
      code: 'invalid_parameter',
    });
  }
  return parsed.data;
}

function parseImportBody(body: unknown): z.infer<typeof importBodySchema> {
  const parsed = importBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(`request body failed validation${firstIssuePathSuffix(parsed.error)}`, {
      code: 'invalid_parameter',
    });
  }
  return parsed.data;
}

/** 窗口合法性：起点必须不晚于终点。 */
function parseWindow(startIso: string, endIso: string, startName: string, endName: string): {
  windowStart: Date;
  windowEnd: Date;
} {
  const windowStart = new Date(startIso);
  const windowEnd = new Date(endIso);
  if (windowStart.getTime() > windowEnd.getTime()) {
    throw new AppError(`${startName} must not be later than ${endName}`, {
      code: 'invalid_parameter',
    });
  }
  return { windowStart, windowEnd };
}

const REPORT_TYPES = new Set(['quota_diff', 'aggregate_check']);
const REPORT_STATUSES = new Set(['flagged', 'ok', 'aggregate_only']);

interface ReportFilters {
  reportType?: string;
  status?: string;
  channel?: string;
  model?: string;
  from?: Date;
  to?: Date;
}

/** 解析 GET 过滤参数：report_type/status 非法值 400 invalid_parameter。
 *  from/to 不在此解析——tasks 3.4 起由 resolveTimeRange 统一收敛（路由层）。 */
function parseReportFilters(query: Record<string, unknown>): ReportFilters {
  const filters: ReportFilters = {
    reportType: optionalString(query, 'report_type'),
    status: optionalString(query, 'status'),
    channel: optionalString(query, 'channel'),
    model: optionalString(query, 'model'),
  };
  if (filters.reportType !== undefined && !REPORT_TYPES.has(filters.reportType)) {
    throw new AppError('report_type must be one of quota_diff, aggregate_check', {
      code: 'invalid_parameter',
    });
  }
  if (filters.status !== undefined && !REPORT_STATUSES.has(filters.status)) {
    throw new AppError('status must be one of flagged, ok, aggregate_only', {
      code: 'invalid_parameter',
    });
  }
  return filters;
}

/** 由过滤条件构造 WHERE 片段：值全部走占位符，SQL 文本只有固定比较片段。 */
function buildReportWhere(filters: ReportFilters): { sql: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const addCondition = (fragment: string, value: unknown): void => {
    params.push(value);
    conditions.push(`${fragment}$${params.length}`);
  };

  if (filters.reportType !== undefined) addCondition('report_type = ', filters.reportType);
  if (filters.status !== undefined) addCondition('status = ', filters.status);
  if (filters.channel !== undefined) addCondition('channel = ', filters.channel);
  if (filters.model !== undefined) addCondition('model = ', filters.model);
  if (filters.from !== undefined) addCondition('window_start >= ', filters.from);
  if (filters.to !== undefined) addCondition('window_start <= ', filters.to);

  return { sql: conditions.length > 0 ? conditions.join(' AND ') : 'TRUE', params };
}

/** 注册对账报告路由。 */
export function registerReconciliationRoutes(
  app: FastifyInstance,
  deps: { config: LedgerConfig; pool: Pool; metrics: LedgerMetrics }
): void {
  const adminOnly = requireAdmin(deps.config);
  const adminOrOps = requireAnyAdmin(deps.config);

  app.post(
    '/ledger/v1/reconciliation/newapi-import',
    { preHandler: adminOnly },
    async (request, reply) => {
      const body = parseImportBody(request.body);
      const { windowStart, windowEnd } = parseWindow(
        body.window_start,
        body.window_end,
        'window_start',
        'window_end'
      );
      // 窗口跨度上限（tasks 3.4）：导入的声明窗口与 run 同规约束
      assertWindowSpan(windowStart, windowEnd, deps.config.queryMaxRangeDays);

      const inserted = await deps.pool.query<ReconciliationReportRow>(
        `INSERT INTO reconciliation_reports
           (report_type, identity_id, ledger_kind, channel, model, window_start, window_end,
            official_requests, official_successes, status, note)
         VALUES ('aggregate_check', NULL, NULL, $1, $2, $3, $4, $5, $6, 'aggregate_only', $7)
         RETURNING ${REPORT_PROJECTION_SQL}`,
        [
          body.channel ?? null,
          body.model ?? null,
          windowStart,
          windowEnd,
          body.requests,
          body.successes,
          `New API 聚合导入候选行（source=${body.source}）：待 aggregate_check 与平台 attempts 比对`,
        ]
      );
      const row = inserted.rows[0];
      if (row === undefined) {
        throw new AppError('import write returned no row', { code: 'internal_error' });
      }
      return await reply.status(201).send(row);
    }
  );

  app.post('/ledger/v1/reconciliation/run', { preHandler: adminOnly }, async (request) => {
    const body = parseRunBody(request.body);

    if (body.kind === 'quota_diff') {
      const { windowStart, windowEnd } = parseWindow(
        body.window_start,
        body.window_end,
        'window_start',
        'window_end'
      );
      // 窗口跨度上限（tasks 3.4 / design.md D10）：run 的对账窗口有界
      assertWindowSpan(windowStart, windowEnd, deps.config.queryMaxRangeDays);
      const reportRows = await runQuotaDiff(deps.pool, {
        windowStart,
        windowEnd,
        ledgerKind: body.ledger_kind,
        thresholdPct: body.threshold_pct ?? deps.config.reconciliationDiffThresholdPct,
      });
      const flagged = reportRows.filter((row) => row.status === 'flagged').length;
      deps.metrics.incReconciliationDiffs('quota_diff', flagged);
      return { report_rows: reportRows, flagged };
    }

    const { windowStart, windowEnd } = parseWindow(
      body.window_start,
      body.window_end,
      'window_start',
      'window_end'
    );
    assertWindowSpan(windowStart, windowEnd, deps.config.queryMaxRangeDays);
    const reportRows = await runAggregateCheck(deps.pool, {
      windowStart,
      windowEnd,
      channel: body.channel,
      model: body.model,
    });
    // aggregate_check 行 status 恒为 aggregate_only，不产生 flagged 判定
    const flagged = reportRows.filter((row) => row.status === 'flagged').length;
    deps.metrics.incReconciliationDiffs('aggregate_check', flagged);
    return { report_rows: reportRows, flagged };
  });

  app.get('/ledger/v1/reconciliation', { preHandler: adminOrOps }, async (request: FastifyRequest) => {
    const query = request.query as Record<string, unknown>;
    const pagination = parsePagination(query);
    const filters = parseReportFilters(query);
    // 时间窗口统一收敛（tasks 3.4）：缺省近 7 天，跨度 ≤ queryMaxRangeDays
    const range = resolveTimeRange(query, { defaultDays: 7, maxDays: deps.config.queryMaxRangeDays });
    filters.from = range.from;
    filters.to = range.to;
    const where = buildReportWhere(filters);

    const rowsResult = await deps.pool.query<ReconciliationReportRow>(
      `SELECT ${REPORT_PROJECTION_SQL} FROM reconciliation_reports WHERE ${where.sql} ` +
        `ORDER BY window_start DESC, report_type ASC, report_id ASC ` +
        `LIMIT $${where.params.length + 1} OFFSET $${where.params.length + 2}`,
      [...where.params, pagination.limit, pagination.offset]
    );
    const totalResult = await deps.pool.query<{ total: string }>(
      `SELECT count(*)::bigint AS total FROM reconciliation_reports WHERE ${where.sql}`,
      where.params
    );

    return {
      items: rowsResult.rows,
      total: Number(totalResult.rows[0]?.total ?? 0),
      page: pagination.page,
      page_size: pagination.pageSize,
    };
  });
}
