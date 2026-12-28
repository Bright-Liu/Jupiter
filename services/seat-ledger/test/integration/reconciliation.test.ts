import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { LedgerClient } from '@jupiter/ledger-client';
import { buildApp } from '../../src/app.js';
import { type LedgerConfig } from '../../src/config.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createLedgerMetrics } from '../../src/metrics.js';
import {
  createAdminClient,
  dropLedgerSchema,
  integrationDatabaseUrl,
  truncateLedgerTables,
  type Client,
} from './support.js';

/**
 * 额度差异报告与 New API 聚合核对集成测试（task 12）。
 *
 * 经 buildApp({ config, pool }) 注入依赖、fastify.inject 发请求，不监听端口。
 * 平台侧聚合数据全部经 LedgerClient 写真实台账事件产生（与 shared/ledger-client
 * aggregate 集成测试同一写法），官方侧快照走 POST /ledger/v1/snapshots，
 * New API 聚合导入走显式 POST body 夹具：本文件不存在任何到 New API 的
 * 数据库或 HTTP 连接，也不触碰任何身份状态数据。
 */

const ADMIN_TOKEN = 'admin-recon-test-token-0123456789';
const OPS_TOKEN = 'ops-recon-test-token-0123456789abc';
const CALLER_KEY = 'sk-seat-caller-key-must-not-pass-admin-guard';

const DATABASE_URL = integrationDatabaseUrlSafe();

function integrationDatabaseUrlSafe(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. reconciliation integration tests need the local PostgreSQL: ' +
        'run with DATABASE_URL=postgres://postgres:postgres@localhost:5433/seat_ledger.'
    );
  }
  return url;
}

let admin: Client;
let pool: Pool;
let app: ReturnType<typeof buildApp>;
let client: LedgerClient;

beforeAll(async () => {
  admin = await createAdminClient(DATABASE_URL);
  admin.on('error', () => {});
  await dropLedgerSchema(admin);
  await runMigrations(DATABASE_URL);
  pool = await createDb({ databaseUrl: DATABASE_URL });
  const config: LedgerConfig = {
    databaseUrl: DATABASE_URL,
    adminTokens: [ADMIN_TOKEN],
    opsTokens: [OPS_TOKEN],
    port: 0,
    hungTimeoutMs: 300_000,
    hungScanIntervalMs: 30_000,
    reconciliationDiffThresholdPct: 5,
    writerTokens: [ADMIN_TOKEN],
    ingestMaxBatch: 200,
    bodyLimitBytes: 1_048_576,
    queryMaxRangeDays: 31,
    retentionDays: 180,
    aggregateRetentionDays: 400,
  };
  app = buildApp({ config, pool });
  client = new LedgerClient(pool, { flushIntervalMs: 0 });
});

beforeEach(async () => {
  await truncateLedgerTables(admin);
});

afterAll(async () => {
  await client.close();
  await app.close();
  await closeDb(pool);
  await admin.end();
});

function post(path: string, body: unknown, token: string = ADMIN_TOKEN) {
  return app.inject({
    method: 'POST',
    url: path,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    payload: body,
  });
}

function get(path: string, token: string = ADMIN_TOKEN) {
  return app.inject({
    method: 'GET',
    url: path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

/** 窗口常量：2026-12-22 是周二，日窗起点 12-22 零点、周窗起点 12-21（周一）零点（UTC）。 */
const WS_DAILY = '2026-12-22T00:00:00Z';
const WE_DAILY = '2026-12-23T00:00:00Z';
const WS_WEEKLY = '2026-12-21T00:00:00Z';
const WE_WEEKLY = '2026-12-28T00:00:00Z';

/** channel1 结束事件：一次查询一条，status/error_class/finished_at 可覆写。 */
function channel1EndEvent(
  correlationId: string,
  overrides?: {
    status?: 'success' | 'failed';
    errorClass?: string | null;
    finishedAt?: string;
    identityId?: string;
    model?: string;
  }
) {
  return {
    channel: 'channel1',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: correlationId,
      new_api_request_id: correlationId,
      model: overrides?.model ?? 'gemini-3-pro',
    },
    seat: {
      identity_id: overrides?.identityId ?? 'ast-pool-001',
      scope: 'sample-ge-project',
      pod: null,
      slot: null,
      internal_session_id: 'acp-sess-recon01',
    },
    result: {
      status: overrides?.status ?? 'success',
      error_class: overrides?.errorClass ?? null,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: 120,
      total_ms: 900,
    },
    time: {
      received_at: '2026-12-22T09:00:00Z',
      started_at: '2026-12-22T09:00:00Z',
      finished_at: overrides?.finishedAt ?? '2026-12-22T09:00:02Z',
      window_reset_at: null,
    },
    usage: { query_count: 1 },
  };
}

/** channel2 结束事件：token 用量可覆写，固定落在 2026-12-22 的周窗内。 */
function channel2EndEvent(
  correlationId: string,
  usage: {
    prompt_tokens: number;
    candidates_tokens: number;
    thoughts_tokens: number;
    cached_tokens: number;
    total_tokens: number;
  },
  identityId = 'agy-pool-001'
) {
  return {
    channel: 'channel2',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: correlationId,
      new_api_request_id: correlationId,
      model: 'agy-gemini-4-carbon',
    },
    seat: {
      identity_id: identityId,
      scope: 'sample-ge-project',
      pod: 'pod-1',
      slot: 0,
      internal_session_id: 'acp-sess-recon01',
    },
    result: {
      status: 'success',
      error_class: null,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: 380,
      total_ms: 4321,
    },
    time: {
      received_at: '2026-12-22T09:00:00Z',
      started_at: '2026-12-22T09:00:00Z',
      finished_at: '2026-12-22T09:00:04Z',
      window_reset_at: null,
    },
    usage: { ...usage, quotatype: 'gemini' },
  };
}

/** 经 LedgerClient 写入事件并 flush（产生真实 attempts 行与聚合重算）。 */
async function writeEvents(events: unknown[]): Promise<void> {
  for (const event of events) {
    client.completeAttempt(event);
  }
  await client.flush();
}

/** 经官方快照 API 写一条 usage_snapshots（Task 11 同一路径）。 */
async function writeSnapshot(overrides: Record<string, unknown> = {}): Promise<void> {
  const response = await post('/ledger/v1/snapshots', {
    identity_id: 'ast-pool-001',
    scope: 'sample-ge-project',
    ledger_kind: 'daily',
    bucket_type: 'coding',
    collected_at: '2026-12-22T10:00:00Z',
    window_start: WS_DAILY,
    used_queries: 10,
    used_tokens: 45_000,
    payload: { plan: 'pro', usage: { queries: 10 } },
    ...overrides,
  });
  expect(response.statusCode).toBe(201);
}

/** New API 聚合导入夹具（显式 body，无任何外部连接）。 */
function importBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    window_start: WS_DAILY,
    window_end: WE_DAILY,
    channel: 'channel1',
    model: 'gemini-3-pro',
    requests: 100,
    successes: 90,
    source: 'log_export_csv',
    ...overrides,
  };
}

interface ReportRow {
  report_id: string;
  report_type: string;
  identity_id: string | null;
  ledger_kind: string | null;
  channel: string | null;
  model: string | null;
  window_start: string;
  window_end: string;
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
}

async function countAttempts(): Promise<{ rows: number; tokenSum: number }> {
  const result = await admin.query<{ rows: string; token_sum: string | null }>(
    'SELECT count(*)::bigint AS rows, sum(total_tokens)::text AS token_sum FROM seat_ledger.attempts'
  );
  return {
    rows: Number(result.rows[0]?.rows ?? 0),
    tokenSum: Number(result.rows[0]?.token_sum ?? 0),
  };
}

describe('POST /ledger/v1/reconciliation/run quota_diff', () => {
  it('用例 1：周窗 token 差 20% → flagged，diff_value 正确，attempts 表行不变', async () => {
    await writeEvents([
      channel2EndEvent('rec-wk-01', {
        prompt_tokens: 1000,
        candidates_tokens: 2000,
        thoughts_tokens: 1000,
        cached_tokens: 1000,
        total_tokens: 5000,
      }),
      channel2EndEvent('rec-wk-02', {
        prompt_tokens: 1000,
        candidates_tokens: 2000,
        thoughts_tokens: 1000,
        cached_tokens: 1000,
        total_tokens: 5000,
      }),
    ]);
    await writeSnapshot({
      identity_id: 'agy-pool-001',
      ledger_kind: 'weekly',
      window_start: WS_WEEKLY,
      used_queries: undefined,
      used_tokens: 12_500,
      payload: { plan: 'pro', usage: { tokens: 12500 } },
    });
    const before = await countAttempts();

    const response = await post('/ledger/v1/reconciliation/run', {
      kind: 'quota_diff',
      window_start: WS_WEEKLY,
      window_end: WE_WEEKLY,
      ledger_kind: 'weekly',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.flagged).toBe(1);
    expect(body.report_rows).toHaveLength(1);
    const row = body.report_rows[0] as ReportRow;
    expect(row.report_type).toBe('quota_diff');
    expect(row.identity_id).toBe('agy-pool-001');
    expect(row.ledger_kind).toBe('weekly');
    // 身份级收敛（tasks 3.2）：model 列为 NULL，模型明细进 note
    expect(row.model).toBeNull();
    expect(row.note).toContain('models=agy-gemini-4-carbon:10000');
    // bigint 列以字符串往返，无精度损失
    expect(row.platform_value).toBe('10000');
    expect(row.official_value).toBe('12500');
    expect(row.diff_value).toBe('-2500');
    expect(row.status).toBe('flagged');

    // 红线断言：对账只读 attempts，不增不改不删
    const after = await countAttempts();
    expect(after.rows).toBe(before.rows);
    expect(after.tokenSum).toBe(before.tokenSum);
  });

  it('用例 2：日窗 query_count 差异在阈值内 → ok', async () => {
    const events = Array.from({ length: 10 }, (_, index) => channel1EndEvent(`rec-ok-${String(index).padStart(2, '0')}`));
    await writeEvents(events);
    await writeSnapshot({ used_queries: 10 });

    const response = await post('/ledger/v1/reconciliation/run', {
      kind: 'quota_diff',
      window_start: WS_DAILY,
      window_end: WE_DAILY,
      ledger_kind: 'daily',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.flagged).toBe(0);
    expect(body.report_rows).toHaveLength(1);
    const row = body.report_rows[0] as ReportRow;
    expect(row.status).toBe('ok');
    expect(row.platform_value).toBe('10');
    expect(row.official_value).toBe('10');
    expect(row.diff_value).toBe('0');
  });

  it('用例 3：无官方快照 → 不产出 quota_diff 行', async () => {
    await writeEvents([
      channel1EndEvent('rec-nosnap-1'),
      channel1EndEvent('rec-nosnap-2'),
      channel1EndEvent('rec-nosnap-3'),
    ]);

    const response = await post('/ledger/v1/reconciliation/run', {
      kind: 'quota_diff',
      window_start: WS_DAILY,
      window_end: WE_DAILY,
      ledger_kind: 'daily',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.report_rows).toEqual([]);
    expect(body.flagged).toBe(0);

    const stored = await admin.query<{ total: string }>(
      "SELECT count(*)::bigint AS total FROM seat_ledger.reconciliation_reports WHERE report_type = 'quota_diff'"
    );
    expect(Number(stored.rows[0]?.total ?? 0)).toBe(0);
  });
});

describe('POST /ledger/v1/reconciliation/run aggregate_check', () => {
  it('用例 4：导入 100/90 平台 95/88 → aggregate_only 四计数正确，note 含聚合核对', async () => {
    // 平台侧：95 条 attempts（88 成功 + 7 失败），与导入值刻意错开
    const events = [
      ...Array.from({ length: 88 }, (_, index) => channel1EndEvent(`rec-agg-ok-${String(index).padStart(2, '0')}`)),
      ...Array.from({ length: 7 }, (_, index) =>
        channel1EndEvent(`rec-agg-fail-${index}`, { status: 'failed', errorClass: '500' })
      ),
    ];
    await writeEvents(events);

    const imported = await post('/ledger/v1/reconciliation/newapi-import', importBody());
    expect(imported.statusCode).toBe(201);
    const importedRow = imported.json() as ReportRow;
    expect(importedRow.report_type).toBe('aggregate_check');
    expect(importedRow.official_requests).toBe('100');
    expect(importedRow.official_successes).toBe('90');
    expect(importedRow.note).toContain('log_export_csv');

    const response = await post('/ledger/v1/reconciliation/run', {
      kind: 'aggregate_check',
      window_start: WS_DAILY,
      window_end: WE_DAILY,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.flagged).toBe(0);
    expect(body.report_rows).toHaveLength(1);
    const row = body.report_rows[0] as ReportRow;
    expect(row.report_type).toBe('aggregate_check');
    expect(row.status).toBe('aggregate_only');
    expect(row.channel).toBe('channel1');
    expect(row.model).toBe('gemini-3-pro');
    // 四计数：platform=attempts 总数（含失败），official=导入值
    expect(row.platform_requests).toBe('95');
    expect(row.official_requests).toBe('100');
    expect(row.platform_successes).toBe('88');
    expect(row.official_successes).toBe('90');
    // MUST NOT 宣称逐请求还原；导入时的 source 线索在 run 后仍保留在 note 里
    expect(row.note).toContain('聚合核对');
    expect(row.note).toContain('log_export_csv');
  });

  it('用例 5：无导入数据跑 aggregate_check → 0 行', async () => {
    await writeEvents([
      channel1EndEvent('rec-noimp-1'),
      channel1EndEvent('rec-noimp-2'),
      channel1EndEvent('rec-noimp-3'),
      channel1EndEvent('rec-noimp-4'),
      channel1EndEvent('rec-noimp-5'),
    ]);

    const response = await post('/ledger/v1/reconciliation/run', {
      kind: 'aggregate_check',
      window_start: WS_DAILY,
      window_end: WE_DAILY,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().report_rows).toEqual([]);

    const listed = await get('/ledger/v1/reconciliation?report_type=aggregate_check');
    expect(listed.statusCode).toBe(200);
    expect(listed.json().total).toBe(0);
  });
});

describe('GET /ledger/v1/reconciliation pagination and filters', () => {
  it('用例 6：report_type/status/窗口/channel 过滤与分页生效', async () => {
    // 三行报告：daily ok 一行、weekly flagged 一行、aggregate_only 一行
    await writeEvents(
      Array.from({ length: 10 }, (_, index) => channel1EndEvent(`rec-list-ok-${String(index).padStart(2, '0')}`))
    );
    await writeSnapshot({ used_queries: 10 });
    const dailyRun = await post('/ledger/v1/reconciliation/run', {
      kind: 'quota_diff',
      window_start: WS_DAILY,
      window_end: WE_DAILY,
      ledger_kind: 'daily',
    });
    expect(dailyRun.json().report_rows).toHaveLength(1);

    await writeEvents([
      channel2EndEvent('rec-list-w01', {
        prompt_tokens: 1000,
        candidates_tokens: 2000,
        thoughts_tokens: 1000,
        cached_tokens: 1000,
        total_tokens: 5000,
      }),
    ]);
    await writeSnapshot({
      identity_id: 'agy-pool-001',
      ledger_kind: 'weekly',
      window_start: WS_WEEKLY,
      used_tokens: 12_500,
      payload: { plan: 'pro', usage: { tokens: 12500 } },
    });
    const weeklyRun = await post('/ledger/v1/reconciliation/run', {
      kind: 'quota_diff',
      window_start: WS_WEEKLY,
      window_end: WE_WEEKLY,
      ledger_kind: 'weekly',
    });
    expect(weeklyRun.json().flagged).toBe(1);

    const imported = await post('/ledger/v1/reconciliation/newapi-import', importBody());
    expect(imported.statusCode).toBe(201);
    const aggregateRun = await post('/ledger/v1/reconciliation/run', {
      kind: 'aggregate_check',
      window_start: WS_DAILY,
      window_end: WE_DAILY,
    });
    expect(aggregateRun.statusCode).toBe(200);

    // 缺省窗口收敛（tasks 3.4）后 GET 只有近 7 天；夹具窗口固定在 12-21/12-22，
    // 过滤类断言显式给窗口保持确定性（不随执行时钟漂移）。
    const FIXTURE_WINDOW = 'from=2026-12-20T00:00:00Z&to=2026-12-23T00:00:00Z';
    const all = await get(`/ledger/v1/reconciliation?${FIXTURE_WINDOW}`);
    expect(all.statusCode).toBe(200);
    expect(all.json().total).toBe(3);

    const byType = await get(`/ledger/v1/reconciliation?report_type=quota_diff&${FIXTURE_WINDOW}`);
    expect(byType.json().total).toBe(2);
    for (const item of byType.json().items as ReportRow[]) {
      expect(item.report_type).toBe('quota_diff');
    }

    const byStatus = await get(`/ledger/v1/reconciliation?status=flagged&${FIXTURE_WINDOW}`);
    expect(byStatus.json().total).toBe(1);
    expect((byStatus.json().items[0] as ReportRow).status).toBe('flagged');
    expect((byStatus.json().items[0] as ReportRow).report_type).toBe('quota_diff');

    const byChannel = await get(`/ledger/v1/reconciliation?channel=channel1&${FIXTURE_WINDOW}`);
    expect(byChannel.json().total).toBe(1);
    expect((byChannel.json().items[0] as ReportRow).report_type).toBe('aggregate_check');

    // 窗口过滤按 window_start：只覆盖日窗（12-22），周窗行（12-21）被排除
    const byWindow = await get(`/ledger/v1/reconciliation?from=${WS_DAILY}&to=2026-12-22T12:00:00Z`);
    expect(byWindow.json().total).toBe(2);

    const page1 = await get(`/ledger/v1/reconciliation?page_size=1&page=1&${FIXTURE_WINDOW}`);
    expect(page1.json().total).toBe(3);
    expect(page1.json().page).toBe(1);
    expect(page1.json().page_size).toBe(1);
    expect(page1.json().items).toHaveLength(1);
    const page2 = await get(`/ledger/v1/reconciliation?page_size=1&page=2&${FIXTURE_WINDOW}`);
    expect(page2.json().items).toHaveLength(1);
    expect((page2.json().items[0] as ReportRow).report_id).not.toBe(
      (page1.json().items[0] as ReportRow).report_id
    );
  });
});

describe('reconciliation diffs metric', () => {
  it('用例 7：flagged 行数反映在 /metrics 的 reconciliation_diffs_total（label report_type）', async () => {
    // 独立 app 实例（独立指标集），避免本文件其他用例的计数干扰精确断言
    const freshApp = buildApp({
      config: {
        databaseUrl: DATABASE_URL,
        adminTokens: [ADMIN_TOKEN],
        opsTokens: [OPS_TOKEN],
        port: 0,
        hungTimeoutMs: 300_000,
        hungScanIntervalMs: 30_000,
        reconciliationDiffThresholdPct: 5,
    writerTokens: [ADMIN_TOKEN],
    ingestMaxBatch: 200,
    bodyLimitBytes: 1_048_576,
    queryMaxRangeDays: 31,
    retentionDays: 180,
    aggregateRetentionDays: 400,
      },
      pool,
      metrics: createLedgerMetrics(),
    });
    try {
      await writeEvents([
        channel2EndEvent('rec-metric-w01', {
          prompt_tokens: 1000,
          candidates_tokens: 2000,
          thoughts_tokens: 1000,
          cached_tokens: 1000,
          total_tokens: 5000,
        }),
      ]);
      await writeSnapshot({
        identity_id: 'agy-pool-001',
        ledger_kind: 'weekly',
        window_start: WS_WEEKLY,
        used_tokens: 12_500,
        payload: { plan: 'pro', usage: { tokens: 12500 } },
      });
      const run = await freshApp.inject({
        method: 'POST',
        url: '/ledger/v1/reconciliation/run',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` },
        payload: { kind: 'quota_diff', window_start: WS_WEEKLY, window_end: WE_WEEKLY, ledger_kind: 'weekly' },
      });
      expect(run.json().flagged).toBe(1);

      const metrics = await freshApp.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.body).toContain('jupiter_ledger_reconciliation_diffs_total{report_type="quota_diff"} 1');

      // aggregate_check 恒不产 flagged：不应给该 report_type 累加计数
      await post('/ledger/v1/reconciliation/newapi-import', importBody());
      const aggregateRun = await freshApp.inject({
        method: 'POST',
        url: '/ledger/v1/reconciliation/run',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` },
        payload: { kind: 'aggregate_check', window_start: WS_DAILY, window_end: WE_DAILY },
      });
      expect(aggregateRun.statusCode).toBe(200);

      const metricsAfter = await freshApp.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(
        metricsAfter.body
      ).toContain('jupiter_ledger_reconciliation_diffs_total{report_type="quota_diff"} 1');
      expect(metricsAfter.body).not.toContain('report_type="aggregate_check"');
    } finally {
      await freshApp.close();
    }
  });
});

describe('reconciliation role boundary', () => {
  it('用例 8：ops 调两个 POST → 403 admin_role_denied；sk-seat- caller key → 403；ops GET 放行', async () => {
    const opsRun = await post(
      '/ledger/v1/reconciliation/run',
      { kind: 'quota_diff', window_start: WS_DAILY, window_end: WE_DAILY, ledger_kind: 'daily' },
      OPS_TOKEN
    );
    expect(opsRun.statusCode).toBe(403);
    expect(opsRun.json().error.code).toBe('admin_role_denied');

    const opsImport = await post('/ledger/v1/reconciliation/newapi-import', importBody(), OPS_TOKEN);
    expect(opsImport.statusCode).toBe(403);
    expect(opsImport.json().error.code).toBe('admin_role_denied');

    const callerRun = await post(
      '/ledger/v1/reconciliation/run',
      { kind: 'quota_diff', window_start: WS_DAILY, window_end: WE_DAILY, ledger_kind: 'daily' },
      CALLER_KEY
    );
    expect(callerRun.statusCode).toBe(403);
    expect(callerRun.json().error.code).toBe('admin_role_denied');

    const callerImport = await post(
      '/ledger/v1/reconciliation/newapi-import',
      importBody(),
      CALLER_KEY
    );
    expect(callerImport.statusCode).toBe(403);
    expect(callerImport.json().error.code).toBe('admin_role_denied');

    // 两个 POST 都被拒：报告表无行，ops 读列表为空且放行
    const opsList = await get('/ledger/v1/reconciliation', OPS_TOKEN);
    expect(opsList.statusCode).toBe(200);
    expect(opsList.json().total).toBe(0);
  });
});
