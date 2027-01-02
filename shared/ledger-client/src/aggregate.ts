/**
 * 聚合维度推导（tasks 3.1 的纯函数部分）。
 *
 * 账种（ledger_kind）与窗口起点（window_start）是 identity_usage_daily /
 * identity_usage_weekly 两张聚合表的分组维度。台账事件 schema 没有账种字段，
 * 本 change 按通道推导：channel1（Assistant 查询池）→ daily（日池）、
 * channel2（agy 周池）→ weekly。functional（功能账）是聚合表的保留维度，
 * 写入路径暂不产出，待生图/视频口径有契约字段时扩展（见 verification-report）。
 *
 * 窗口一律按 UTC 截断：daily 截到当日零点，weekly 截到本周一零点。
 * 官方窗口重置时刻的时区语义由快照侧（window_reset_at）另行保存。
 */

export type LedgerKind = 'daily' | 'weekly' | 'functional';

import { FORBIDDEN_ERROR_CLASSES, RATE_LIMITED_ERROR_CLASSES } from '@jupiter/contracts';

import type { AffectedKey, TransactionRunner } from './writer.js';

/**
 * 用量聚合重算与查询（tasks 3.1 的 SQL 部分）。
 *
 * recomputeAggregates 在写入事务内、COMMIT 之前执行：对每个受影响分组
 * 先 DELETE 该分组行，再从 attempts 按 INSERT ... SELECT 重算，天然幂等。
 * 窗口归属统一规则：行属于某分组当且仅当
 * coalesce(finished_at, started_at, received_at) ∈ [window_start, window_start + 1day|7days)
 * （timestamptz 范围比较，不用 date_trunc，避免依赖会话时区）。该规则与
 * writer 的 deriveAffectedKeys（start 用 started_at??received_at、end 用
 * finished_at）一致：跨窗口完成的尝试最终归属结束窗口。
 *
 * error_class 约定（tasks 3.1 / design.md D8）：error_class 是 contracts 词表
 * 之外的自由字符串，聚合不写死 '429'/'403' 字面量，改以 `= ANY($n)` 消费
 * contracts 导出的分类桶成员数组（RATE_LIMITED_ERROR_CLASSES /
 * FORBIDDEN_ERROR_CLASSES）；未登记字符串与 null 不进任何计数列。
 */

/** 按通道推导账种；model 参数为将来按模型扩展功能账预留，当前不参与推导。 */
export function deriveLedgerKind(channel: 'channel1' | 'channel2', model: string): LedgerKind {
  void model;
  return channel === 'channel1' ? 'daily' : 'weekly';
}

/** 账种对应的窗口起点：daily 当日零点、weekly 本周一零点（UTC）。 */
export function windowStartFor(kind: Extract<LedgerKind, 'daily' | 'weekly'>, at: Date): Date {
  const dayStart = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  if (kind === 'daily') return dayStart;
  // getUTCDay(): 0=周日 … 6=周六；换算成距周一的天数后回退。
  const daysSinceMonday = (dayStart.getUTCDay() + 6) % 7;
  dayStart.setUTCDate(dayStart.getUTCDate() - daysSinceMonday);
  return dayStart;
}

/** 用量查询过滤条件。kinds 缺省查两表；since/until 按窗口起点比较；
 *  limit/offset 服务端分页（tasks 3.3），limit 缺省时返回全部行。 */
export interface IdentityUsageFilter {
  identity_id?: string;
  kinds?: ('daily' | 'weekly')[];
  models?: string[];
  since?: string;
  until?: string;
  /** 本页行数上限（SQL LIMIT）；缺省不分页。 */
  limit?: number;
  /** SQL OFFSET，与 limit 配套。 */
  offset?: number;
}

/** queryIdentityUsage 的结果：本页行 + 满足过滤条件的总行数（不受分页影响）。 */
export interface IdentityUsagePage {
  rows: IdentityUsageRow[];
  total: number;
}

/**
 * identity_usage_daily / identity_usage_weekly 的一行聚合结果。
 *
 * bigint 列（token 五列）pg 驱动以字符串返回；timestamptz 列为 Date。
 */
export interface IdentityUsageRow {
  identity_id: string;
  ledger_kind: string;
  window_start: Date;
  model: string;
  attempts_count: number;
  success_count: number;
  failed_count: number;
  query_count: number;
  status_429_count: number;
  status_403_count: number;
  prompt_tokens: string;
  candidates_tokens: string;
  thoughts_tokens: string;
  cached_tokens: string;
  total_tokens: string;
  last_used_at: Date | null;
}

/** 两张聚合表共有的列清单（重算 INSERT 与用量查询共用）。 */
const USAGE_COLUMNS =
  'identity_id, ledger_kind, window_start, model, attempts_count, success_count, failed_count, ' +
  'query_count, status_429_count, status_403_count, prompt_tokens, candidates_tokens, ' +
  'thoughts_tokens, cached_tokens, total_tokens, last_used_at';

/**
 * 聚合重算注入真身：对每个分组键先 DELETE 再 INSERT ... SELECT 重算。
 *
 * daily 表只统计 channel='channel1'、weekly 表只统计 channel='channel2'；
 * ledger_kind 按分组键的字面量落表（当前只有 daily/weekly，functional 为保留维度）。
 * 计数定义（与变更简报 Interfaces 节一致）：
 * - attempts_count = count(*)，success/failed 按 status 过滤
 * - query_count = count(channel='channel1' AND status<>'started')
 * - status_429/403_count 按 contracts 分类桶成员数组 ANY 匹配（tasks 3.1）
 * - token 五列 = sum(...)，SUM 忽略 NULL，空组 COALESCE 成 0
 * - last_used_at = max(coalesce(finished_at, received_at))
 */
export async function recomputeAggregates(
  runner: TransactionRunner,
  keys: AffectedKey[],
): Promise<void> {
  for (const key of keys) {
    // 已知边界：跨窗口尝试（如 23:59 开始、次日 0:01 结束）结束时只重算结束窗口
    // 的键，起始窗口的旧聚合行暂态保留开始时的计数，直至该键下次被触碰才自愈
    // （keyed recompute 固有行为，与简报窗口归属规则一致；对账走 reconciliation）。
    const isWeekly = key.ledger_kind === 'weekly';
    const table = isWeekly ? 'identity_usage_weekly' : 'identity_usage_daily';
    const channel = isWeekly ? 'channel2' : 'channel1';
    const windowLength = isWeekly ? '7 days' : '1 day';
    await runner.query(
      `DELETE FROM ${table} WHERE identity_id = $1 AND ledger_kind = $2 AND window_start = $3::timestamptz AND model = $4`,
      [key.identity_id, key.ledger_kind, key.window_start, key.model],
    );
    // 直连调用（不经 writer）传无匹配尝试的键会插入一条全 0 计数行；
    // writer 路径的 keys 必来自真实事件，不会出现该形态。
    await runner.query(
      `INSERT INTO ${table} (${USAGE_COLUMNS})
       SELECT $1::text, $2::text, $3::timestamptz, $4::text,
              count(*),
              count(*) FILTER (WHERE status = 'success'),
              count(*) FILTER (WHERE status = 'failed'),
              count(*) FILTER (WHERE channel = 'channel1' AND status <> 'started'),
              count(*) FILTER (WHERE error_class = ANY($5::text[])),
              count(*) FILTER (WHERE error_class = ANY($6::text[])),
              COALESCE(sum(prompt_tokens), 0),
              COALESCE(sum(candidates_tokens), 0),
              COALESCE(sum(thoughts_tokens), 0),
              COALESCE(sum(cached_tokens), 0),
              COALESCE(sum(total_tokens), 0),
              max(coalesce(finished_at, received_at))
       FROM attempts
       WHERE identity_id = $1
         AND channel = '${channel}'
         AND model = $4
         AND coalesce(finished_at, started_at, received_at) >= $3::timestamptz
         AND coalesce(finished_at, started_at, received_at) < $3::timestamptz + interval '${windowLength}'`,
      [
        key.identity_id,
        key.ledger_kind,
        key.window_start,
        key.model,
        // 桶成员数组与 seat-ledger models 路由共用 contracts 同一导出（D8 禁止字面量）
        [...RATE_LIMITED_ERROR_CLASSES],
        [...FORBIDDEN_ERROR_CLASSES],
      ],
    );
  }
}

/**
 * 用量查询（tasks 3.3）：daily+weekly 两表 UNION ALL，window_start 降序，
 * 返回本页行与 total 计数（total 用不含 ORDER BY/LIMIT 的同谓词子查询独立计数）。
 *
 * kinds 只映射两表选取（只选 daily 表 / 只选 weekly 表 / 两者；缺省两者，
 * 空数组两表都不选返回空）；过滤条件全部参数化，since/until 按 window_start
 * 比较（since 含起点、until 含终点）。两分支共用同一份参数，占位符下标一致。
 */
export async function queryIdentityUsage(
  runner: TransactionRunner,
  filter: IdentityUsageFilter,
): Promise<IdentityUsagePage> {
  const kinds = filter.kinds;
  const wantDaily = kinds === undefined || kinds.includes('daily');
  const wantWeekly = kinds === undefined || kinds.includes('weekly');
  if (!wantDaily && !wantWeekly) return { rows: [], total: 0 };

  const conditions: string[] = [];
  const params: unknown[] = [];
  const addCondition = (sql: string, param: unknown): void => {
    params.push(param);
    conditions.push(`${sql}$${params.length}`);
  };
  if (filter.identity_id !== undefined) {
    addCondition('identity_id = ', filter.identity_id);
  }
  // models 语义与 kinds 不同：空数组视为不过滤返回全量；kinds 空数组映射
  // 两表都不选、返回空集（两行为均为有意设计，勿「统一」掉任何一侧）。
  if (filter.models !== undefined && filter.models.length > 0) {
    addCondition('model = ANY(', filter.models);
  }
  if (filter.since !== undefined) {
    addCondition('window_start >= ', filter.since);
  }
  if (filter.until !== undefined) {
    addCondition('window_start <= ', filter.until);
  }
  const whereSql = conditions.length > 0 ? conditions.join(' AND ') : 'TRUE';

  const branch = (table: string): string =>
    `SELECT ${USAGE_COLUMNS} FROM ${table} WHERE ${whereSql}`;
  const branches: string[] = [];
  if (wantDaily) branches.push(branch('identity_usage_daily'));
  if (wantWeekly) branches.push(branch('identity_usage_weekly'));

  const unionSql = branches.join(' UNION ALL ');

  // total 用同谓词子查询独立计数（::bigint 防 int4 溢出），不受分页影响
  const totalResult = await runner.query(
    `SELECT count(*)::bigint AS total FROM (${unionSql}) AS usage_union`,
    params
  );
  const total = Number((totalResult.rows[0] as { total?: string } | undefined)?.total ?? 0);

  // limit 缺省不分页（保持全量语义）；提供时占位符接在过滤参数之后
  let rowsSql = `${unionSql} ORDER BY window_start DESC`;
  const pageParams = [...params];
  if (filter.limit !== undefined) {
    pageParams.push(filter.limit, filter.offset ?? 0);
    rowsSql += ` LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`;
  }
  const result = await runner.query(rowsSql, pageParams);
  return {
    rows: result.rows.map((raw) => {
      const row = raw as Record<string, unknown>;
      return {
        identity_id: row.identity_id as string,
        ledger_kind: row.ledger_kind as string,
        window_start: row.window_start as Date,
        model: row.model as string,
        attempts_count: row.attempts_count as number,
        success_count: row.success_count as number,
        failed_count: row.failed_count as number,
        query_count: row.query_count as number,
        status_429_count: row.status_429_count as number,
        status_403_count: row.status_403_count as number,
        prompt_tokens: row.prompt_tokens as string,
        candidates_tokens: row.candidates_tokens as string,
        thoughts_tokens: row.thoughts_tokens as string,
        cached_tokens: row.cached_tokens as string,
        total_tokens: row.total_tokens as string,
        last_used_at: (row.last_used_at as Date | null) ?? null,
      };
    }),
    total,
  };
}

