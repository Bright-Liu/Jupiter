/**
 * New API 聚合核对（task 12）。
 *
 * 拿不到共同请求标识时，只按时间窗/通道/模型比较总量（design.md D4），
 * 不宣称逐请求还原。官方侧数值来自 newapi-import 显式导入的报告行
 * （requests/successes 存 official_requests/official_successes），平台侧现算：
 * - platform_requests = attempts 的 count(*)（含 started）
 * - platform_successes = count(status='success')
 *
 * 导入值存储形态（实现选择）：POST /ledger/v1/reconciliation/newapi-import 直接
 * 在 reconciliation_reports 落一条 status='aggregate_only' 的候选行，platform_*
 * 四列为 NULL、note 记 source；runAggregateCheck 按窗口（与可选 channel/model）
 * 取这些行，就地回填平台侧计数并把 note 固定为「聚合核对结论；导入原 note」，
 * source 线索保留。不建新表、不改 Task 4 迁移。重复 run 会对同一批行重算
 * （幂等刷新平台侧计数，note 不重复追加）。
 *
 * 行 status 恒为 aggregate_only：本核对不产生 flagged 判定，只呈现两侧总量。
 *
 * 红线：官方数值只来自显式导入的数据库行，本模块不建立任何到 New API 的
 * 数据库或 HTTP 连接；对 attempts 只读。
 */

import type { TransactionRunner } from '@jupiter/ledger-client';

import { REPORT_PROJECTION_SQL, type ReconciliationReportRow } from './quota-diff.js';

export interface AggregateCheckParams {
  windowStart: Date;
  windowEnd: Date;
  channel?: string;
  model?: string;
}

/** attempts 的时间归属表达式，与 task 7 聚合与 task 9 查询窗口一致。 */
const EFFECTIVE_TIME_SQL = 'coalesce(finished_at, started_at, received_at)';

/** 聚合核对结论 note：必须明确「聚合核对」且不宣称逐请求还原。 */
const AGGREGATE_NOTE =
  '聚合核对：按时间窗/通道/模型比较总量（非逐请求还原），平台侧来自 attempts 聚合';

/**
 * 回填时的 note 结构固定为「AGGREGATE_NOTE；导入原 note」，导入原 note 里
 * 的 source 线索因此永久保留。原 note 已以 AGGREGATE_NOTE 开头（重复 run）
 * 时原样保留，不无限追加。
 */
function buildResultNote(existing: string | null): string {
  if (existing === null || existing.length === 0) return AGGREGATE_NOTE;
  if (existing.startsWith(AGGREGATE_NOTE)) return existing;
  return `${AGGREGATE_NOTE}；${existing}`;
}

interface CandidateRow extends ReconciliationReportRow {
  channel: string | null;
  model: string | null;
}

interface PlatformCountsRow {
  attempts_count: string;
  success_count: string;
}

/**
 * 执行聚合核对：对窗口内每条已导入的 aggregate_only 行回填平台侧计数，
 * 返回更新后的行。无导入行时返回空数组（不产出行）。
 */
export async function runAggregateCheck(
  runner: TransactionRunner,
  params: AggregateCheckParams
): Promise<ReconciliationReportRow[]> {
  // 候选行 = 该窗口（及可选通道/模型过滤）下的全部 aggregate_check 行。
  // 已回填过的行再次入选：重复 run 即幂等刷新平台侧计数。
  const conditions = [
    "report_type = 'aggregate_check'",
    'window_start = $1',
    'window_end = $2',
  ];
  const candidateParams: unknown[] = [params.windowStart, params.windowEnd];
  if (params.channel !== undefined) {
    candidateParams.push(params.channel);
    conditions.push(`channel = $${candidateParams.length}`);
  }
  if (params.model !== undefined) {
    candidateParams.push(params.model);
    conditions.push(`model = $${candidateParams.length}`);
  }
  const candidates = await runner.query(
    `SELECT ${REPORT_PROJECTION_SQL} FROM reconciliation_reports ` +
      `WHERE ${conditions.join(' AND ')} ORDER BY report_id`,
    candidateParams
  );
  const candidateRows = candidates.rows as CandidateRow[];

  const rows: ReconciliationReportRow[] = [];
  for (const candidate of candidateRows) {
    // 平台侧聚合按候选行自己的 channel/model 收窄（NULL 表示导入未给该维度，
    // 平台侧也不过滤）；窗口用候选行自身的窗口，保证两侧口径一致。
    const countParams: unknown[] = [candidate.window_start, candidate.window_end];
    const countConditions = [
      `${EFFECTIVE_TIME_SQL} >= $1`,
      `${EFFECTIVE_TIME_SQL} < $2`,
    ];
    if (candidate.channel !== null) {
      countParams.push(candidate.channel);
      countConditions.push(`channel = $${countParams.length}`);
    }
    if (candidate.model !== null) {
      countParams.push(candidate.model);
      countConditions.push(`model = $${countParams.length}`);
    }
    const counts = await runner.query(
      `SELECT count(*)::bigint AS attempts_count, ` +
        `count(*) FILTER (WHERE status = 'success')::bigint AS success_count ` +
        `FROM attempts WHERE ${countConditions.join(' AND ')}`,
      countParams
    );
    const countsRow = (counts.rows as PlatformCountsRow[])[0];
    const platformRequests = Number(countsRow?.attempts_count ?? 0);
    const platformSuccesses = Number(countsRow?.success_count ?? 0);

    const updated = await runner.query(
      `UPDATE reconciliation_reports
       SET platform_requests = $1, platform_successes = $2, note = $3
       WHERE report_id = $4
       RETURNING ${REPORT_PROJECTION_SQL}`,
      [platformRequests, platformSuccesses, buildResultNote(candidate.note), candidate.report_id]
    );
    const row = (updated.rows as ReconciliationReportRow[])[0];
    if (row !== undefined) rows.push(row);
  }
  return rows;
}
