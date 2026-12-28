import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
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
 * 台账查询 API 鉴权集成测试（task 9）：Bearer token 走 SHA-256 + timingSafeEqual
 * 常量时间比较；用 fastify.inject 发请求，不监听端口。
 */

const ADMIN_TOKEN = 'admin-auth-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-auth-test-token-0123456789abcdef';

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

function get(path: string, headers: Record<string, string> = {}) {
  return app.inject({ method: 'GET', url: path, headers });
}

describe('admin/ops authentication', () => {
  it('rejects requests without Authorization with 401 admin_auth_required', async () => {
    const response = get('/ledger/v1/attempts');
    const noHeader = await response;
    expect(noHeader.statusCode).toBe(401);
    const body = noHeader.json();
    expect(body.error.code).toBe('admin_auth_required');
    expect(typeof body.error.request_id).toBe('string');
  });

  it('accepts a valid admin token and a valid ops token on read endpoints with 200', async () => {
    const asAdmin = await get('/ledger/v1/attempts', { authorization: `Bearer ${ADMIN_TOKEN}` });
    expect(asAdmin.statusCode).toBe(200);

    const asOps = await get('/ledger/v1/attempts', { authorization: `Bearer ${OPS_TOKEN}` });
    expect(asOps.statusCode).toBe(200);

    const modelsAsOps = await get('/ledger/v1/aggregate/models', {
      authorization: `Bearer ${OPS_TOKEN}`,
    });
    expect(modelsAsOps.statusCode).toBe(200);
  });

  it('rejects a sk-seat- prefixed token with 403 admin_role_denied (caller key misuse)', async () => {
    const response = await get('/ledger/v1/attempts', {
      authorization: 'Bearer sk-seat-caller-key-misuse',
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('admin_role_denied');
  });

  it('rejects a wrong token with 401 and never echoes any configured token value', async () => {
    const response = await get('/ledger/v1/attempts', { authorization: 'Bearer wrong-token' });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('admin_auth_required');

    const serialized = response.body;
    expect(serialized).not.toContain(ADMIN_TOKEN);
    expect(serialized).not.toContain(OPS_TOKEN);
  });

  it('keeps constant-time behavior: mean latency of unknown vs known token differs by less than 50ms', async () => {
    const measure = async (token: string, samples: number): Promise<number> => {
      const durations: number[] = [];
      for (let index = 0; index < samples; index += 1) {
        const started = process.hrtime.bigint();
        const response = await get('/ledger/v1/attempts', { authorization: `Bearer ${token}` });
        durations.push(Number(process.hrtime.bigint() - started) / 1e6);
        if (![200, 401].includes(response.statusCode)) {
          throw new Error(`unexpected status ${response.statusCode} during timing measurement`);
        }
      }
      return durations.reduce((sum, value) => sum + value, 0) / durations.length;
    };

    // 预热：排除首次连接建立与 JIT 造成的离群值
    await measure('warmup-token', 5);
    await measure(ADMIN_TOKEN, 5);

    const unknownMean = await measure('unknown-timing-token', 30);
    const knownMean = await measure(ADMIN_TOKEN, 30);
    expect(Math.abs(unknownMean - knownMean)).toBeLessThan(50);
  });
});
