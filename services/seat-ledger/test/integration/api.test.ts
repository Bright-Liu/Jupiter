import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { buildApp } from '../../src/app.js';
import { type LedgerConfig } from '../../src/config.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { queryIdentityUsage } from '@jupiter/ledger-client';
import {
  createAdminClient,
  dropLedgerSchema,
  integrationDatabaseUrl,
  seedAttempts,
  truncateLedgerTables,
  type AttemptSeedRow,
  type Client,
} from './support.js';

/**
 * 台账查询 API 集成测试（task 9）：经 buildApp({ config, pool }) 注入依赖，
 * 用 fastify.inject 发请求，不监听端口。种子数据直插 attempts / 聚合表，
 * 只验证查询语义，不重复覆盖 Task 7 的写入路径。
 */

const ADMIN_TOKEN = 'admin-int-test-token';
const OPS_TOKEN = 'ops-int-test-token';

let admin: Client;
let pool: Pool;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  const databaseUrl = integrationDatabaseUrl();
  admin = await createAdminClient(databaseUrl);
  admin.on('error', () => {});
  await dropLedgerSchema(admin);
  await runMigrations(databaseUrl);
  pool = await createDb({ databaseUrl });
  const config: LedgerConfig = {
    databaseUrl,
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
});

beforeEach(async () => {
  await truncateLedgerTables(admin);
});

afterAll(async () => {
  await app.close();
  await closeDb(pool);
  await admin.end();
});

function get(path: string, token: string = ADMIN_TOKEN) {
  return app.inject({
    method: 'GET',
    url: path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

/** 生成一条 attempts 种子行：未指定的列取测试默认值。 */
function attemptRow(overrides: Partial<AttemptSeedRow> & { attempt_id: string }): AttemptSeedRow {
  return {
    correlation_id: `corr-${overrides.attempt_id}`,
    caller_id: 'caller-a',
    model: 'gemini-test',
    channel: 'channel1',
    identity_id: 'identity-a',
    scope: 'balanced',
    internal_session_id: `session-${overrides.attempt_id}`,
    status: 'success',
    switched_identity: false,
    attempt_no: 1,
    received_at: new Date('2026-12-20T10:00:00Z'),
    started_at: new Date('2026-12-20T10:00:00Z'),
    finished_at: new Date('2026-12-20T10:00:01Z'),
    ...overrides,
  };
}

describe('GET /ledger/v1/attempts pagination', () => {
  it('page_size=20 over 25 seeded rows returns 20 items with total=25, page=2 returns the rest', async () => {
    const rows = Array.from({ length: 25 }, (_, index) =>
      attemptRow({
        attempt_id: `pag-${String(index).padStart(3, '0')}`,
        received_at: new Date(Date.UTC(2026, 11, 20, 10, index)),
        finished_at: new Date(Date.UTC(2026, 11, 20, 10, index)),
      })
    );
    await seedAttempts(admin, rows);

    const page1 = await get('/ledger/v1/attempts?page_size=20');
    expect(page1.statusCode).toBe(200);
    const body1 = page1.json();
    expect(body1.total).toBe(25);
    expect(body1.page).toBe(1);
    expect(body1.page_size).toBe(20);
    expect(body1.items).toHaveLength(20);

    const page2 = await get('/ledger/v1/attempts?page_size=20&page=2');
    expect(page2.statusCode).toBe(200);
    const body2 = page2.json();
    expect(body2.total).toBe(25);
    expect(body2.page).toBe(2);
    expect(body2.items).toHaveLength(5);

    // 两页并起来恰好覆盖全部 25 行且不重叠
    const ids = [...body1.items, ...body2.items].map((item: { attempt_id: string }) => item.attempt_id);
    expect(new Set(ids).size).toBe(25);
    expect(new Set(ids)).toEqual(new Set(rows.map((row) => row.attempt_id)));
  });

  it('omitting paging params applies defaults page=1 page_size=20', async () => {
    const rows = Array.from({ length: 3 }, (_, index) =>
      attemptRow({ attempt_id: `def-${index}` })
    );
    await seedAttempts(admin, rows);
    const response = await get('/ledger/v1/attempts');
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.page).toBe(1);
    expect(body.page_size).toBe(20);
    expect(body.total).toBe(3);
    expect(body.items).toHaveLength(3);
  });
});

describe('GET /ledger/v1/attempts parameter validation', () => {
  it('page_size=101 is rejected with 400 invalid_page_size', async () => {
    const response = await get('/ledger/v1/attempts?page_size=101');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_page_size');
  });

  it('page_size=0 is rejected with 400 invalid_page_size', async () => {
    const response = await get('/ledger/v1/attempts?page_size=0');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_page_size');
  });

  it('unknown channel value is rejected with 400 invalid_parameter', async () => {
    const response = await get('/ledger/v1/attempts?channel=bad');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
  });

  it('unknown status value is rejected with 400 invalid_parameter', async () => {
    const response = await get('/ledger/v1/attempts?status=pending');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
  });

  it('unparsable from/to bounds are rejected with 400 invalid_parameter', async () => {
    const response = await get('/ledger/v1/attempts?from=not-a-date');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');

    const toResponse = await get('/ledger/v1/attempts?to=20261301');
    expect(toResponse.statusCode).toBe(400);
    expect(toResponse.json().error.code).toBe('invalid_parameter');
  });
});

describe('GET /ledger/v1/attempts filters', () => {
  beforeEach(async () => {
    await seedAttempts(admin, [
      attemptRow({
        attempt_id: 'flt-1',
        correlation_id: 'corr-shared',
        caller_id: 'caller-a',
        identity_id: 'identity-a',
        channel: 'channel1',
        status: 'success',
        received_at: new Date('2026-12-20T10:00:00Z'),
        finished_at: new Date('2026-12-20T10:00:00Z'),
      }),
      attemptRow({
        attempt_id: 'flt-2',
        correlation_id: 'corr-shared',
        attempt_no: 2,
        switched_identity: true,
        caller_id: 'caller-b',
        identity_id: 'identity-b',
        channel: 'channel2',
        status: 'failed',
        error_class: '429',
        received_at: new Date('2026-12-20T10:10:00Z'),
        finished_at: new Date('2026-12-20T10:10:00Z'),
      }),
      attemptRow({
        attempt_id: 'flt-3',
        correlation_id: 'corr-other',
        caller_id: 'caller-a',
        identity_id: 'identity-a',
        channel: 'channel1',
        status: 'started',
        received_at: new Date('2026-12-20T10:20:00Z'),
      }),
    ]);
  });

  it('correlation_id filter hits both attempts of one request', async () => {
    const response = await get('/ledger/v1/attempts?correlation_id=corr-shared');
    expect(response.statusCode).toBe(200);
    expect(response.json().total).toBe(2);
  });

  it('unknown correlation_id drains the result set', async () => {
    const response = await get('/ledger/v1/attempts?correlation_id=nope');
    expect(response.statusCode).toBe(200);
    expect(response.json().total).toBe(0);
    expect(response.json().items).toEqual([]);
  });

  it('identity_id filter hits only that identity', async () => {
    const response = await get('/ledger/v1/attempts?identity_id=identity-b');
    expect(response.json().total).toBe(1);
    expect(response.json().items[0].attempt_id).toBe('flt-2');
  });

  it('caller_id filter hits only that caller', async () => {
    const response = await get('/ledger/v1/attempts?caller_id=caller-b');
    expect(response.json().total).toBe(1);
    expect(response.json().items[0].attempt_id).toBe('flt-2');
  });

  it('channel and status filters hit their subsets', async () => {
    const channel2 = await get('/ledger/v1/attempts?channel=channel2');
    expect(channel2.json().items.map((item: { attempt_id: string }) => item.attempt_id)).toEqual(['flt-2']);

    const started = await get('/ledger/v1/attempts?status=started');
    expect(started.json().items.map((item: { attempt_id: string }) => item.attempt_id)).toEqual(['flt-3']);
  });

  it('from/to window hits the attempt inside and drains outside', async () => {
    const inside = await get(
      '/ledger/v1/attempts?from=2026-12-20T10:05:00Z&to=2026-12-20T10:15:00Z'
    );
    expect(inside.json().items.map((item: { attempt_id: string }) => item.attempt_id)).toEqual(['flt-2']);

    const outside = await get('/ledger/v1/attempts?from=2027-01-01T00:00:00Z&to=2027-01-02T00:00:00Z');
    expect(outside.json().total).toBe(0);
  });
});

describe('GET /ledger/v1/attempts/:attemptId', () => {
  it('returns the whitelisted projection with all five field groups', async () => {
    await seedAttempts(admin, [
      attemptRow({
        attempt_id: 'det-1',
        correlation_id: 'corr-det',
        new_api_request_id: 'req-42',
        pod: 'pod-7',
        slot: 3,
        error_class: null,
        query_count: 1,
        prompt_tokens: 100,
        candidates_tokens: 20,
        thoughts_tokens: 5,
        cached_tokens: 2,
        total_tokens: 127,
        quotatype: 'default_free',
        first_chunk_ms: 120,
        total_ms: 800,
        window_reset_at: new Date('2026-12-21T00:00:00Z'),
      }),
    ]);

    const response = await get('/ledger/v1/attempts/det-1');
    expect(response.statusCode).toBe(200);
    const body = response.json();

    // correlation 组
    expect(body.attempt_id).toBe('det-1');
    expect(body.correlation_id).toBe('corr-det');
    expect(body.new_api_request_id).toBe('req-42');
    expect(body.attempt_no).toBe(1);
    // seat 组
    expect(body.caller_id).toBe('caller-a');
    expect(body.model).toBe('gemini-test');
    expect(body.channel).toBe('channel1');
    expect(body.identity_id).toBe('identity-a');
    expect(body.scope).toBe('balanced');
    expect(body.pod).toBe('pod-7');
    expect(body.slot).toBe(3);
    expect(body.internal_session_id).toBe('session-det-1');
    expect(body.switched_identity).toBe(false);
    // result 组
    expect(body.status).toBe('success');
    expect(body.error_class).toBeNull();
    // usage 组（bigint 列 pg 以字符串返回）
    expect(body.query_count).toBe(1);
    expect(body.prompt_tokens).toBe('100');
    expect(body.candidates_tokens).toBe('20');
    expect(body.thoughts_tokens).toBe('5');
    expect(body.cached_tokens).toBe('2');
    expect(body.total_tokens).toBe('127');
    expect(body.quotatype).toBe('default_free');
    // time 组
    expect(body.first_chunk_ms).toBe(120);
    expect(body.total_ms).toBe(800);
    expect(typeof body.received_at).toBe('string');
    expect(typeof body.started_at).toBe('string');
    expect(typeof body.finished_at).toBe('string');
    expect(typeof body.window_reset_at).toBe('string');

    // 禁存字段绝不出现（表结构本就不含，这里守住投影不引入额外来源）
    const serialized = response.body;
    for (const banned of ['employee_email', 'new_api_token', 'prompt_text', 'employee_amount']) {
      expect(serialized).not.toContain(banned);
    }
  });

  it('returns 404 not_found for an unknown attempt id', async () => {
    const response = await get('/ledger/v1/attempts/does-not-exist');
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('not_found');
  });
});

/** 直插 identity_usage_* 聚合表种子行（/aggregate/identities 透传查询不经过 attempts）。 */
async function seedUsageRow(
  table: 'identity_usage_daily' | 'identity_usage_weekly',
  row: {
    identity_id: string;
    ledger_kind: string;
    window_start: Date;
    model: string;
    attempts_count?: number;
    success_count?: number;
    failed_count?: number;
    query_count?: number;
    status_429_count?: number;
    status_403_count?: number;
    prompt_tokens?: number;
    total_tokens?: number;
  }
): Promise<void> {
  await admin.query(
    `INSERT INTO seat_ledger.${table}
       (identity_id, ledger_kind, window_start, model, attempts_count, success_count, failed_count,
        query_count, status_429_count, status_403_count, prompt_tokens, total_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      row.identity_id,
      row.ledger_kind,
      row.window_start,
      row.model,
      row.attempts_count ?? 0,
      row.success_count ?? 0,
      row.failed_count ?? 0,
      row.query_count ?? 0,
      row.status_429_count ?? 0,
      row.status_403_count ?? 0,
      row.prompt_tokens ?? 0,
      row.total_tokens ?? 0,
    ]
  );
}

describe('GET /ledger/v1/aggregate/models', () => {
  beforeEach(async () => {
    await seedAttempts(admin, [
      attemptRow({
        attempt_id: 'agg-m1',
        model: 'gemini-x',
        channel: 'channel1',
        status: 'success',
        query_count: 1,
        prompt_tokens: 100,
        candidates_tokens: 10,
        thoughts_tokens: 5,
        cached_tokens: 3,
        total_tokens: 118,
        received_at: new Date('2026-12-20T10:10:00Z'),
        finished_at: new Date('2026-12-20T10:10:00Z'),
      }),
      attemptRow({
        attempt_id: 'agg-m2',
        model: 'gemini-x',
        channel: 'channel2',
        status: 'success',
        prompt_tokens: 200,
        candidates_tokens: 20,
        thoughts_tokens: 8,
        cached_tokens: 2,
        total_tokens: 230,
        received_at: new Date('2026-12-20T10:10:00Z'),
        finished_at: new Date('2026-12-20T10:10:00Z'),
      }),
      attemptRow({
        attempt_id: 'agg-m3',
        model: 'gemini-y',
        channel: 'channel1',
        status: 'failed',
        error_class: '429',
        query_count: 1,
        caller_id: 'caller-b',
        received_at: new Date('2026-12-20T10:20:00Z'),
        finished_at: new Date('2026-12-20T10:20:00Z'),
      }),
    ]);
  });

  it('aggregates per model with Task 7 count semantics (sum of tokens, channel1 query count)', async () => {
    const response = await get('/ledger/v1/aggregate/models');
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.total).toBe(2);

    const byModel = new Map<string, Record<string, unknown>>(
      body.items.map((item: { model: string }) => [item.model, item])
    );

    const x = byModel.get('gemini-x');
    expect(x?.attempts_count).toBe(2);
    expect(x?.success_count).toBe(2);
    // Task 7 语义：query_count 只数 channel1 且非 started 的尝试（m2 是 channel2，不计）
    expect(x?.query_count).toBe(1);
    expect(x?.status_429_count).toBe(0);
    expect(x?.status_403_count).toBe(0);
    expect(x?.prompt_tokens).toBe('300');
    expect(x?.candidates_tokens).toBe('30');
    expect(x?.thoughts_tokens).toBe('13');
    expect(x?.cached_tokens).toBe('5');
    expect(x?.total_tokens).toBe('348');

    const y = byModel.get('gemini-y');
    expect(y?.attempts_count).toBe(1);
    expect(y?.success_count).toBe(0);
    expect(y?.query_count).toBe(1);
    expect(y?.status_429_count).toBe(1);
    // 全 NULL 的 token 列聚合为 0，而不是 null
    expect(y?.prompt_tokens).toBe('0');
    expect(y?.total_tokens).toBe('0');
  });

  it('from/to window filters groups by attempt effective time', async () => {
    const inside = await get(
      '/ledger/v1/aggregate/models?from=2026-12-20T10:15:00Z&to=2026-12-20T10:25:00Z'
    );
    expect(inside.json().total).toBe(1);
    expect(inside.json().items[0].model).toBe('gemini-y');

    const empty = await get(
      '/ledger/v1/aggregate/models?from=2027-01-01T00:00:00Z&to=2027-01-02T00:00:00Z'
    );
    expect(empty.json().total).toBe(0);
  });

  it('channel and caller_id filters carry into the aggregation', async () => {
    const channel2 = await get('/ledger/v1/aggregate/models?channel=channel2');
    expect(channel2.json().items.map((item: { model: string }) => item.model)).toEqual(['gemini-x']);

    const caller = await get('/ledger/v1/aggregate/models?caller_id=caller-b');
    expect(caller.json().items.map((item: { model: string }) => item.model)).toEqual(['gemini-y']);
  });
});

describe('GET /ledger/v1/aggregate/identities', () => {
  const NOW = new Date();

  beforeEach(async () => {
    // 当日 daily 窗口、当日 other 身份 daily 窗口、本周 weekly 窗口、20 天前 daily 窗口
    await seedUsageRow('identity_usage_daily', {
      identity_id: 'agg-id',
      ledger_kind: 'daily',
      window_start: new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate())),
      model: 'gemini-x',
      attempts_count: 5,
      success_count: 4,
      failed_count: 1,
      query_count: 3,
      status_429_count: 1,
      prompt_tokens: 11,
      total_tokens: 55,
    });
    await seedUsageRow('identity_usage_daily', {
      identity_id: 'other-id',
      ledger_kind: 'daily',
      window_start: new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate())),
      model: 'gemini-x',
      attempts_count: 9,
    });
    await seedUsageRow('identity_usage_weekly', {
      identity_id: 'agg-id',
      ledger_kind: 'weekly',
      window_start: new Date(Date.UTC(2026, 11, 21)),
      model: 'gemini-x',
      attempts_count: 2,
      total_tokens: 20,
    });
    await seedUsageRow('identity_usage_daily', {
      identity_id: 'agg-id',
      ledger_kind: 'daily',
      window_start: new Date(Date.UTC(2026, 10, 1)),
      model: 'gemini-x',
      attempts_count: 7,
    });
  });

  it('passes through rows for one identity across both tables, default since excludes 20-day-old windows', async () => {
    const response = await get('/ledger/v1/aggregate/identities?identity_id=agg-id');
    expect(response.statusCode).toBe(200);
    const items = response.json().items;
    // 缺省 since=近 7 天：当日 daily + 本周 weekly 命中，11 月 1 日的窗口被排除
    expect(items).toHaveLength(2);
    const kinds = items.map((item: { ledger_kind: string }) => item.ledger_kind).sort();
    expect(kinds).toEqual(['daily', 'weekly']);
    const daily = items.find((item: { ledger_kind: string }) => item.ledger_kind === 'daily');
    expect(daily?.attempts_count).toBe(5);
    expect(daily?.success_count).toBe(4);
    expect(daily?.failed_count).toBe(1);
    expect(daily?.query_count).toBe(3);
    expect(daily?.status_429_count).toBe(1);
    expect(daily?.prompt_tokens).toBe('11');
    expect(daily?.total_tokens).toBe('55');
  });

  it('kinds=daily / kinds=weekly map to the matching table only', async () => {
    const daily = await get('/ledger/v1/aggregate/identities?identity_id=agg-id&kinds=daily');
    expect(daily.json().items.map((item: { ledger_kind: string }) => item.ledger_kind)).toEqual(['daily']);

    const weekly = await get('/ledger/v1/aggregate/identities?identity_id=agg-id&kinds=weekly');
    expect(weekly.json().items.map((item: { ledger_kind: string }) => item.ledger_kind)).toEqual(['weekly']);

    const both = await get('/ledger/v1/aggregate/identities?identity_id=agg-id&kinds=daily,weekly');
    expect(both.json().items).toHaveLength(2);
  });

  it('until pushes the window back to include older rows', async () => {
    const response = await get(
      '/ledger/v1/aggregate/identities?identity_id=agg-id&until=2026-11-01T00:00:00Z'
    );
    const items = response.json().items;
    expect(items).toHaveLength(1);
    expect(items[0].attempts_count).toBe(7);
  });

  it('unknown identity_id drains the result set', async () => {
    const response = await get('/ledger/v1/aggregate/identities?identity_id=nope');
    expect(response.json().items).toEqual([]);
  });

  it('matches queryIdentityUsage output verbatim (passthrough contract)', async () => {
    const response = await get('/ledger/v1/aggregate/identities?identity_id=agg-id');
    const direct = await queryIdentityUsage(pool, {
      identity_id: 'agg-id',
      since: new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString(),
      limit: 20,
      offset: 0,
    });
    expect(response.json().total).toBe(direct.total);
    expect(response.json().items).toEqual(
      direct.rows.map((row) => ({
        ...row,
        window_start: row.window_start.toISOString(),
        last_used_at: null,
      }))
    );
  });
});
