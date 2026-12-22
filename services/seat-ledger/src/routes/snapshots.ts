/**
 * 官方额度快照写入与查询路由（task 11）。
 *
 * POST /ledger/v1/snapshots：仅 admin。官方 /usage 原始快照落 usage_snapshots，
 * payload 保存官方原始结构，本模块不做任何字段推算或改写。唯一约束
 * (identity_id, ledger_kind, collected_at) 冲突时按最新提交值覆盖
 * bucket_type/window_start/reset_time/used_queries/used_tokens/payload 六列，
 * 重复提交同样 201，不新增行（幂等 upsert）。
 *
 * GET /ledger/v1/snapshots：admin+ops。按 collected_at 降序分页（task 9 分页规则），
 * 过滤参数 identity_id / ledger_kind / from / to。
 *
 * 禁存红线：payload（含嵌套层）出现 FORBIDDEN_LEDGER_FIELDS 任一键即 400，
 * 错误消息不含键名与键值；校验失败消息只含字段路径，不回显任何提交值。
 * zod 由 @jupiter/contracts 的依赖带入，本服务经 node_modules 提升解析。
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

import { FORBIDDEN_LEDGER_FIELDS } from '@jupiter/contracts';

import { requireAdmin, requireAnyAdmin } from '../auth.js';
import type { LedgerConfig } from '../config.js';
import { AppError } from '../errors.js';
import { parsePagination } from '../pagination.js';
import { optionalString, parseTimestamp } from './attempts.js';

/** 快照账种，与 usage_snapshots.ledger_kind 的 CHECK 约束一致。 */
const SNAPSHOT_LEDGER_KINDS = ['daily', 'weekly', 'functional'] as const;

/** 单行白名单投影：官方原始快照的全部业务列，created_at 由库端生成。 */
const SNAPSHOT_PROJECTION = [
  'snapshot_id',
  'identity_id',
  'scope',
  'ledger_kind',
  'bucket_type',
  'window_start',
  'reset_time',
  'used_queries',
  'used_tokens',
  'payload',
  'collected_at',
  'created_at',
] as const;

const PROJECTION_SQL = SNAPSHOT_PROJECTION.join(', ');

/** ISO 8601 时间串，允许非 UTC 偏移（官方窗口时刻可能带 +08:00 一类偏移）。 */
const isoDatetime = z.iso.datetime({ offset: true });

const snapshotBodySchema = z
  .object({
    identity_id: z.string().min(1),
    scope: z.string().min(1),
    ledger_kind: z.enum(SNAPSHOT_LEDGER_KINDS),
    /** 官方返回的原始桶类型，不做归一化。 */
    bucket_type: z.string().min(1),
    collected_at: isoDatetime,
    /** 官方给不出重置时刻时缺省，落 NULL（CD 兜底情形）。 */
    reset_time: isoDatetime.nullish(),
    window_start: isoDatetime.nullish(),
    used_queries: z.number().int().nonnegative().optional(),
    used_tokens: z.number().int().nonnegative().optional(),
    /** 官方原始结构，整体原样入 jsonb。 */
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

type SnapshotBody = z.infer<typeof snapshotBodySchema>;

/** 禁存键集合：Set 查找，避免每个请求重建。 */
const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set(FORBIDDEN_LEDGER_FIELDS);

/**
 * 深度检查值中是否出现禁存键：对象逐键、数组逐项递归，
 * 禁存键藏在嵌套结构里同样拒绝。
 */
function containsForbiddenField(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsForbiddenField(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_KEY_SET.has(key) || containsForbiddenField(record[key])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 校验失败消息只补第一个问题的字段路径（字段名，不是值）；
 * 不拼接 zod 的原始 message，避免任何提交值经消息回显。
 */
function firstIssuePathSuffix(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return '';
  const path = issue.path.map(String).join('.');
  return path.length > 0 ? ` at ${path}` : '';
}

/** 解析并校验 POST 请求体：形状不符 400 invalid_parameter；含禁存键同样 400。 */
function parseSnapshotBody(body: unknown): SnapshotBody {
  const parsed = snapshotBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(`request body failed validation${firstIssuePathSuffix(parsed.error)}`, {
      code: 'invalid_parameter',
    });
  }
  if (containsForbiddenField(parsed.data.payload)) {
    throw new AppError('payload contains forbidden ledger fields', { code: 'invalid_parameter' });
  }
  return parsed.data;
}

interface SnapshotFilters {
  identityId?: string;
  ledgerKind?: string;
  from?: Date;
  to?: Date;
}

/** 解析 GET 过滤参数：ledger_kind 非法值 400 invalid_parameter。 */
function parseSnapshotFilters(query: Record<string, unknown>): SnapshotFilters {
  const filters: SnapshotFilters = {
    identityId: optionalString(query, 'identity_id'),
    ledgerKind: optionalString(query, 'ledger_kind'),
  };
  if (
    filters.ledgerKind !== undefined &&
    !SNAPSHOT_LEDGER_KINDS.includes(filters.ledgerKind as (typeof SNAPSHOT_LEDGER_KINDS)[number])
  ) {
    throw new AppError('ledger_kind must be one of daily, weekly, functional', {
      code: 'invalid_parameter',
    });
  }
  const from = optionalString(query, 'from');
  if (from !== undefined) filters.from = parseTimestamp(from, 'from');
  const to = optionalString(query, 'to');
  if (to !== undefined) filters.to = parseTimestamp(to, 'to');
  return filters;
}

/** 由过滤条件构造 WHERE 片段：值全部走占位符，SQL 文本只有固定比较片段。 */
function buildSnapshotWhere(filters: SnapshotFilters): { sql: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const addCondition = (fragment: string, value: unknown): void => {
    params.push(value);
    conditions.push(`${fragment}$${params.length}`);
  };

  if (filters.identityId !== undefined) addCondition('identity_id = ', filters.identityId);
  if (filters.ledgerKind !== undefined) addCondition('ledger_kind = ', filters.ledgerKind);
  if (filters.from !== undefined) addCondition('collected_at >= ', filters.from);
  if (filters.to !== undefined) addCondition('collected_at <= ', filters.to);

  return { sql: conditions.length > 0 ? conditions.join(' AND ') : 'TRUE', params };
}

/** 注册官方额度快照路由。 */
export function registerSnapshotRoutes(
  app: FastifyInstance,
  deps: { config: LedgerConfig; pool: Pool }
): void {
  const adminOnly = requireAdmin(deps.config);
  const adminOrOps = requireAnyAdmin(deps.config);

  app.post('/ledger/v1/snapshots', { preHandler: adminOnly }, async (request, reply) => {
    const body = parseSnapshotBody(request.body);
    const inserted = await deps.pool.query<Record<string, unknown>>(
      `INSERT INTO usage_snapshots
         (identity_id, scope, ledger_kind, bucket_type, window_start, reset_time,
          used_queries, used_tokens, payload, collected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (identity_id, ledger_kind, collected_at) DO UPDATE SET
         bucket_type = EXCLUDED.bucket_type,
         window_start = EXCLUDED.window_start,
         reset_time = EXCLUDED.reset_time,
         used_queries = EXCLUDED.used_queries,
         used_tokens = EXCLUDED.used_tokens,
         payload = EXCLUDED.payload
       RETURNING ${PROJECTION_SQL}`,
      [
        body.identity_id,
        body.scope,
        body.ledger_kind,
        body.bucket_type,
        body.window_start ?? null,
        body.reset_time ?? null,
        body.used_queries ?? null,
        body.used_tokens ?? null,
        body.payload,
        body.collected_at,
      ]
    );
    const row = inserted.rows[0];
    if (row === undefined) {
      throw new AppError('snapshot write returned no row', { code: 'internal_error' });
    }
    // 重复提交（幂等覆盖）同样 201
    return await reply.status(201).send(row);
  });

  app.get('/ledger/v1/snapshots', { preHandler: adminOrOps }, async (request: FastifyRequest) => {
    const query = request.query as Record<string, unknown>;
    const pagination = parsePagination(query);
    const filters = parseSnapshotFilters(query);
    const where = buildSnapshotWhere(filters);

    // count 用 ::bigint 避免 int4 溢出；used_queries/used_tokens 为 bigint 列，
    // pg 以字符串返回，保持无精度损失透传（与 attempts 的 token 列一致）。
    const rowsResult = await deps.pool.query(
      `SELECT ${PROJECTION_SQL} FROM usage_snapshots WHERE ${where.sql} ` +
        `ORDER BY collected_at DESC, snapshot_id ASC ` +
        `LIMIT $${where.params.length + 1} OFFSET $${where.params.length + 2}`,
      [...where.params, pagination.limit, pagination.offset]
    );
    const totalResult = await deps.pool.query<{ total: string }>(
      `SELECT count(*)::bigint AS total FROM usage_snapshots WHERE ${where.sql}`,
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
