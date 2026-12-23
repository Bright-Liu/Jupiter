import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import type { Pool } from 'pg';

import type { StartAttemptInput } from '../../src/events.js';
import { LedgerClient } from '../../src/writer.js';
import { createLedgerPool } from '../../src/db.js';

/**
 * LedgerClient 真实 PostgreSQL 集成测试（tasks 2.2）。
 *
 * 前置：jupiter-ledger-postgres 在跑（services/seat-ledger/compose.yaml），
 * 且 seat_ledger schema 已迁移（services/seat-ledger `npm run migrate` 或其
 * 集成测试执行过）。本包不负责迁移（plan Task 5 既定分工）。
 * 故障注入用例会 docker stop/start 本测试专用容器，finally 里恢复运行。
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

function docker(args: string[]): void {
  execFileSync('docker', args, { stdio: 'ignore' });
}

const START_INPUT: StartAttemptInput = {
  channel: 'channel2',
  caller_id: 'newapi-jiujiang',
  correlation_id: 'req_integration01',
  new_api_request_id: 'req_integration01',
  model: 'agy-gemini-4-carbon',
  identity_id: 'agy-pool-001',
  scope: 'sample-ge-project',
  pod: 'pod-1',
  slot: 0,
  internal_session_id: 'acp-sess-int01',
  switched_identity: false,
  attempt_no: 1,
  started_at: '2026-12-22T09:00:00Z',
  window_reset_at: null,
};

function channel2EndEvent(attemptId: string, attemptNo = 1) {
  return {
    channel: 'channel2',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: 'req_integration01',
      attempt_id: attemptId,
      new_api_request_id: 'req_integration01',
      model: 'agy-gemini-4-carbon',
    },
    seat: {
      identity_id: 'agy-pool-001',
      scope: 'sample-ge-project',
      pod: 'pod-1',
      slot: 0,
      internal_session_id: 'acp-sess-int01',
    },
    result: {
      status: 'success',
      error_class: null,
      switched_identity: false,
      attempt_no: attemptNo,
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

describe('LedgerClient 端到端写入', () => {
  it('start + end 全链路：attempts 出现 status=success 行，字段与事件一致', async () => {
    const client = new LedgerClient(pool);
    const started = client.startAttempt(START_INPUT);
    client.completeAttempt(channel2EndEvent(started.attempt_id));
    await client.flush();

    const { rows } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM seat_ledger.attempts WHERE attempt_id = $1',
      [started.attempt_id],
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row.status).toBe('success');
    expect(row.correlation_id).toBe('req_integration01');
    expect(row.caller_id).toBe('newapi-jiujiang');
    expect(row.model).toBe('agy-gemini-4-carbon');
    expect(row.identity_id).toBe('agy-pool-001');
    expect(row.channel).toBe('channel2');
    expect(row.internal_session_id).toBe('acp-sess-int01');
    // bigint 列 pg 驱动以字符串返回
    expect(row.total_tokens).toBe('108');
    expect(row.prompt_tokens).toBe('64');
    expect(row.quotatype).toBe('gemini');
    expect(row.query_count).toBeNull();
    expect(row.first_chunk_ms).toBe(380);
    expect(row.total_ms).toBe(4321);
    expect(client.getCounters().writeSuccess).toBe(2);
    client.close();
  });

  it('同一 attempt_id 的结束事件重复 flush 不产生重复行', async () => {
    const client = new LedgerClient(pool);
    const started = client.startAttempt(START_INPUT);
    const end = channel2EndEvent(started.attempt_id);
    client.completeAttempt(end);
    await client.flush();
    client.completeAttempt(end);
    await client.flush();

    const { rows } = await pool.query('SELECT attempt_id FROM seat_ledger.attempts');
    expect(rows).toHaveLength(1);
    expect(client.getCounters().writeSuccess).toBe(3); // 行数计数：1 start + 2 次 end upsert
    client.close();
  });
});

describe('LedgerClient 数据库故障注入', () => {
  it('停库时连发 50 个事件全部同步返回，起库后队列余量恢复写入', async () => {
    const enqueuedAt = Date.now();
    try {
      docker(['stop', 'jupiter-ledger-postgres']);
      const client = new LedgerClient(pool, { baseBackoffMs: 50, maxRetries: 3, flushIntervalMs: 0 });
      for (let i = 0; i < 50; i += 1) {
        client.startAttempt({ ...START_INPUT, correlation_id: `req_stop_${String(i).padStart(2, '0')}`, attempt_no: i + 1 });
      }
      // 50 次入队是纯内存操作：必须远快于任何数据库超时，且永不阻塞。
      expect(Date.now() - enqueuedAt).toBeLessThan(5_000);
      // 停库状态下的 flush：失败被吞进计数，flush 本身不抛。
      await expect(client.flush()).resolves.toBeUndefined();
      expect(client.getCounters().writeFailure).toBeGreaterThanOrEqual(1);

      docker(['start', 'jupiter-ledger-postgres']);
      await waitForPostgres(pool);
      // 恢复后的落库由退避计时器与手动 flush 竞争完成。停库期间重试预算
      // 耗尽会牺牲 start（约 750ms 一轮、每轮 1 个），不是「极少数」——
      // 断言用精确不变量：落库数 + 丢弃数 = 50，对慢 CI 完全鲁棒。
      const deadline = Date.now() + 15_000;
      for (;;) {
        await client.flush();
        const { rows } = await pool.query('SELECT count(*)::int AS n FROM seat_ledger.attempts');
        const persisted = (rows[0] as { n: number }).n;
        const dropped = client.getCounters().writeDropped;
        if (persisted + dropped >= 50) break;
        if (Date.now() > deadline) {
          throw new Error(`recovery flush did not drain queue: attempts=${persisted} dropped=${dropped}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      client.close();
    } finally {
      docker(['start', 'jupiter-ledger-postgres']);
      await waitForPostgres(pool);
    }
  }, 120_000);
});

describe('LedgerClient 队列溢出（真实库）', () => {
  it('容量 4 压入 20 个 end：writeDropped=16，落库行数不超过 4', async () => {
    const dropped: Array<'start' | 'end'> = [];
    const client = new LedgerClient(pool, { capacity: 4, onDropped: (kind) => dropped.push(kind) });
    for (let i = 0; i < 20; i += 1) {
      client.completeAttempt(channel2EndEvent(`att_223e4567-e89b-42d3-a456-${String(i).padStart(12, '0')}`, i + 1));
    }
    expect(dropped).toHaveLength(16);
    expect(client.getCounters().writeDropped).toBe(16);
    await client.flush();
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM seat_ledger.attempts');
    expect((rows[0] as { n: number }).n).toBe(4);
    client.close();
  });
});

/** 等待 PostgreSQL 恢复接受连接（docker start 后几秒内）。 */
async function waitForPostgres(target: Pool, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await target.query('SELECT 1');
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}
