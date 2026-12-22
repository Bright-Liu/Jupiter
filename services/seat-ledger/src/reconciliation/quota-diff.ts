/**
 * 额度差异对账（task 12）。
 *
 * 对窗口内每个 (identity_id, ledger_kind, model) 分组，把平台侧聚合与官方
 * usage_snapshots 的同窗口最新快照比较：
 * - 平台侧：直查 attempts，计数语义与 shared/ledger-client 聚合（task 7）一致——
 *   daily 只统计 channel1、weekly 只统计 channel2、functional 为保留维度不过滤
 *   通道；时间归属用 coalesce(finished_at, started_at, received_at) 的半开区间
 *   [window_start, window_end)。
 * - 官方侧：同 (identity_id, ledger_kind, window_start) 下 collected_at 最大的
 *   快照；daily 取 used_queries、weekly 取 used_tokens、functional 各取一行。
 * - official 缺失（无快照或所需列为 NULL）→ 不产出行，防止把「拿不到官方数」
 *   误报成差异。
 * - |diff| / max(official, 1) * 100 > threshold → flagged，否则 ok。
 *
 * 红线：本模块对 attempts 只读，不写任何身份状态数据，也不建立任何到 New API
 * 的连接；结果只落 seat_ledger.reconciliation_reports。
 */

import type { LedgerKind, TransactionRunner } from '@jupiter/ledger-client';

/** reconciliation_reports 的单行投影（quota_diff / aggregate_check 共用）。 */
export const REPORT_PROJECTION = [
  'report_id',
  'report_type',
  'identity_id',
  'ledger_kind',
  'channel',
  'model',
  'window_start',
  'window_end',
  'platform_value',
  'official_value',
  'diff_value',
  'threshold_pct',
  'platform_requests',
  'official_requests',
  'platform_successes',
  'official_successes',
  'status',
  'note',
  'created_at',
] as const;

/** reconciliation_reports 的投影 SQL（quota_diff / aggregate_check / GET 共用）。 */
export const REPORT_PROJECTION_SQL = REPORT_PROJECTION.join(', ');

/** reconciliation_reports 一行：bigint 列 pg 以字符串返回，timestamptz 为 Date。 */
export interface ReconciliationReportRow {
  report_id: string;
  report_type: string;
  identity_id: string | null;
  ledger_kind: string | null;
  channel: string | null;
  model: string | null;
  window_start: Date;
  window_end: Date;
  platform_value: string | null;
  official_value: string | null;
  diff_value: string | null;
  threshold_pct: string;
  platform_requests: string | null;
  official_requests: string | null;
  platform_successes: string | null;
  official_successes: string | null;
  status: string;
  note: string | null;
  created_at: Date;
}

export interface QuotaDiffParams {
  windowStart: Date;
  windowEnd: Date;
  ledgerKind: LedgerKind;
  thresholdPct: number;
}

/** attempts 的时间归属表达式，与 task 7 聚合与 task 9 查询窗口一致。 */
const EFFECTIVE_TIME_SQL = 'coalesce(finished_at, started_at, received_at)';

/** 账种 → attempts 的通道过滤：与 task 7 两张聚合表的口径一致。 */
const CHANNEL_BY_KIND: Partial<Record<LedgerKind, string>> = {
  daily: 'channel1',
  weekly: 'channel2',
  // functional 是保留维度：不过滤通道，两个通道的用量都参与比较
};

/** 平台侧聚合输出列（query_count 按次计量、total_tokens 通道二口径求和）。 */
const PLATFORM_AGGREGATE_SQL =
  `SELECT identity_id, model, ` +
  `count(*) FILTER (WHERE channel = 'channel1' AND status <> 'started')::bigint AS query_count, ` +
  `COALESCE(sum(total_tokens), 0)::text AS total_tokens ` +
  `FROM attempts ` +
  `WHERE ${EFFECTIVE_TIME_SQL} >= $1 AND ${EFFECTIVE_TIME_SQL} < $2`;

interface PlatformAggregateRow {
  identity_id: string;
  model: string;
  query_count: string;
  total_tokens: string;
}

interface OfficialSnapshotRow {
  identity_id: string;
  used_queries: string | null;
  used_tokens: string | null;
}

/** 差额是否超阈值：|diff| / max(official, 1) * 100 > threshold。 */
function exceedsThreshold(diff: number, official: number, thresholdPct: number): boolean {
  return (Math.abs(diff) / Math.max(official, 1)) * 100 > thresholdPct;
}

/** bigint 列 pg 以字符串返回；NULL 保留为 null（按官方缺失处理）。 */
function toNumberOrNull(value: string | null): number | null {
  return value === null ? null : Number(value);
}

/**
 * 执行额度差异对账：产出并持久化 quota_diff 报告行，返回插入的行。
 * 只读 attempts 与 usage_snapshots；写仅限 reconciliation_reports。
 */
export async function runQuotaDiff(
  runner: TransactionRunner,
  params: QuotaDiffParams
): Promise<ReconciliationReportRow[]> {
  const channel = CHANNEL_BY_KIND[params.ledgerKind];
  // channel 值虽是白名单常量，仍走占位符参数，与全仓全参数化风格一致
  const channelCondition = channel !== undefined ? ' AND channel = $3' : '';
  const platformParams =
    channel !== undefined
      ? [params.windowStart, params.windowEnd, channel]
      : [params.windowStart, params.windowEnd];
  const platformResult = await runner.query(
    `${PLATFORM_AGGREGATE_SQL}${channelCondition} GROUP BY identity_id, model ORDER BY identity_id, model`,
    platformParams
  );
  const platformRows = platformResult.rows as PlatformAggregateRow[];

  // 官方侧：同 (identity, ledger_kind, window_start) 取 collected_at 最大的一条
  const officialResult = await runner.query(
    `SELECT DISTINCT ON (identity_id) identity_id, used_queries, used_tokens ` +
      `FROM usage_snapshots WHERE ledger_kind = $1 AND window_start = $2 ` +
      `ORDER BY identity_id, collected_at DESC`,
    [params.ledgerKind, params.windowStart]
  );
  const officialByIdentity = new Map(
    (officialResult.rows as OfficialSnapshotRow[]).map((row) => [row.identity_id, row])
  );

  const rows: ReconciliationReportRow[] = [];
  for (const platform of platformRows) {
    const official = officialByIdentity.get(platform.identity_id);
    if (official === undefined) continue; // 官方缺失不产出行（防误报）

    const queryCount = Number(platform.query_count);
    const totalTokens = Number(platform.total_tokens);
    // 每个分组比较的 (metric 名, 平台值, 官方值)：daily 只比 query_count、
    // weekly 只比 total_tokens、functional 两者各产一行
    const comparisons: Array<{ metric: string; platform: number; official: number | null }> =
      params.ledgerKind === 'daily'
        ? [{ metric: 'query_count', platform: queryCount, official: toNumberOrNull(official.used_queries) }]
        : params.ledgerKind === 'weekly'
          ? [{ metric: 'total_tokens', platform: totalTokens, official: toNumberOrNull(official.used_tokens) }]
          : [
              { metric: 'query_count', platform: queryCount, official: toNumberOrNull(official.used_queries) },
              { metric: 'total_tokens', platform: totalTokens, official: toNumberOrNull(official.used_tokens) },
            ];

    for (const comparison of comparisons) {
      // 快照里该口径缺数（NULL）与「无快照」同样按缺失处理，不产出行
      if (comparison.official === null) continue;
      const officialValue = comparison.official;
      const diffValue = comparison.platform - officialValue;
      const status = exceedsThreshold(diffValue, officialValue, params.thresholdPct)
        ? 'flagged'
        : 'ok';
      const inserted = await runner.query(
        `INSERT INTO reconciliation_reports
           (report_type, identity_id, ledger_kind, channel, model, window_start, window_end,
            platform_value, official_value, diff_value, threshold_pct, status, note)
         VALUES ('quota_diff', $1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING ${REPORT_PROJECTION_SQL}`,
        [
          platform.identity_id,
          params.ledgerKind,
          platform.model,
          params.windowStart,
          params.windowEnd,
          comparison.platform,
          officialValue,
          diffValue,
          params.thresholdPct,
          status,
          `额度差异对账（${comparison.metric}）：平台聚合 vs 同窗口最新官方快照，` +
            `差额百分比阈值 ${params.thresholdPct}%`,
        ]
      );
      const row = (inserted.rows as ReconciliationReportRow[])[0];
      if (row !== undefined) rows.push(row);
    }
  }
  return rows;
}
