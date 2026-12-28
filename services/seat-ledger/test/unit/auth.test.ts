/**
 * 鉴权纯单测（complete-ledger-pipeline tasks 1.5 / design.md D2、D13）。
 *
 * 用 buildApp + fake pool + fastify inject 覆盖 ingest 写入端点的六类身份：
 * writer 放行、admin 放行（break-glass）、ops 403、sk-seat- caller key 403、
 * 未知令牌 401、缺失/畸形 Authorization 头 401。断言状态码与 error.code，
 * 并验证响应体与错误消息都不含令牌值。
 */

import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import type { LedgerConfig } from '../../src/config.js';
import { createFakePool } from './helpers/fake-pool.js';

const WRITER_TOKEN = 'unit-writer-token';
const ADMIN_TOKEN = 'unit-admin-token';
const OPS_TOKEN = 'unit-ops-token';

const INGEST_URL = '/ledger/v1/attempts/events';

function makeConfig(overrides: Partial<LedgerConfig> = {}): LedgerConfig {
  return {
    databaseUrl: 'postgres://postgres:postgres@localhost:5433/seat_ledger',
    adminTokens: [ADMIN_TOKEN],
    opsTokens: [OPS_TOKEN],
    writerTokens: [WRITER_TOKEN],
    port: 0,
    hungTimeoutMs: 300_000,
    hungScanIntervalMs: 30_000,
    reconciliationDiffThresholdPct: 5,
    ingestMaxBatch: 200,
    bodyLimitBytes: 1_048_576,
    queryMaxRangeDays: 31,
    retentionDays: 180,
    aggregateRetentionDays: 400,
    ...overrides,
  };
}

const VALID_START = {
  event_kind: 'attempt_start',
  channel: 'channel1',
  attempt_id: 'att_7c9e6679-7425-40de-944b-e07fc1f90ae7',
  correlation_id: 'req_authsmoke1',
  caller_id: 'newapi-jiujiang',
  model: 'gemini-3.8-flash',
  identity_id: 'agy-pool-001',
  scope: 'min-test-0716',
  pod: 'pod-1',
  slot: 2,
  internal_session_id: 'acp-sess-0001',
  switched_identity: false,
  attempt_no: 1,
  received_at: '2026-12-28T08:00:00Z',
  started_at: '2026-12-28T08:00:00Z',
  window_reset_at: null,
};

function injectIngest(authorization: string | undefined, config: LedgerConfig = makeConfig()) {
  const fake = createFakePool();
  const app = buildApp({ config, pool: fake.pool });
  return app.inject({
    method: 'POST',
    url: INGEST_URL,
    headers: {
      'content-type': 'application/json',
      ...(authorization === undefined ? {} : { authorization }),
    },
    payload: { events: [VALID_START] },
  });
}

describe('requireWriter：ingest 写入端点鉴权（tasks 1.5）', () => {
  it('writer 令牌放行，合法单条事件 200 accepted=1', async () => {
    const response = await injectIngest(`Bearer ${WRITER_TOKEN}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accepted: 1, rejected: [] });
  });

  it('admin 令牌放行（break-glass 与手工重放）', async () => {
    const response = await injectIngest(`Bearer ${ADMIN_TOKEN}`);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accepted: 1, rejected: [] });
  });

  it('ops 令牌 403 admin_role_denied，不写库', async () => {
    const fake = createFakePool();
    const app = buildApp({ config: makeConfig(), pool: fake.pool });
    const response = await app.inject({
      method: 'POST',
      url: INGEST_URL,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${OPS_TOKEN}` },
      payload: { events: [VALID_START] },
    });
    expect(response.statusCode).toBe(403);
    const body = response.json();
    expect(body.error.code).toBe('admin_role_denied');
    expect(typeof body.error.request_id).toBe('string');
    expect(fake.connectCount).toBe(0);
  });

  it('sk-seat- caller key 403 admin_role_denied（caller key 不得进入服务间平面）', async () => {
    const response = await injectIngest('Bearer sk-seat-caller-key-001');
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('admin_role_denied');
  });

  it('未知令牌 401 admin_auth_required', async () => {
    const response = await injectIngest('Bearer unknown-token-value');
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('admin_auth_required');
  });

  it('缺失 Authorization 头 401', async () => {
    const response = await injectIngest(undefined);
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('admin_auth_required');
  });

  it('畸形 Authorization 头（非 Bearer / Bearer 空值）401', async () => {
    for (const header of ['Basic dXNlcjpwYXNz', 'Bearer', 'Bearer   ']) {
      const response = await injectIngest(header);
      expect(response.statusCode, `header=${header}`).toBe(401);
      expect(response.json().error.code).toBe('admin_auth_required');
    }
  });

  it('鉴权失败响应与错误消息不含任何令牌值', async () => {
    const response = await injectIngest(`Bearer ${OPS_TOKEN}`);
    const text = response.body;
    expect(text).not.toContain(OPS_TOKEN);
    expect(text).not.toContain(WRITER_TOKEN);
    expect(text).not.toContain(ADMIN_TOKEN);
  });
});
