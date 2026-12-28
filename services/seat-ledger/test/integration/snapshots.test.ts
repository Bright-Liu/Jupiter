import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { FORBIDDEN_LEDGER_FIELDS } from '@jupiter/contracts';
import { buildApp } from '../../src/app.js';
import { type LedgerConfig } from '../../src/config.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  createAdminClient,
  dropLedgerSchema,
  integrationDatabaseUrl,
  truncateLedgerTables,
  type Client,
} from './support.js';

/**
 * 官方额度快照写入与查询集成测试（task 11）：经 buildApp({ config, pool }) 注入
 * 依赖，用 fastify.inject 发请求，不监听端口。快照只经 API 写入，用例覆盖：
 * 幂等 upsert、reset_time 缺省落 NULL、禁存字段拒绝、admin/ops 角色边界。
 */

const ADMIN_TOKEN = 'admin-snap-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-snap-test-token-0123456789abcdef';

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

function post(body: unknown, token: string = ADMIN_TOKEN) {
  return app.inject({
    method: 'POST',
    url: '/ledger/v1/snapshots',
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

/** 合法快照请求体：未指定的键取测试默认值。 */
function snapshotBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity_id: 'snap-identity-a',
    scope: 'balanced',
    ledger_kind: 'daily',
    bucket_type: 'coding',
    collected_at: '2026-12-22T08:00:00Z',
    reset_time: '2026-12-23T00:00:00Z',
    window_start: '2026-12-22T00:00:00Z',
    used_queries: 120,
    used_tokens: 45_000,
    payload: { plan: 'pro', usage: { queries: 120, bucket: 'coding' } },
    ...overrides,
  };
}

async function countSnapshots(): Promise<number> {
  const result = await admin.query<{ total: string }>(
    'SELECT count(*)::bigint AS total FROM seat_ledger.usage_snapshots'
  );
  return Number(result.rows[0]?.total ?? 0);
}

describe('POST /ledger/v1/snapshots and GET roundtrip', () => {
  it('stores a valid snapshot with 201 and GET with the same filters returns identical fields', async () => {
    const body = snapshotBody();
    const created = await post(body);
    expect(created.statusCode).toBe(201);

    const createdBody = created.json();
    expect(typeof createdBody.snapshot_id).toBe('string');
    expect(createdBody.identity_id).toBe('snap-identity-a');
    expect(createdBody.scope).toBe('balanced');
    expect(createdBody.ledger_kind).toBe('daily');
    expect(createdBody.bucket_type).toBe('coding');
    // timestamptz 往返后 JSON 序列化为 UTC ISO 串
    expect(createdBody.collected_at).toBe('2026-12-22T08:00:00.000Z');
    expect(createdBody.reset_time).toBe('2026-12-23T00:00:00.000Z');
    expect(createdBody.window_start).toBe('2026-12-22T00:00:00.000Z');
    // bigint 列 pg 以字符串返回，保持无精度损失透传
    expect(createdBody.used_queries).toBe('120');
    expect(createdBody.used_tokens).toBe('45000');
    expect(createdBody.payload).toEqual(body.payload);
    expect(typeof createdBody.created_at).toBe('string');

    // 响应序列化后不含任何禁存键
    for (const banned of FORBIDDEN_LEDGER_FIELDS) {
      expect(created.body).not.toContain(banned);
    }

    const listed = await get('/ledger/v1/snapshots?identity_id=snap-identity-a&ledger_kind=daily');
    expect(listed.statusCode).toBe(200);
    const listBody = listed.json();
    expect(listBody.total).toBe(1);
    expect(listBody.page).toBe(1);
    expect(listBody.page_size).toBe(20);
    expect(listBody.items).toHaveLength(1);
    // GET 与 POST 返回逐字段一致
    expect(listBody.items[0]).toEqual(createdBody);
  });

  it('rejects an invalid ledger_kind in the body with 400 invalid_parameter', async () => {
    const response = await post(snapshotBody({ ledger_kind: 'hourly' }));
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
  });
});

describe('POST /ledger/v1/snapshots idempotent upsert', () => {
  it('reposting the same (identity_id, ledger_kind, collected_at) keeps one row with the latest values', async () => {
    const first = await post(
      snapshotBody({
        reset_time: '2026-12-23T00:00:00Z',
        payload: { revision: 1 },
        used_queries: 100,
      })
    );
    expect(first.statusCode).toBe(201);
    const firstBody = first.json();

    const second = await post(
      snapshotBody({
        reset_time: '2026-12-23T06:00:00Z',
        payload: { revision: 2 },
        used_queries: 180,
      })
    );
    // 幂等：重复提交也是 201，不新增行
    expect(second.statusCode).toBe(201);
    expect(second.json().snapshot_id).toBe(firstBody.snapshot_id);
    expect(await countSnapshots()).toBe(1);

    // 覆盖列落最新提交值
    const listed = await get('/ledger/v1/snapshots?identity_id=snap-identity-a&ledger_kind=daily');
    expect(listed.json().total).toBe(1);
    const item = listed.json().items[0];
    expect(item.reset_time).toBe('2026-12-23T06:00:00.000Z');
    expect(item.payload).toEqual({ revision: 2 });
    expect(item.used_queries).toBe('180');
  });
});

describe('POST /ledger/v1/snapshots reset_time handling', () => {
  it('stores NULL when reset_time is omitted and accepts a non-UTC offset ISO string', async () => {
    // 缺省 reset_time：落 NULL（CD 兜底情形），不做任何推算
    const withoutReset = await post(
      snapshotBody({ identity_id: 'snap-identity-null', reset_time: undefined })
    );
    expect(withoutReset.statusCode).toBe(201);
    expect(withoutReset.json().reset_time).toBeNull();

    // 显式 +08:00 偏移可存，序列化为等价 UTC 时刻
    const withOffset = await post(
      snapshotBody({
        identity_id: 'snap-identity-offset',
        collected_at: '2026-12-22T08:00:00+08:00',
        reset_time: '2026-12-23T08:00:00+08:00',
      })
    );
    expect(withOffset.statusCode).toBe(201);
    expect(withOffset.json().collected_at).toBe('2026-12-22T00:00:00.000Z');
    expect(withOffset.json().reset_time).toBe('2026-12-23T00:00:00.000Z');

    const listed = await get('/ledger/v1/snapshots?identity_id=snap-identity-null');
    expect(listed.json().items[0].reset_time).toBeNull();
  });
});

describe('POST /ledger/v1/snapshots forbidden payload fields', () => {
  it('rejects payloads containing forbidden keys with 400 without echoing the value', async () => {
    const values: Record<string, string> = {
      employee_email: 'employee-a@example.com',
      new_api_token: 'sk-leaked-token-value',
      prompt_text: 'secret prompt body',
      employee_amount: '0.9526',
    };
    for (const key of FORBIDDEN_LEDGER_FIELDS) {
      const value = values[key] ?? 'forbidden-value';
      const response = await post(
        snapshotBody({ identity_id: `snap-forbidden-${key}`, payload: { [key]: value } })
      );
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_parameter');
      // 响应序列化后不含该键对应的值
      expect(response.body).not.toContain(value);
    }
    // 拒绝的请求一律未落库
    expect(await countSnapshots()).toBe(0);
  });

  it('rejects forbidden keys nested inside objects and arrays (deep recursion)', async () => {
    // 递归拒键覆盖非顶层形态：嵌套对象、数组元素、双重嵌套。
    const nested = {
      usage: { detail: { employee_email: 'employee-b@example.com' } },
      items: [{ note: 'ok' }, { employee_amount: '0.9526' }],
      deep: { list: [{ inner: { new_api_token: 'sk-nested-value' } }] },
    };
    const response = await post(snapshotBody({ identity_id: 'snap-forbidden-nested', payload: nested }));
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
    expect(response.body).not.toContain('employee-b@example.com');
    expect(response.body).not.toContain('0.9526');
    expect(response.body).not.toContain('sk-nested-value');
    expect(await countSnapshots()).toBe(0);
  });
});

describe('GET /ledger/v1/snapshots role boundary', () => {
  it('allows ops to read, denies ops POST with 403 admin_role_denied', async () => {
    const created = await post(snapshotBody());
    expect(created.statusCode).toBe(201);

    const opsRead = await get('/ledger/v1/snapshots?identity_id=snap-identity-a', OPS_TOKEN);
    expect(opsRead.statusCode).toBe(200);
    expect(opsRead.json().total).toBe(1);

    const opsWrite = await post(snapshotBody({ identity_id: 'snap-identity-ops' }), OPS_TOKEN);
    expect(opsWrite.statusCode).toBe(403);
    expect(opsWrite.json().error.code).toBe('admin_role_denied');
    expect(await countSnapshots()).toBe(1);
  });

  it('rejects an unknown ledger_kind filter with 400 invalid_parameter', async () => {
    const response = await get('/ledger/v1/snapshots?ledger_kind=hourly');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
  });
});
