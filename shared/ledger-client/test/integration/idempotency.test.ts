import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import type { StartAttemptInput, StartRecord } from '../../src/events.js';
import { LedgerClient } from '../../src/writer.js';
import { createLedgerPool } from '../../src/db.js';

/**
 * 结束事件幂等 upsert 不变量固化（tasks 2.3）。
 *
 * 仲裁键是 (correlation_id, attempt_no)（Ruling-10：单条 INSERT 只允许一个
 * ON CONFLICT 子句，attempt_id 仅 PRIMARY KEY 兜底）。本文件把该裁定对应
 * 的行为固化成集成测试：重复投递不报错、不产生重复行、后到数据按列覆盖。
 * 实现已在 writer.ts 落地，这里全部用例预期一次 PASS；若有 FAIL 按回归诊断，
 * 禁止引入第二个 ON CONFLICT 子句。
 *
 * 前置：jupiter-ledger-postgres 在跑（services/seat-ledger/compose.yaml），
 * 且 seat_ledger schema 已迁移。本包不负责迁移。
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
  correlation_id: 'req_idem01',
  new_api_request_id: 'req_idem01',
  model: 'agy-gemini-4-carbon',
  identity_id: 'agy-pool-001',
  scope: 'sample-ge-project',
  pod: 'pod-1',
  slot: 0,
  internal_session_id: 'acp-sess-idem01',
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
      correlation_id: 'req_idem01',
      attempt_id: attemptId,
      new_api_request_id: 'req_idem01',
      model: 'agy-gemini-4-carbon',
    },
    seat: {
      identity_id: 'agy-pool-001',
      scope: 'sample-ge-project',
      pod: 'pod-1',
      slot: 0,
      internal_session_id: 'acp-sess-idem01',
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

describe('LedgerClient 幂等 upsert 不变量（单仲裁键）', () => {
  it('同一 attempt_id 的 end 重复投递：仍 1 行，改值后的 token 覆盖落库而非累加', async () => {
    const client = new LedgerClient(pool, { flushIntervalMs: 0 });
    const started = client.startAttempt({ ...START_INPUT, attempt_no: 1 });
    const end = channel2EndEvent(started.attempt_id);
    client.completeAttempt(end);
    await client.flush();

    // 第二次投递前改 token 值：若实现累加或另起新行，下面的断言都会失败。
    client.completeAttempt({
      ...end,
      usage: { ...end.usage, prompt_tokens: 640, total_tokens: 999 },
    });
    await expect(client.flush()).resolves.toBeUndefined();

    const { rows } = await pool.query(
      'SELECT attempt_id, prompt_tokens, total_tokens FROM seat_ledger.attempts',
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as { attempt_id: string; prompt_tokens: string; total_tokens: string };
    expect(row.attempt_id).toBe(started.attempt_id);
    // bigint 列 pg 驱动以字符串返回；值等于第二次投递的新值，证明是覆盖不是累加。
    expect(row.prompt_tokens).toBe('640');
    expect(row.total_tokens).toBe('999');
    client.close();
  });

  it('不同 attempt_id、同 (correlation_id, attempt_no) 的 end 先后投递：仍 1 行，attempt_id 保先到者', async () => {
    const client = new LedgerClient(pool, { flushIntervalMs: 0 });
    const firstId = 'att_00000000-0000-4000-8000-000000000001';
    const secondId = 'att_00000000-0000-4000-8000-000000000002';
    client.completeAttempt(channel2EndEvent(firstId, 2));
    await client.flush();
    // 第二个事件换 attempt_id 但仲裁键相同：合法结果只有被吸收进同一行。
    const second = channel2EndEvent(secondId, 2);
    client.completeAttempt({ ...second, result: { ...second.result, total_ms: 9000 } });
    await expect(client.flush()).resolves.toBeUndefined();

    const { rows } = await pool.query('SELECT attempt_id, total_ms FROM seat_ledger.attempts');
    expect(rows).toHaveLength(1);
    const row = rows[0] as { attempt_id: string; total_ms: number };
    // DO UPDATE 集不含 attempt_id，先到者保留（insert 不产生新行）。
    expect(row.attempt_id).toBe(firstId);
    // 可更新列被后到事件覆盖，证明走的是 DO UPDATE 分支而非静默跳过。
    expect(row.total_ms).toBe(9000);
    client.close();
  });

  it('start 同 attempt_id 重复投递：不报错，status 仍 started', async () => {
    const client = new LedgerClient(pool, { flushIntervalMs: 0 });
    const record = client.startAttempt({ ...START_INPUT, attempt_no: 1 });
    await client.flush();
    expect(client.getCounters().writeFailure).toBe(0);

    // startAttempt 每次生成新 attempt_id，公开 API 无法重放同一条 start 记录；
    // 生产中同 attempt_id 的重复投递等价于同一 StartRecord 再次入队，这里
    // 经队列注入等价复现（与 SDK 批重放路径同构）。
    (client as unknown as { enqueue: (item: { kind: 'start'; record: StartRecord }) => void }).enqueue({
      kind: 'start',
      record,
    });
    await client.flush();
    // 仲裁键被删时重复 INSERT 会报唯一冲突，被 flush 吞进 writeFailure 而行数断言照常通过：
    // 计数必须为 0。
    expect(client.getCounters().writeFailure).toBe(0);

    const { rows } = await pool.query('SELECT attempt_id, status FROM seat_ledger.attempts');
    expect(rows).toHaveLength(1);
    const row = rows[0] as { attempt_id: string; status: string };
    expect(row.attempt_id).toBe(record.attempt_id);
    expect(row.status).toBe('started');
    client.close();
  });

  it('不同 attempt_id、同 (correlation_id, attempt_no) 的 start 重复投递：仍 1 行，attempt_id 保先到者', async () => {
    const client = new LedgerClient(pool, { flushIntervalMs: 0 });
    const first = client.startAttempt({ ...START_INPUT, attempt_no: 1 });
    await client.flush();
    expect(client.getCounters().writeFailure).toBe(0);
    // 第二次投递带新 attempt_id、同仲裁键：DO NOTHING 保住先到 attempt_id。
    client.startAttempt({ ...START_INPUT, attempt_no: 1 });
    await client.flush();
    // 仲裁键被删时重复 INSERT 会报唯一冲突，被 flush 吞进 writeFailure 而行数断言照常通过：
    // 计数必须为 0。
    expect(client.getCounters().writeFailure).toBe(0);

    const { rows } = await pool.query('SELECT attempt_id, status FROM seat_ledger.attempts');
    expect(rows).toHaveLength(1);
    const row = rows[0] as { attempt_id: string; status: string };
    expect(row.attempt_id).toBe(first.attempt_id);
    expect(row.status).toBe('started');
    client.close();
  });

  it('换号：同 correlation_id 两条 end（attempt_no 1、2）落两行，switched_identity 各自正确', async () => {
    const client = new LedgerClient(pool, { flushIntervalMs: 0 });
    const switched = channel2EndEvent('att_00000000-0000-4000-8000-000000000002', 2);
    client.completeAttempt(channel2EndEvent('att_00000000-0000-4000-8000-000000000001', 1));
    client.completeAttempt({
      ...switched,
      seat: { ...switched.seat, identity_id: 'agy-pool-002' },
      result: { ...switched.result, switched_identity: true },
    });
    await expect(client.flush()).resolves.toBeUndefined();

    const { rows } = await pool.query(
      'SELECT attempt_id, attempt_no, switched_identity, identity_id FROM seat_ledger.attempts ORDER BY attempt_no',
    );
    expect(rows).toHaveLength(2);
    const [first, second] = rows as Array<{
      attempt_id: string;
      attempt_no: number;
      switched_identity: boolean;
      identity_id: string;
    }>;
    expect(first.attempt_no).toBe(1);
    expect(first.switched_identity).toBe(false);
    expect(second.attempt_no).toBe(2);
    expect(second.switched_identity).toBe(true);
    expect(second.identity_id).toBe('agy-pool-002');
    expect(first.attempt_id).not.toBe(second.attempt_id);
    client.close();
  });
});
