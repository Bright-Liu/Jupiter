import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { queryIdentityUsage } from '../../src/aggregate.js';
import { createLedgerPool } from '../../src/db.js';
import type { StartAttemptInput } from '../../src/events.js';
import { LedgerClient } from '../../src/writer.js';

/**
 * 聚合重算与用量查询的真实 PostgreSQL 集成测试（tasks 3.1）。
 *
 * 组织仿 writer.test.ts：beforeAll 建 pool、afterEach TRUNCATE 五张业务表。
 * 全部经 LedgerClient 默认注入路径（不传 recomputeAggregates 选项）写事件，
 * flush 后断言 identity_usage_daily / identity_usage_weekly 的重算结果。
 * 前置：jupiter-ledger-postgres 在跑且 seat_ledger schema 已迁移。
 */

const DATABASE_URL = process.env.DATABASE_URL?.trim() ?? '';

function requireDatabaseUrl(): string {
  if (!DATABASE_URL) {
    throw new Error(
      'DATABASE_URL is not set. ledger-client integration tests need a migrated local PostgreSQL: ' +
        'run `docker compose -f services/seat-ledger/compose.yaml up -d` and the seat-ledger migrations, ' +
        'then re-run with DATABASE_URL=postgres://postgres:postgres@localhost:5433/seat_ledger.',
    );
  }
  return DATABASE_URL;
}

/** channel1 开始入参（用例 6 的只 start 未结束场景）。 */
const CHANNEL1_START: StartAttemptInput = {
  channel: 'channel1',
  caller_id: 'newapi-jiujiang',
  correlation_id: 'req_agg_daily01',
  new_api_request_id: 'req_agg_daily01',
  model: 'gemini-3-pro',
  identity_id: 'ast-pool-001',
  scope: 'sample-ge-project',
  pod: null,
  slot: null,
  internal_session_id: 'acp-sess-agg01',
  switched_identity: false,
  attempt_no: 1,
  started_at: '2026-12-22T09:00:00Z',
  window_reset_at: null,
};

/** channel2 结束事件：token 用量与 identity 可覆写，finished_at 固定在 2026-12-22（周二）。 */
function channel2EndEvent(correlationId: string, usage: {
  prompt_tokens: number;
  candidates_tokens: number;
  thoughts_tokens: number;
  cached_tokens: number;
  total_tokens: number;
}, identityId = 'agy-pool-001') {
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
      internal_session_id: 'acp-sess-agg01',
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
    usage: {
      ...usage,
      quotatype: 'gemini',
    },
  };
}

/** channel1 结束事件：一次查询一条事件，status/error_class 可覆写。 */
function channel1EndEvent(correlationId: string, overrides?: {
  status?: 'success' | 'failed';
  error_class?: string | null;
  finishedAt?: string;
}) {
  return {
    channel: 'channel1',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: correlationId,
      new_api_request_id: correlationId,
      model: 'gemini-3-pro',
    },
    seat: {
      identity_id: 'ast-pool-001',
      scope: 'sample-ge-project',
      pod: null,
      slot: null,
      internal_session_id: 'acp-sess-agg01',
    },
    result: {
      status: overrides?.status ?? 'success',
      error_class: overrides?.error_class ?? null,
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

/** 建一个关掉定时 flush 的 client：写入时机全部由用例显式控制。 */
function makeClient(pool: Pool): LedgerClient {
  return new LedgerClient(pool, { flushIntervalMs: 0 });
}

let pool: Pool;

beforeAll(() => {
  pool = createLedgerPool(requireDatabaseUrl());
});

afterAll(async () => {
  await pool.end();
});

afterEach(async () => {
  // 用例间清空台账业务表，保证互不干扰。
  await pool.query(
    'TRUNCATE seat_ledger.attempts, seat_ledger.identity_usage_daily, seat_ledger.identity_usage_weekly, ' +
      'seat_ledger.usage_snapshots, seat_ledger.reconciliation_reports',
  );
});

describe('recomputeAggregates 经 LedgerClient 默认注入', () => {
  it('用例 1：channel2 两条成功事件 → weekly 表 attempts_count=2、success_count=2、token 列为和', async () => {
    const client = makeClient(pool);
    client.completeAttempt(
      channel2EndEvent('req_agg_w01', {
        prompt_tokens: 64,
        candidates_tokens: 32,
        thoughts_tokens: 8,
        cached_tokens: 4,
        total_tokens: 108,
      }),
    );
    client.completeAttempt(
      channel2EndEvent('req_agg_w02', {
        prompt_tokens: 10,
        candidates_tokens: 5,
        thoughts_tokens: 2,
        cached_tokens: 1,
        total_tokens: 18,
      }),
    );
    await client.flush();
    client.close();

    const { rows } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM seat_ledger.identity_usage_weekly',
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row.identity_id).toBe('agy-pool-001');
    expect(row.ledger_kind).toBe('weekly');
    expect(row.model).toBe('agy-gemini-4-carbon');
    expect((row.window_start as Date).toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(row.attempts_count).toBe(2);
    expect(row.success_count).toBe(2);
    expect(row.failed_count).toBe(0);
    expect(row.query_count).toBe(0);
    // bigint 列 pg 驱动以字符串返回；总和为两条事件之和
    expect(row.prompt_tokens).toBe('74');
    expect(row.candidates_tokens).toBe('37');
    expect(row.thoughts_tokens).toBe('10');
    expect(row.cached_tokens).toBe('5');
    expect(row.total_tokens).toBe('126');
    expect((row.last_used_at as Date).toISOString()).toBe('2026-12-22T09:00:04.000Z');
  });

  it('用例 2：channel1 两条成功事件 → daily 表 query_count=2、token 列全 0', async () => {
    const client = makeClient(pool);
    client.completeAttempt(channel1EndEvent('req_agg_d01'));
    client.completeAttempt(channel1EndEvent('req_agg_d02', { finishedAt: '2026-12-22T09:00:06Z' }));
    await client.flush();
    client.close();

    const { rows } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM seat_ledger.identity_usage_daily',
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row.identity_id).toBe('ast-pool-001');
    expect(row.ledger_kind).toBe('daily');
    expect(row.model).toBe('gemini-3-pro');
    expect((row.window_start as Date).toISOString()).toBe('2026-12-22T00:00:00.000Z');
    expect(row.attempts_count).toBe(2);
    expect(row.success_count).toBe(2);
    expect(row.failed_count).toBe(0);
    expect(row.query_count).toBe(2);
    expect(row.status_429_count).toBe(0);
    expect(row.status_403_count).toBe(0);
    // 通道一不产 token：聚合列保持 0
    expect(row.prompt_tokens).toBe('0');
    expect(row.candidates_tokens).toBe('0');
    expect(row.thoughts_tokens).toBe('0');
    expect(row.cached_tokens).toBe('0');
    expect(row.total_tokens).toBe('0');
    expect((row.last_used_at as Date).toISOString()).toBe('2026-12-22T09:00:06.000Z');
  });

  it('用例 3：重复投递同一 end 事件后再 flush → 计数不变（重算幂等）', async () => {
    const client = makeClient(pool);
    const event = channel2EndEvent('req_agg_idem01', {
      prompt_tokens: 100,
      candidates_tokens: 50,
      thoughts_tokens: 20,
      cached_tokens: 10,
      total_tokens: 180,
    });
    client.completeAttempt(event);
    await client.flush();
    client.completeAttempt(event);
    await client.flush();
    client.close();

    const { rows } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM seat_ledger.identity_usage_weekly',
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    // upsert 幂等保证 attempts 仍只有一行，重算 DELETE+INSERT 不放大计数
    expect(row.attempts_count).toBe(1);
    expect(row.success_count).toBe(1);
    expect(row.total_tokens).toBe('180');
    expect(row.prompt_tokens).toBe('100');
  });

  it('用例 4：error_class 为 429 的事件 → status_429_count=1', async () => {
    const client = makeClient(pool);
    client.completeAttempt(
      channel1EndEvent('req_agg_42901', { status: 'failed', error_class: '429' }),
    );
    await client.flush();
    client.close();

    const { rows } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM seat_ledger.identity_usage_daily',
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row.attempts_count).toBe(1);
    expect(row.success_count).toBe(0);
    expect(row.failed_count).toBe(1);
    expect(row.status_429_count).toBe(1);
    expect(row.status_403_count).toBe(0);
  });

  it('用例 5：queryIdentityUsage 返回两表行、window_start 降序；since 过滤生效', async () => {
    const client = makeClient(pool);
    client.completeAttempt(channel1EndEvent('req_agg_q01'));
    // 同一 identity 同时落在两表：daily（channel1，窗口 12-22）与 weekly（channel2，窗口 12-21）
    client.completeAttempt(
      channel2EndEvent(
        'req_agg_q02',
        {
          prompt_tokens: 7,
          candidates_tokens: 3,
          thoughts_tokens: 1,
          cached_tokens: 0,
          total_tokens: 11,
        },
        'ast-pool-001',
      ),
    );
    await client.flush();
    client.close();

    const page = await queryIdentityUsage(pool, {
      identity_id: 'ast-pool-001',
      kinds: ['daily', 'weekly'],
    });
    expect(page.total).toBe(2);
    expect(page.rows).toHaveLength(2);
    expect(page.rows.map((r) => r.ledger_kind)).toEqual(['daily', 'weekly']);
    expect(page.rows.map((r) => (r.window_start as Date).toISOString())).toEqual([
      '2026-12-22T00:00:00.000Z',
      '2026-12-21T00:00:00.000Z',
    ]);
    expect(page.rows[0]?.query_count).toBe(1);
    expect(page.rows[1]?.prompt_tokens).toBe('7');

    // since 过滤：只保留 window_start >= 2026-12-22 的行（weekly 行被排除）
    const sincePage = await queryIdentityUsage(pool, {
      identity_id: 'ast-pool-001',
      kinds: ['daily', 'weekly'],
      since: '2026-12-22T00:00:00Z',
    });
    expect(sincePage.total).toBe(1);
    expect(sincePage.rows).toHaveLength(1);
    expect(sincePage.rows[0]?.ledger_kind).toBe('daily');

    // 分页（tasks 3.3）：limit=1 取第一行（window_start 最新），total 仍为全量
    const limitedPage = await queryIdentityUsage(pool, {
      identity_id: 'ast-pool-001',
      kinds: ['daily', 'weekly'],
      limit: 1,
      offset: 0,
    });
    expect(limitedPage.total).toBe(2);
    expect(limitedPage.rows).toHaveLength(1);
    expect(limitedPage.rows[0]?.ledger_kind).toBe('daily');
  });

  it('用例 6：只 start 未结束的行计入 attempts_count 但不计 query_count/token', async () => {
    const client = makeClient(pool);
    client.startAttempt(CHANNEL1_START);
    await client.flush();
    client.close();

    const { rows } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM seat_ledger.identity_usage_daily',
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row.attempts_count).toBe(1);
    expect(row.success_count).toBe(0);
    expect(row.failed_count).toBe(0);
    // status='started' 不计查询次数
    expect(row.query_count).toBe(0);
    expect(row.prompt_tokens).toBe('0');
    expect(row.total_tokens).toBe('0');
  });
});
