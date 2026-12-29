/**
 * ingest 批量写入单测（complete-ledger-pipeline tasks 1.6、1.7 / design.md D3、D4、D13）。
 *
 * fastify inject + fake pool，不依赖真实 PostgreSQL：
 * - 批量成功：单事务 BEGIN → start INSERT（DO NOTHING）→ end INSERT（DO UPDATE）
 *   → 聚合重算 DELETE → COMMIT，start 先于 finish；
 * - 部分拒绝：坏条目进 rejected[]（index/attempt_id/field_paths，不含字段值），
 *   合法条目照常落库；全拒 200 + accepted:0 且不触库；
 * - 信封级 400：body 非对象、events 空数组、条数超 LEDGER_INGEST_MAX_BATCH；
 * - 框架层边界：坏 JSON 400、超 bodyLimit 413（保留框架语义 + request_id）；
 * - PG 故障：整批 500 internal_error，尝试过 ROLLBACK；
 * - 幂等：start/end INSERT 都以 ON CONFLICT (correlation_id, attempt_no) 写入；
 *   attempt_id 缺省时服务端回填 att_ 形态。
 */

import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.js';
import type { LedgerConfig } from '../../src/config.js';
import { createLedgerMetrics, type LedgerMetrics } from '../../src/metrics.js';
import { createFakePool, createFakePoolWithRollbackTracking } from './helpers/fake-pool.js';

const WRITER_TOKEN = 'unit-writer-token';

function makeConfig(overrides: Partial<LedgerConfig> = {}): LedgerConfig {
  return {
    databaseUrl: 'postgres://postgres:postgres@localhost:5433/seat_ledger',
    adminTokens: ['unit-admin-token'],
    opsTokens: ['unit-ops-token'],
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
    retentionDryRun: false,
    logLevel: 'info',
    ...overrides,
  };
}

const ATTEMPT_ID = 'att_7c9e6679-7425-40de-944b-e07fc1f90ae7';

function validStartItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_kind: 'attempt_start',
    channel: 'channel1',
    attempt_id: ATTEMPT_ID,
    correlation_id: 'req_ingestsmoke1',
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
    ...overrides,
  };
}

function validFinishItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_kind: 'attempt_finish',
    channel: 'channel2',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: 'req_ingestsmoke1',
      attempt_id: ATTEMPT_ID,
      new_api_request_id: 'req_ingestsmoke1',
      model: 'agy-gemini-4-carbon',
    },
    seat: {
      identity_id: 'agy-pool-001',
      scope: 'min-test-0716',
      pod: 'pod-1',
      slot: 2,
      internal_session_id: 'acp-sess-0001',
    },
    result: {
      status: 'success',
      error_class: null,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: 386,
      total_ms: 5210,
    },
    time: {
      received_at: '2026-12-28T08:00:00Z',
      started_at: '2026-12-28T08:00:00Z',
      finished_at: '2026-12-28T08:00:05Z',
      window_reset_at: null,
    },
    usage: {
      prompt_tokens: 100,
      candidates_tokens: 50,
      thoughts_tokens: 20,
      cached_tokens: 10,
      total_tokens: 180,
      quotatype: 'gemini',
    },
    ...overrides,
  };
}

async function injectEvents(payload: unknown, config: LedgerConfig = makeConfig()) {
  const fake = createFakePool();
  const app = buildApp({ config, pool: fake.pool });
  const response = await app.inject({
    method: 'POST',
    url: '/ledger/v1/attempts/events',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${WRITER_TOKEN}` },
    payload,
  });
  return { response, fake };
}

describe('ingest 批量成功与事务语义（tasks 1.6）', () => {
  it('合法混合批次 200 accepted 计数正确，start INSERT 先于 end INSERT', async () => {
    const finish = validFinishItem();
    const { response, fake } = await injectEvents({
      events: [finish, validStartItem()],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accepted: 2, rejected: [] });

    const sqls = fake.executed.map((entry) => entry.sql);
    expect(sqls[0]).toBe('BEGIN');
    const startInsertIndex = sqls.findIndex((sql) => sql.includes('ON CONFLICT (correlation_id, attempt_no) DO NOTHING'));
    const endInsertIndex = sqls.findIndex((sql) => sql.includes('ON CONFLICT (correlation_id, attempt_no) DO UPDATE'));
    expect(startInsertIndex).toBeGreaterThan(0);
    expect(endInsertIndex).toBeGreaterThan(startInsertIndex);
    expect(sqls.some((sql) => sql.startsWith('DELETE FROM identity_usage_'))).toBe(true);
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(fake.released).toBe(true);
  });

  it('start 与 end INSERT 都带 ON CONFLICT (correlation_id, attempt_no) 幂等片段', async () => {
    const { fake } = await injectEvents({ events: [validStartItem(), validFinishItem()] });
    const insertSqls = fake.executed.map((entry) => entry.sql).filter((sql) => sql.startsWith('INSERT INTO attempts'));
    expect(insertSqls.length).toBe(2);
    for (const sql of insertSqls) {
      expect(sql).toContain('ON CONFLICT (correlation_id, attempt_no)');
    }
  });

  it('缺失 usage 的通道二终态：token 五列与 quotatype 落 NULL，不写零值', async () => {
    const finish = validFinishItem({
      result: {
        status: 'failed',
        error_class: 'rate_limit',
        switched_identity: false,
        attempt_no: 1,
        first_chunk_ms: null,
        total_ms: 900,
      },
      usage: { status: 'missing', reason: 'cancelled' },
    });
    const { response, fake } = await injectEvents({ events: [finish] });
    expect(response.statusCode).toBe(200);
    const endInsert = fake.executed.find((entry) => entry.sql.includes('DO UPDATE'));
    expect(endInsert).toBeDefined();
    const params = endInsert?.params ?? [];
    // buildEndInsert 的列序：first_chunk_ms(16) 为 null，query_count(18) 后是 token 五列(19-23) 与 quotatype(24)。
    expect(params[15]).toBeNull();
    for (const position of [18, 19, 20, 21, 22, 23]) {
      expect(params[position], `第 ${position + 1} 个参数应为 null`).toBeNull();
    }
  });

  it('浮点 ms 字段取整落库（integer 列兜底），null 保持 null（fix-ledger-float-ms）', async () => {
    // 真机事故形态：performance.now() 差值浮点直插 integer 列报 22P02 整批 500。
    const finish = validFinishItem({
      channel: 'channel1',
      result: {
        status: 'success',
        error_class: null,
        switched_identity: false,
        attempt_no: 1,
        first_chunk_ms: 386.4,
        total_ms: 6929.672101999633,
      },
      usage: { query_count: 1 },
    });
    const { response, fake } = await injectEvents({ events: [finish] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accepted: 1, rejected: [] });

    const endInsert = fake.executed.find((entry) => entry.sql.includes('DO UPDATE'));
    expect(endInsert).toBeDefined();
    const params = endInsert?.params ?? [];
    // buildEndInsert 列序：first_chunk_ms(16) 与 total_ms(17)（1-based）。
    expect(params[15]).toBe(386);
    expect(params[16]).toBe(6930);
  });

  it('attempt_id 缺省时服务端回填 att_ 形态', async () => {
    const start = validStartItem();
    delete (start as Record<string, unknown>).attempt_id;
    const finish = validFinishItem();
    delete (finish as Record<string, unknown>).correlation;
    finish.correlation = {
      caller_id: 'newapi-jiujiang',
      correlation_id: 'req_ingestsmoke1',
      model: 'agy-gemini-4-carbon',
    };
    const { response, fake } = await injectEvents({ events: [start, finish] });
    expect(response.statusCode).toBe(200);
    expect(response.json().accepted).toBe(2);
    const backfilled: string[] = [];
    for (const entry of fake.executed) {
      for (const param of entry.params ?? []) {
        if (typeof param === 'string' && param.startsWith('att_')) backfilled.push(param);
      }
    }
    expect(backfilled.length).toBeGreaterThanOrEqual(2);
    for (const value of backfilled) {
      expect(value).toMatch(/^att_[0-9a-f-]{36}$/);
    }
  });

  it('channel3（PAYG 兜底）终态直通：无 seat 组以 origin 替代，身份列写占位不进坐席聚合（add-payg-fallback-guard）', async () => {
    const channel3Finish = {
      event_kind: 'attempt_finish',
      channel: 'channel3',
      family: 'official-api',
      fallback: true,
      correlation: {
        caller_id: 'newapi-jiujiang',
        correlation_id: 'req_ingestpayg1',
        attempt_id: ATTEMPT_ID,
        model: 'gemini-3.8-flash',
      },
      origin: {
        provider: 'gemini-dev',
        project_ref: 'sample-ge-project',
        credential_ref: 'secret:seat-router-secret/GEMINI_API_KEY',
      },
      result: {
        status: 'success',
        error_class: null,
        switched_identity: false,
        attempt_no: 1,
        first_chunk_ms: 320,
        total_ms: 4100,
      },
      time: {
        received_at: '2026-12-28T08:00:00Z',
        started_at: '2026-12-28T08:00:00Z',
        finished_at: '2026-12-28T08:00:04Z',
        window_reset_at: null,
      },
      usage: {
        prompt_tokens: 100,
        candidates_tokens: 50,
        thoughts_tokens: 20,
        cached_tokens: 10,
        total_tokens: 180,
        quotatype: 'official-api-payg',
      },
    };
    const { response, fake } = await injectEvents({ events: [channel3Finish] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accepted: 1, rejected: [] });

    const endInsert = fake.executed.find((entry) => entry.sql.includes('DO UPDATE'));
    expect(endInsert).toBeDefined();
    const params = endInsert?.params ?? [];
    // buildEndInsert 列序：correlation 组(1-5)后是 channel(6) 与身份五列(7-11)。
    expect(params[5]).toBe('channel3');
    // channel3 无坐席组：identity/internal_session 写 PAYG 占位，scope=provider，pod/slot=null。
    expect(params[6]).toBe('payg-official-api');
    expect(params[7]).toBe('gemini-dev');
    expect(params[8]).toBeNull();
    expect(params[9]).toBeNull();
    expect(params[10]).toBe('payg-official-api');
  });
});

describe('ingest 条目级拒绝隔离（design.md D4）', () => {
  it('坏条目进 rejected[]，同批合法条目照常落库', async () => {
    const badItem = validStartItem({ employee_email: 'forbidden@example.com' });
    const { response, fake } = await injectEvents({
      events: [validFinishItem(), badItem],
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.accepted).toBe(1);
    expect(body.rejected.length).toBe(1);
    const rejected = body.rejected[0];
    expect(rejected.index).toBe(1);
    expect(rejected.attempt_id).toBe(ATTEMPT_ID);
    expect(JSON.stringify(rejected.field_paths)).toContain('employee_email');
    // 字段值绝不回显：rejected 与整份响应都不含被拒字段的值。
    expect(response.body).not.toContain('forbidden@example.com');
    // 合法条目落库：事务确已执行。
    expect(fake.connectCount).toBe(1);
  });

  it('全部被拒：200 accepted=0，不触库', async () => {
    const { response, fake } = await injectEvents({
      events: [
        validStartItem({ correlation_id: 'short' }),
        { event_kind: 'unknown_kind' },
        validFinishItem({ usage: { status: 'missing', reason: 'not_a_reason' } }),
      ],
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.accepted).toBe(0);
    expect(body.rejected.length).toBe(3);
    expect(fake.connectCount).toBe(0);
  });

  it('rejected.field_paths 只含字段路径（未知键展开为完整路径）', async () => {
    const finish = validFinishItem();
    finish.nested_unknown = { deep_key: 1 };
    const { response } = await injectEvents({ events: [finish] });
    const rejected = response.json().rejected[0];
    expect(rejected.field_paths).toContain('nested_unknown');
    expect(JSON.stringify(rejected.field_paths)).not.toContain('1');
  });
});

describe('ingest 信封级 400（tasks 1.6、1.7）', () => {
  it('events 空数组 400 invalid_parameter', async () => {
    const { response, fake } = await injectEvents({ events: [] });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
    expect(fake.connectCount).toBe(0);
  });

  it('body 不是对象 / 缺 events 400 invalid_parameter', async () => {
    for (const payload of [[1, 2], { no_events: true }]) {
      const { response } = await injectEvents(payload);
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_parameter');
    }
  });

  it('body 是 JSON 字符串（非对象）被信封校验拒绝为 400', async () => {
    const { response } = await injectEvents('"just a string"');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
  });

  it('条数超 LEDGER_INGEST_MAX_BATCH 400 invalid_parameter，不写库', async () => {
    const config = makeConfig({ ingestMaxBatch: 2 });
    const { response, fake } = await injectEvents(
      { events: [validStartItem({ attempt_no: 1 }), validStartItem({ attempt_no: 2 }), validStartItem({ attempt_no: 3 })] },
      config,
    );
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_parameter');
    expect(fake.connectCount).toBe(0);
  });

  it('坏 JSON 400（框架层保留语义）', async () => {
    const fake = createFakePool();
    const app = buildApp({ config: makeConfig(), pool: fake.pool });
    const response = await app.inject({
      method: 'POST',
      url: '/ledger/v1/attempts/events',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WRITER_TOKEN}` },
      payload: '{not-valid-json',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().statusCode).toBe(400);
    expect(typeof response.json().request_id).toBe('string');
  });

  it('请求体超 bodyLimit 413 框架响应 + request_id（tasks 1.7）', async () => {
    const config = makeConfig({ bodyLimitBytes: 256 });
    const { response } = await injectEvents(
      { events: [validStartItem(), validStartItem({ attempt_no: 2 }), validStartItem({ attempt_no: 3 })] },
      config,
    );
    expect(response.statusCode).toBe(413);
    const body = response.json();
    // 保留框架语义：不收敛为 invalid_parameter。
    expect(body.error).toBeUndefined();
    expect(body.statusCode).toBe(413);
    expect(typeof body.request_id).toBe('string');
  });
});

describe('ingest 存储事务失败（design.md D4 第 3 步）', () => {
  it('PG 故障整批 500 internal_error，尝试 ROLLBACK，不部分提交', async () => {
    const fake = createFakePoolWithRollbackTracking({ failOnSql: 'INSERT INTO attempts' });
    const app = buildApp({ config: makeConfig(), pool: fake.pool });
    const response = await app.inject({
      method: 'POST',
      url: '/ledger/v1/attempts/events',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WRITER_TOKEN}` },
      payload: { events: [validStartItem(), validFinishItem()] },
    });
    expect(response.statusCode).toBe(500);
    const body = response.json();
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).toBe('internal server error');
    expect(typeof body.error.request_id).toBe('string');
    expect(fake.rollbackAttempted()).toBe(true);
    // 原始错误不回显（simulated pg failure 不出现在响应体）。
    expect(response.body).not.toContain('simulated');
  });
});

describe('ingest 写计数与词表漂移信号（tasks 2.6）', () => {
  /** 无标签 counter 在渲染文本中的取值；序列未产生视同 0（与抓取面一致）。 */
  async function counterValue(metrics: LedgerMetrics, name: string): Promise<number> {
    const body = await metrics.render();
    for (const line of body.split('\n')) {
      if (line.startsWith(`${name} `)) return Number(line.trim().split(' ').pop());
    }
    return 0;
  }

  /** 独立 app + 注入的 metrics 实例：计数断言互不串扰。 */
  function buildWithMetrics(pool = createFakePool().pool) {
    const metrics = createLedgerMetrics();
    const app = buildApp({ config: makeConfig(), pool, metrics });
    return { app, metrics };
  }

  async function post(app: FastifyInstance, payload: unknown) {
    return app.inject({
      method: 'POST',
      url: '/ledger/v1/attempts/events',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${WRITER_TOKEN}` },
      payload,
    });
  }

  it('成功批次按 accepted 行数累计 write_success，失败计数保持 0', async () => {
    const { app, metrics } = buildWithMetrics();
    const response = await post(app, {
      events: [validStartItem(), validFinishItem(), validFinishItem({ correlation: { caller_id: 'newapi-jiujiang', correlation_id: 'req_ingestsmoke2', attempt_id: 'att_7c9e6679-7425-40de-944b-e07fc1f90ae8', new_api_request_id: 'req_ingestsmoke2', model: 'agy-gemini-4-carbon' } })],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().accepted).toBe(3);
    expect(await counterValue(metrics, 'jupiter_ledger_write_success_total')).toBe(3);
    expect(await counterValue(metrics, 'jupiter_ledger_write_failures_total')).toBe(0);
  });

  it('PG 故障批次 write_failures +1，成功计数不增', async () => {
    const fake = createFakePoolWithRollbackTracking({ failOnSql: 'INSERT INTO attempts' });
    const { app, metrics } = buildWithMetrics(fake.pool);
    const response = await post(app, { events: [validStartItem(), validFinishItem()] });
    expect(response.statusCode).toBe(500);
    expect(await counterValue(metrics, 'jupiter_ledger_write_failures_total')).toBe(1);
    expect(await counterValue(metrics, 'jupiter_ledger_write_success_total')).toBe(0);
  });

  it('error_class 未登记词表：unclassified 计数 +1；登记码与 null 不计', async () => {
    const { app, metrics } = buildWithMetrics();
    // 未登记自由串（词表外）→ 计数；upstream_status_429（rate_limited 桶）与 null 不计。
    await post(app, {
      events: [
        validFinishItem({
          correlation: { caller_id: 'newapi-jiujiang', correlation_id: 'req_unclass1', attempt_id: 'att_7c9e6679-7425-40de-944b-e07fc1f90b01', new_api_request_id: 'req_unclass1', model: 'agy-gemini-4-carbon' },
          result: { status: 'failed', error_class: 'some_new_upstream_code', switched_identity: false, attempt_no: 1, first_chunk_ms: null, total_ms: 100 },
        }),
        validFinishItem({
          correlation: { caller_id: 'newapi-jiujiang', correlation_id: 'req_unclass2', attempt_id: 'att_7c9e6679-7425-40de-944b-e07fc1f90b02', new_api_request_id: 'req_unclass2', model: 'agy-gemini-4-carbon' },
          result: { status: 'failed', error_class: 'upstream_status_429', switched_identity: false, attempt_no: 1, first_chunk_ms: null, total_ms: 100 },
        }),
        validStartItem(),
      ],
    });
    expect(await counterValue(metrics, 'jupiter_ledger_unclassified_error_class_total')).toBe(1);
    expect(await counterValue(metrics, 'jupiter_ledger_write_success_total')).toBe(3);
  });
});
