/**
 * 额度差异对账身份级收敛单测（tasks 3.2 / design.md D9）。
 *
 * fake runner 按 SQL 次序出队行集（平台明细 → 官方快照 → INSERT RETURNING），
 * 不依赖真实 PostgreSQL。多模型夹具断言：同身份两模型只产一行报告、阈值
 * 判定基于身份总量、模型明细进 note、官方缺失/口径缺数不产出行。
 * 真实 PG 报告落库 DEFERRED-九江（tasks 3.2 验证注记）。
 */

import { describe, expect, it } from 'vitest';

import {
  convergeIdentityTotals,
  exceedsThreshold,
  runQuotaDiff,
  type PlatformModelDetailRow,
  type QuotaDiffParams,
} from '../../src/reconciliation/quota-diff.js';
import type { ReconciliationReportRow } from '../../src/reconciliation/quota-diff.js';
import type { TransactionRunner } from '@jupiter/ledger-client';

/** 按 SQL 次序出队行集、记录全部调用的 fake runner。 */
function makeQueuedRunner(queues: unknown[][]) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  let insertCount = 0;
  // INSERT 有 13 列但只有 10 个占位符：report_type 是字面量 'quota_diff'，
  // channel/model 是 NULL 字面量；参数从 identity_id 起按此列序对齐。
  const paramColumns = [
    'identity_id', 'ledger_kind', 'window_start', 'window_end', 'platform_value',
    'official_value', 'diff_value', 'threshold_pct', 'status', 'note',
  ];
  const runner: TransactionRunner = {
    query: async (sql: string, params: unknown[]) => {
      executed.push({ sql, params });
      if (sql.includes('INSERT INTO reconciliation_reports')) {
        insertCount += 1;
        const row: Record<string, unknown> = { report_id: `rep_${insertCount}`, report_type: 'quota_diff', channel: null, model: null };
        paramColumns.forEach((column, index) => {
          row[column] = params[index];
        });
        return { rowCount: 1, rows: [row] };
      }
      const rows = queues.shift() ?? [];
      return { rowCount: rows.length, rows };
    },
  };
  return { runner, executed, get insertCount() { return insertCount; } };
}

/** 平台侧按 (identity, model) 的明细行（pg bigint 字符串形态）。 */
function detailRow(
  identityId: string,
  model: string,
  queryCount: number,
  totalTokens: number,
): PlatformModelDetailRow {
  return {
    identity_id: identityId,
    model,
    query_count: String(queryCount),
    total_tokens: String(totalTokens),
  };
}

function dailyParams(thresholdPct = 5): QuotaDiffParams {
  return {
    windowStart: new Date('2026-12-28T00:00:00Z'),
    windowEnd: new Date('2026-12-29T00:00:00Z'),
    ledgerKind: 'daily',
    thresholdPct,
  };
}

describe('convergeIdentityTotals', () => {
  it('同身份两模型收敛为一行总量，models 按 model 升序', () => {
    const rows = [
      detailRow('agy-pool-001', 'gemini-b', 5, 500),
      detailRow('agy-pool-001', 'gemini-a', 6, 600),
      detailRow('agy-pool-002', 'gemini-a', 1, 100),
    ];

    const convergences = convergeIdentityTotals(rows);

    expect(convergences).toHaveLength(2);
    expect(convergences[0]!.identity_id).toBe('agy-pool-001');
    expect(convergences[0]!.query_count).toBe(11);
    expect(convergences[0]!.total_tokens).toBe(1100);
    expect(convergences[0]!.models.map((m) => m.model)).toEqual(['gemini-a', 'gemini-b']);
    expect(convergences[1]!.query_count).toBe(1);
  });

  it('空明细返回空数组', () => {
    expect(convergeIdentityTotals([])).toEqual([]);
  });
});

describe('runQuotaDiff 身份级报告', () => {
  it('同身份两模型只产一行，平台值=身份总量，note 含模型明细', async () => {
    const { runner, executed } = makeQueuedRunner([
      [detailRow('agy-pool-001', 'gemini-b', 5, 500), detailRow('agy-pool-001', 'gemini-a', 5, 500)],
      [{ identity_id: 'agy-pool-001', used_queries: '10', used_tokens: null }],
    ]);
    const params = dailyParams();

    const rows = await runQuotaDiff(runner, params);

    expect(rows).toHaveLength(1);
    const row = rows[0] as ReconciliationReportRow;
    expect(row.report_type).toBe('quota_diff');
    expect(row.identity_id).toBe('agy-pool-001');
    expect(row.model).toBeNull();
    expect(row.platform_value).toBe(10);
    expect(row.official_value).toBe(10);
    expect(row.status).toBe('ok');
    expect(row.note).toContain('models=gemini-a:5,gemini-b:5');
    // INSERT 的 channel/model 两列是 NULL 字面量（身份级行不再落模型列）
    const insert = executed.find((call) => call.sql.includes('INSERT INTO reconciliation_reports'));
    expect(insert?.sql).toContain("VALUES ('quota_diff', $1, $2, NULL, NULL,");
    expect(insert?.params[2]).toBe(params.windowStart);
  });

  it('阈值判定基于身份总量：两模型合计超阈值 → flagged', async () => {
    const { runner } = makeQueuedRunner([
      [detailRow('agy-pool-001', 'gemini-a', 6, 0), detailRow('agy-pool-001', 'gemini-b', 5, 0)],
      [{ identity_id: 'agy-pool-001', used_queries: '10', used_tokens: null }],
    ]);

    const rows = await runQuotaDiff(runner, dailyParams(5));

    // 平台总量 11 vs 官方 10：|1|/10*100 = 10% > 5% → flagged
    expect(rows).toHaveLength(1);
    expect((rows[0] as ReconciliationReportRow).status).toBe('flagged');
  });

  it('官方快照缺失的身份不产出行，也不执行 INSERT', async () => {
    const { runner, insertCount } = makeQueuedRunner([
      [detailRow('agy-pool-001', 'gemini-a', 3, 300)],
      [], // 官方快照查询空
    ]);

    const rows = await runQuotaDiff(runner, dailyParams());

    expect(rows).toEqual([]);
    expect(insertCount).toBe(0);
  });

  it('官方口径缺数（daily 的 used_queries 为 NULL）不产出行', async () => {
    const { runner, insertCount } = makeQueuedRunner([
      [detailRow('agy-pool-001', 'gemini-a', 3, 300)],
      [{ identity_id: 'agy-pool-001', used_queries: null, used_tokens: '5000' }],
    ]);

    const rows = await runQuotaDiff(runner, dailyParams());

    expect(rows).toEqual([]);
    expect(insertCount).toBe(0);
  });

  it('平台查询按 identity_id, model 排序输出（行序确定性）', async () => {
    const { runner, executed } = makeQueuedRunner([
      [],
      [],
    ]);

    await runQuotaDiff(runner, dailyParams());

    expect(executed[0]!.sql).toContain('ORDER BY identity_id, model');
    // 防回归（评审 1）：SELECT 的非聚合列必须有 GROUP BY，缺了 PG 报 42803
    // （quota_diff 在真库恒 500）；fake runner 不解析 SQL，这里钉住文本。
    expect(executed[0]!.sql).toContain('GROUP BY identity_id, model');
  });

  it('平台查询 GROUP BY 在通道过滤之后（daily 的 channel 条件仍在 WHERE 段）', async () => {
    const { runner, executed } = makeQueuedRunner([
      [],
      [],
    ]);

    await runQuotaDiff(runner, dailyParams());

    const sql = executed[0]!.sql;
    // channel = $3 是 WHERE 的延续，必须出现在 GROUP BY 之前
    const channelIndex = sql.indexOf('AND channel = $3');
    const groupByIndex = sql.indexOf('GROUP BY identity_id, model');
    expect(channelIndex).toBeGreaterThan(-1);
    expect(groupByIndex).toBeGreaterThan(channelIndex);
  });
});

describe('exceedsThreshold', () => {
  it('|diff| / max(official, 1) * 100 > threshold 判定', () => {
    expect(exceedsThreshold(1, 10, 5)).toBe(true); // 10%
    expect(exceedsThreshold(0.4, 10, 5)).toBe(false); // 4%
    expect(exceedsThreshold(1, 0, 5)).toBe(true); // official 0 时按 1 兜底
    expect(exceedsThreshold(0, 10, 0)).toBe(false);
  });
});
