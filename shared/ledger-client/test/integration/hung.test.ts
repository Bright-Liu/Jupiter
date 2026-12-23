import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import type { StartAttemptInput } from '../../src/events.js';
import { LedgerClient } from '../../src/writer.js';
import { HungScanner, scanHungAttempts } from '../../src/hung.js';
import { createLedgerPool } from '../../src/db.js';

/**
 * 悬挂尝试扫描真实 PostgreSQL 集成测试（tasks 2.4）。
 *
 * 前置与 writer.test.ts 相同：jupiter-ledger-postgres 在跑且 schema 已迁移。
 * 规格红线：扫描只读、绝不改 attempts.status；真实结果由后到的 end 事件
 * upsert 吸收。start 行的 received_at 回拨允许直改库（UPDATE received_at）。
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

const START_INPUT: StartAttemptInput = {
  channel: 'channel2',
  caller_id: 'newapi-jiujiang',
  correlation_id: 'req_hung_base00',
  new_api_request_id: 'req_hung_base00',
  model: 'agy-gemini-4-carbon',
  identity_id: 'agy-pool-001',
  scope: 'sample-ge-project',
  pod: 'pod-1',
  slot: 0,
  internal_session_id: 'acp-sess-hung01',
  switched_identity: false,
  attempt_no: 1,
  started_at: '2026-12-22T09:00:00Z',
  window_reset_at: null,
};

function channel2EndEvent(attemptId: string, correlationId: string) {
  return {
    channel: 'channel2',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: correlationId,
      attempt_id: attemptId,
      new_api_request_id: correlationId,
      model: 'agy-gemini-4-carbon',
    },
    seat: {
      identity_id: 'agy-pool-001',
      scope: 'sample-ge-project',
      pod: 'pod-1',
      slot: 0,
      internal_session_id: 'acp-sess-hung01',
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
      prompt_tokens: 64,
      candidates_tokens: 32,
      thoughts_tokens: 8,
      cached_tokens: 4,
      total_tokens: 108,
      quotatype: 'gemini',
    },
  };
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

/** 写一条 start 行（status=started，received_at 为当前时间），返回 attempt_id。 */
async function writeStartRow(overrides: Partial<StartAttemptInput> = {}): Promise<string> {
  const client = new LedgerClient(pool, { flushIntervalMs: 0 });
  const record = client.startAttempt({ ...START_INPUT, ...overrides });
  await client.flush();
  await client.close();
  return record.attempt_id;
}

/** 测试回拨 received_at：直改库（规格允许），按分钟数回拨。 */
async function rewindReceivedAt(attemptId: string, minutes: number): Promise<void> {
  await pool.query(
    'UPDATE seat_ledger.attempts SET received_at = received_at - ($1 * interval \'1 minute\') WHERE attempt_id = $2',
    [minutes, attemptId],
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met: ${label}`);
    await sleep(25);
  }
}

describe('scanHungAttempts（真实库）', () => {
  it('超时的 start 行被扫描返回，且 status 仍为 started（只读语义）', async () => {
    const attemptId = await writeStartRow({ correlation_id: 'req_hung_case01' });
    await rewindReceivedAt(attemptId, 10);

    const hung = await scanHungAttempts(pool, { hungTimeoutMs: 60_000 });

    expect(hung).toHaveLength(1);
    const row = hung[0] as NonNullable<Awaited<ReturnType<typeof scanHungAttempts>>>[number];
    expect(row.attempt_id).toBe(attemptId);
    expect(row.correlation_id).toBe('req_hung_case01');
    expect(row.caller_id).toBe('newapi-jiujiang');
    expect(row.identity_id).toBe('agy-pool-001');
    expect(row.channel).toBe('channel2');
    expect(row.received_at).toBeInstanceOf(Date);
    // 规格红线：扫描不改 status，不伪造成功结果。
    const { rows } = await pool.query('SELECT status FROM seat_ledger.attempts WHERE attempt_id = $1', [attemptId]);
    expect((rows[0] as { status: string }).status).toBe('started');
  });

  it('已正常收尾（status=success）的行不出现在扫描结果', async () => {
    const client = new LedgerClient(pool, { flushIntervalMs: 0 });
    const started = client.startAttempt({ ...START_INPUT, correlation_id: 'req_hung_case02' });
    client.completeAttempt(channel2EndEvent(started.attempt_id, 'req_hung_case02'));
    await client.flush();
    await client.close();
    await rewindReceivedAt(started.attempt_id, 10);

    const hung = await scanHungAttempts(pool, { hungTimeoutMs: 60_000 });

    expect(hung).toHaveLength(0);
  });

  it('未超时（received_at 为当前时间）的 start 不返回', async () => {
    await writeStartRow({ correlation_id: 'req_hung_case03' });

    const hung = await scanHungAttempts(pool, { hungTimeoutMs: 60_000 });

    expect(hung).toHaveLength(0);
  });

  it('limit 生效：两条悬挂只返回 received_at 更早的一条', async () => {
    const older = await writeStartRow({ correlation_id: 'req_hung_case04a' });
    const newer = await writeStartRow({ correlation_id: 'req_hung_case04b' });
    await rewindReceivedAt(older, 20);
    await rewindReceivedAt(newer, 10);

    const hung = await scanHungAttempts(pool, { hungTimeoutMs: 60_000, limit: 1 });

    expect(hung).toHaveLength(1);
    expect(hung[0]?.attempt_id).toBe(older);
  });
});

describe('HungScanner（真实库）', () => {
  it('每轮把当次悬挂数交给 onScan（快照语义，不累计）', async () => {
    // 第一轮前：只有 1 条悬挂。
    const first = await writeStartRow({ correlation_id: 'req_hung_case05a' });
    await rewindReceivedAt(first, 10);

    const batches: number[] = [];
    const scanner = new HungScanner(pool, {
      hungTimeoutMs: 60_000,
      intervalMs: 50,
      onScan: (hung) => {
        batches.push(hung.length);
      },
    });
    scanner.start();
    try {
      await waitFor(() => batches.length >= 1, '第一轮扫描');
      // 第二轮前：再加 1 条悬挂。悬挂行就绪前触发的中间 tick 只会多出
      // 一轮「当次 1 条」的扫描，所以等「最近一轮为 2」而不是等轮次数，
      // 断言也与索引位置解耦（用 at(-1)）。
      const second = await writeStartRow({ correlation_id: 'req_hung_case05b' });
      await rewindReceivedAt(second, 10);
      await waitFor(() => batches.at(-1) === 2, '最近一轮扫描到 2 条悬挂');
      const observedRounds = batches.length;
      scanner.stop();
      await sleep(150);
      // stop 后不再有新一轮扫描。
      expect(batches.length).toBe(observedRounds);
      expect(batches[0]).toBe(1);
      expect(batches.at(-1)).toBe(2);
    } finally {
      scanner.stop();
    }
  });
});
