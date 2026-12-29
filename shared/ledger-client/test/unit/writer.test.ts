import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

import { ATTEMPT_ID_PATTERN, type LedgerEvent } from '@jupiter/contracts';

import { LedgerValidationError, type StartAttemptInput } from '../../src/events.js';
import {
  LedgerClient,
  buildEndInsert,
  type AffectedKey,
  type LedgerClientOptions,
} from '../../src/writer.js';

/**
 * LedgerClient 行为用例（tasks 2.2 后半：批量写入、退避与丢弃计数）。
 *
 * fake pool 不连真实库：connect() 交付一个可编程 client，query 记录 SQL 与
 * 参数；INSERT 类语句可按剩余次数编程失败，用于驱动退避与重试路径。
 * 定时行为全部走 vitest fake timers，退避等待用 advanceTimersByTimeAsync 推进。
 */

/** fake client.query 的返回形状（writer 只消费 rowCount，不读行数据）。 */
interface QueryResult {
  rows: unknown[];
  rowCount: number | null;
}

/** 记录一次 query 调用的 SQL 与参数。 */
interface RecordedQuery {
  sql: string;
  params?: unknown[];
}

/**
 * 可编程 fake pool。
 *
 * - insertFailuresRemaining > 0 时，INSERT 语句按剩余次数依次拒绝，
 *   BEGIN/COMMIT/ROLLBACK 永远成功：精确驱动「数据写入失败、事务回退」路径。
 * - queries 按调用顺序记录，供断言重试不丢行与语句形态（单条多 VALUES）。
 */
class FakeLedgerPool {
  readonly queries: RecordedQuery[] = [];
  insertFailuresRemaining = 0;
  connectCalls = 0;
  releasedClients = 0;

  async connect(): Promise<{
    query: (sql: string, params?: unknown[]) => Promise<QueryResult>;
    release: () => void;
  }> {
    this.connectCalls += 1;
    const pool = this;
    return {
      async query(sql: string, params?: unknown[]): Promise<QueryResult> {
        pool.queries.push({ sql, params });
        if (pool.insertFailuresRemaining > 0 && sql.trimStart().startsWith('INSERT')) {
          pool.insertFailuresRemaining -= 1;
          throw new Error('fake insert failure');
        }
        return { rows: [], rowCount: 1 };
      },
      release(): void {
        pool.releasedClients += 1;
      },
      // writeBatch 借出后会挂连接错误监听（防真实库场景 uncaught）；fake 无需行为。
      on(): void {},
    };
  }

  /** LedgerClient 构造时会挂 error 监听防未捕获异常；fake 无需行为。 */
  on(): void {}

  /** 统计 INSERT 语句条数。 */
  insertQueryCount(): number {
    return this.queries.filter((q) => q.sql.trimStart().startsWith('INSERT')).length;
  }
}

/** 合法 start 入参，与 events 单测同风格。 */
const START_INPUT: StartAttemptInput = {
  channel: 'channel2',
  caller_id: 'newapi-jiujiang',
  correlation_id: 'req_unitcase01',
  new_api_request_id: 'req_unitcase01',
  model: 'agy-gemini-4-carbon',
  identity_id: 'agy-pool-001',
  scope: 'sample-ge-project',
  pod: 'pod-1',
  slot: 0,
  internal_session_id: 'acp-sess-0001',
  switched_identity: false,
  attempt_no: 1,
  started_at: '2026-12-22T08:00:00Z',
  window_reset_at: null,
};

/** 合法 channel2 结束事件（attempt_id 与 START_INPUT 的产出对齐由用例自行接线）。 */
function channel2EndEvent(attemptId: string, attemptNo = 1) {
  return {
    channel: 'channel2',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: 'req_unitcase01',
      attempt_id: attemptId,
      new_api_request_id: 'req_unitcase01',
      model: 'agy-gemini-4-carbon',
    },
    seat: {
      identity_id: 'agy-pool-001',
      scope: 'sample-ge-project',
      pod: 'pod-1',
      slot: 0,
      internal_session_id: 'acp-sess-0001',
    },
    result: {
      status: 'success',
      error_class: null,
      switched_identity: false,
      attempt_no: attemptNo,
      first_chunk_ms: 420,
      total_ms: 5210,
    },
    time: {
      received_at: '2026-12-22T08:00:00Z',
      started_at: '2026-12-22T08:00:00Z',
      finished_at: '2026-12-22T08:00:05Z',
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
  };
}

/** 组装 client：fake pool + 注入用例选项，返回 client 供断言。 */
function makeClient(pool: FakeLedgerPool, options: LedgerClientOptions = {}): LedgerClient {
  return new LedgerClient(pool as unknown as Pool, options);
}

describe('LedgerClient.startAttempt', () => {
  it('用例 1：同步返回含 attempt_id 的 StartRecord，事件立即入队、不等 flush', () => {
    const pool = new FakeLedgerPool();
    const client = makeClient(pool);

    const record = client.startAttempt(START_INPUT);

    expect(record.attempt_id).toMatch(ATTEMPT_ID_PATTERN);
    expect(record.correlation_id).toBe('req_unitcase01');
    expect(record.received_at).toEqual(expect.any(String));
    // 未 flush 前事件已在队列中等待，fake pool 一条 SQL 都没跑过
    expect(pool.queries).toHaveLength(0);
    expect(client.getCounters()).toEqual({
      writeSuccess: 0,
      writeFailure: 0,
      writeDropped: 0,
      hungAttempts: 0,
    });
    client.close();
  });
});

describe('LedgerClient.completeAttempt', () => {
  it('用例 2：合法事件入队；非法事件抛 LedgerValidationError 且不进队列', async () => {
    const pool = new FakeLedgerPool();
    const client = makeClient(pool);

    const record = client.startAttempt(START_INPUT);
    client.completeAttempt(channel2EndEvent(record.attempt_id));

    // 非法事件：禁存字段追加被 strict 拒绝
    const broken = channel2EndEvent(record.attempt_id) as Record<string, unknown>;
    broken.employee_email = 'should-not-leak';
    expect(() => client.completeAttempt(broken)).toThrow(LedgerValidationError);

    // 非法事件不进队列：flush 只写出 start + 合法 end 两行
    await client.flush();
    expect(client.getCounters().writeSuccess).toBe(2);

    // 错误文本不含字段值
    let message = '';
    try {
      client.completeAttempt(broken);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('should-not-leak');
    client.close();
  });
});

describe('LedgerClient.flush 写入成功', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('用例 3：flush 成功后 writeSuccess 按批行数增加，事务内单条多 VALUES', async () => {
    const pool = new FakeLedgerPool();
    const client = makeClient(pool);

    const start = client.startAttempt(START_INPUT);
    client.completeAttempt(channel2EndEvent(start.attempt_id));
    await client.flush();

    const counters = client.getCounters();
    expect(counters.writeSuccess).toBe(2);
    expect(counters.writeFailure).toBe(0);

    // 单事务：BEGIN ... COMMIT，client 归还
    const statements = pool.queries.map((q) => q.sql);
    expect(statements[0]).toBe('BEGIN');
    expect(statements.at(-1)).toBe('COMMIT');
    expect(pool.releasedClients).toBe(1);

    // start 与 end 各一条 INSERT；缺省聚合注入再补 DELETE + INSERT...SELECT 重算
    const inserts = pool.queries.filter((q) => q.sql.trimStart().startsWith('INSERT'));
    expect(inserts).toHaveLength(3);
    const endInsert = inserts[1] as RecordedQuery;
    // 唯一仲裁键是 (correlation_id, attempt_no)：PostgreSQL 单条 INSERT 只允许
    // 一个 ON CONFLICT 子句，同 attempt_id 的重复投递也命中该约束（Ruling-10）。
    expect(endInsert.sql).toContain('ON CONFLICT (correlation_id, attempt_no) DO UPDATE');
    expect(endInsert.sql.match(/ON CONFLICT/g)).toHaveLength(1);
    expect(endInsert.params).toContain(start.attempt_id);
    // 缺省注入的重算语句：先 DELETE 分组行，再 INSERT...SELECT 进 weekly 表
    expect(pool.queries.some((q) => q.sql.startsWith('DELETE FROM identity_usage_weekly'))).toBe(true);
    expect(pool.queries.some((q) => q.sql.includes('INSERT INTO identity_usage_weekly'))).toBe(true);

    // 队列清空后再次 flush 是 no-op
    await client.flush();
    expect(pool.insertQueryCount()).toBe(3);
    client.close();
  });

  it('注入的 recomputeAggregates 在事务内、INSERT 之后 COMMIT 之前被调用', async () => {
    const pool = new FakeLedgerPool();
    const calls: Array<{ client: unknown; keys: AffectedKey[]; sqlCountAtCall: number }> = [];
    const client = makeClient(pool, {
      recomputeAggregates: async (runner, keys) => {
        calls.push({ client: runner, keys, sqlCountAtCall: pool.queries.length });
      },
    });

    const start = client.startAttempt(START_INPUT);
    client.completeAttempt(channel2EndEvent(start.attempt_id));
    await client.flush();

    expect(calls).toHaveLength(1);
    const call = calls[0] as { client: unknown; keys: AffectedKey[]; sqlCountAtCall: number };
    // runner 是事务内 client：writer 后续的 COMMIT 出现在调用之后
    expect(call.sqlCountAtCall).toBe(pool.queries.length - 1);
    expect(pool.queries.at(-1)?.sql).toBe('COMMIT');

    // key 按事件推导：channel2 → weekly
    expect(call.keys).toHaveLength(1);
    const key = call.keys[0] as AffectedKey;
    expect(key.identity_id).toBe('agy-pool-001');
    expect(key.model).toBe('agy-gemini-4-carbon');
    expect(key.ledger_kind).toBe('weekly');
    expect(Number.isNaN(Date.parse(key.window_start))).toBe(false);

    // 缺省注入 aggregate 真身：未显式注入时 flush 事务内出现重算语句
    const defaultPool = new FakeLedgerPool();
    const plainClient = makeClient(defaultPool);
    plainClient.startAttempt(START_INPUT);
    await expect(plainClient.flush()).resolves.toBeUndefined();
    expect(defaultPool.queries.some((q) => q.sql.startsWith('DELETE FROM identity_usage_weekly'))).toBe(true);
    expect(defaultPool.queries.some((q) => q.sql.includes('INSERT INTO identity_usage_weekly'))).toBe(true);
    plainClient.close();
    client.close();
  });
});

describe('buildEndInsert 同批 (correlation_id, attempt_no) 去重（评审修复：防 PG 21000 毒批）', () => {
  /** 最小合法 channel2 终态事件；overrides 便于构造同键不同值。 */
  const endEvent = (overrides: { correlationId: string; errorClass: string | null }): LedgerEvent => ({
    channel: 'channel2',
    correlation: {
      caller_id: 'caller-a',
      correlation_id: overrides.correlationId,
      model: 'gemini-4-carbon-medium',
    },
    seat: {
      identity_id: 'agy-a',
      scope: 'proj-x',
      pod: 'seat-agent-1',
      slot: 0,
      internal_session_id: 'sess-1',
    },
    result: {
      status: 'failed',
      error_class: overrides.errorClass,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: null,
      total_ms: 100,
    },
    time: {
      received_at: '2026-12-29T00:00:00.000Z',
      started_at: '2026-12-29T00:00:00.000Z',
      finished_at: '2026-12-29T00:00:01.000Z',
      window_reset_at: null,
    },
    usage: { status: 'missing', reason: 'upstream_error' },
  });

  it('同键重复 end 事件只保留最后一条：VALUES 组数=1，参数取后写入的值', () => {
    const first = endEvent({ correlationId: 'corr-dup-001', errorClass: 'upstream_error' });
    const last = endEvent({ correlationId: 'corr-dup-001', errorClass: 'rate_limit' });
    const { sql, params } = buildEndInsert([first, last]);
    // 单条多 VALUES 语句里每行一个括号组；去重后只剩一组（两个事件 → 一组）。
    expect(sql.match(/\(\$\d+(?:, \$\d+)*\)/g)).toHaveLength(1);
    // 保留最后一条：error_class 是第 13 列（0-based index 12），值取后写入的 rate_limit。
    expect(params[12]).toBe('rate_limit');
  });

  it('不同键的事件互不去重：两行各保留', () => {
    const a = endEvent({ correlationId: 'corr-aaa-001', errorClass: 'upstream_error' });
    const b = endEvent({ correlationId: 'corr-bbb-001', errorClass: null });
    const { sql } = buildEndInsert([a, b]);
    expect(sql.match(/\(\$\d+(?:, \$\d+)*\)/g)).toHaveLength(2);
  });
});

describe('LedgerClient.flush 失败重试', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('用例 4：pool 拒绝两次后成功——批次重试不丢行，writeFailure 增 2，writeSuccess 增 1', async () => {
    const pool = new FakeLedgerPool();
    pool.insertFailuresRemaining = 2;
    const errors: unknown[] = [];
    const client = makeClient(pool, {
      baseBackoffMs: 100,
      onError: (err) => errors.push(err),
    });

    const start = client.startAttempt(START_INPUT);
    const attemptId = start.attempt_id;

    // 第一次 flush：INSERT 被拒，批次放回队头，writeFailure 增 1
    await client.flush();
    expect(client.getCounters().writeFailure).toBe(1);
    expect(client.getCounters().writeSuccess).toBe(0);
    expect(errors).toHaveLength(1);

    // 退避 100ms（base * 2^0）后自动重试：第二次仍被拒
    await vi.advanceTimersByTimeAsync(100);
    expect(client.getCounters().writeFailure).toBe(2);

    // 再退避 200ms（base * 2^1）后第三次成功
    await vi.advanceTimersByTimeAsync(200);
    expect(client.getCounters().writeSuccess).toBe(1);
    expect(client.getCounters().writeFailure).toBe(2);
    expect(client.getCounters().writeDropped).toBe(0);

    // 三次尝试都是同一条 start 记录：批次不丢行、顺序不变。
    // INSERT 计数含缺省聚合注入的 INSERT...SELECT（成功轮多 1 条），
    // 参数断言只针对 attempts 表的写入语句。
    const inserts = pool.queries.filter((q) => q.sql.trimStart().startsWith('INSERT'));
    expect(inserts).toHaveLength(4);
    const attemptInserts = inserts.filter((q) => (q as RecordedQuery).sql.includes('INSERT INTO attempts'));
    expect(attemptInserts).toHaveLength(3);
    for (const insert of attemptInserts) {
      expect(insert.params).toContain(attemptId);
    }
    client.close();
  });

  it('退避按 base * 2^n 指数增长且上限 5s；start-only 批次超限时牺牲最旧 start', async () => {
    const pool = new FakeLedgerPool();
    // 持续失败：观察退避阶梯与超限丢弃路径
    pool.insertFailuresRemaining = Number.POSITIVE_INFINITY;
    const droppedKinds: Array<'start' | 'end'> = [];
    const client = makeClient(pool, {
      baseBackoffMs: 100,
      maxRetries: 5,
      onDropped: (kind) => droppedKinds.push(kind),
    });

    client.startAttempt(START_INPUT);
    await client.flush();

    // 失败 1→2 间隔 100ms，2→3 间隔 200ms，3→4 间隔 400ms，4→5 间隔 800ms
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(400);
    expect(client.getCounters().writeFailure).toBe(4);
    await vi.advanceTimersByTimeAsync(799);
    expect(client.getCounters().writeFailure).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.getCounters().writeFailure).toBe(5);
    // 5→6 间隔应为 1600ms；第 6 次失败超过 maxRetries=5：批内无 end，牺牲最旧 start
    await vi.advanceTimersByTimeAsync(1600);
    expect(client.getCounters().writeFailure).toBe(6);
    expect(droppedKinds).toEqual(['start']);
    expect(client.getCounters().writeDropped).toBe(1);
    client.close();
  });
});

describe('LedgerClient 队列溢出与丢弃', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('用例 5：溢出触发 onDropped("end")、writeDropped 增加、push 同步返回不抛错', () => {
    const pool = new FakeLedgerPool();
    const droppedKinds: Array<'start' | 'end'> = [];
    const client = makeClient(pool, {
      capacity: 4,
      onDropped: (kind) => droppedKinds.push(kind),
    });

    // 快速压入 20 个 end（无 start）：容量 4，其余 16 个按最旧 end 优先驱逐
    const startedAt = Date.now();
    for (let i = 0; i < 20; i += 1) {
      const event = channel2EndEvent(`att_123e4567-e89b-42d3-a456-${String(i).padStart(12, '0')}`, i + 1);
      expect(() => client.completeAttempt(event)).not.toThrow();
    }
    const elapsedMs = Date.now() - startedAt;

    expect(droppedKinds).toEqual(Array.from({ length: 16 }, () => 'end'));
    expect(client.getCounters().writeDropped).toBe(16);
    // 同步循环粗粒度护栏：入队永不阻塞（阈值放宽，慢 CI 不误报）
    expect(elapsedMs).toBeLessThan(5_000);
    client.close();
  });

  it('用例 6：超过 maxRetries 的失败批次按策略驱逐最旧 end 项并计 writeDropped，剩余项继续重试', async () => {
    const pool = new FakeLedgerPool();
    pool.insertFailuresRemaining = Number.POSITIVE_INFINITY;
    const droppedKinds: Array<'start' | 'end'> = [];
    const client = makeClient(pool, {
      baseBackoffMs: 10,
      maxRetries: 2,
      capacity: 8,
      onDropped: (kind) => droppedKinds.push(kind),
    });

    const first = client.startAttempt(START_INPUT);
    // 同一请求第 1、2 次尝试的 end 事件：end 组有 2 项
    client.completeAttempt(channel2EndEvent(first.attempt_id, 1));
    client.completeAttempt(channel2EndEvent(first.attempt_id, 2));

    // 手动 flush 失败（writeFailure=1），退避 10ms 重试又失败（=2）：仍在预算内不丢
    await client.flush();
    await vi.advanceTimersByTimeAsync(10);
    expect(client.getCounters().writeFailure).toBe(2);
    expect(client.getCounters().writeDropped).toBe(0);

    // 再退避 20ms 的第 3 次失败超过 maxRetries=2：本批最旧的 end 项被驱逐
    await vi.advanceTimersByTimeAsync(20);
    expect(client.getCounters().writeFailure).toBe(3);
    expect(droppedKinds).toEqual(['end']);
    expect(client.getCounters().writeDropped).toBe(1);

    // 数据库恢复后剩余批次（start + 较新的 end）在下一轮退避（重置后 10ms）落库
    pool.insertFailuresRemaining = 0;
    await vi.advanceTimersByTimeAsync(50);
    expect(client.getCounters().writeSuccess).toBe(2);
    expect(client.getCounters().writeDropped).toBe(1);
    expect(client.getCounters().writeFailure).toBe(3);
    client.close();
  });
});

describe('LedgerClient.close', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('close 停定时器、尽力 flush 一次（失败不抛）、保留计数', async () => {
    const pool = new FakeLedgerPool();
    pool.insertFailuresRemaining = Number.POSITIVE_INFINITY;
    const client = makeClient(pool, { baseBackoffMs: 10, flushIntervalMs: 50 });

    client.startAttempt(START_INPUT);
    // close 内部尽力 flush：INSERT 持续失败，flush 不抛、错误走 onError 计数
    await expect(client.close()).resolves.toBeUndefined();
    expect(client.getCounters().writeFailure).toBeGreaterThanOrEqual(1);
    expect(client.getCounters().writeSuccess).toBe(0);

    // 定时器已停：推进时间不再产生任何新查询
    const queryCount = pool.queries.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pool.queries).toHaveLength(queryCount);
    // 计数保留
    expect(client.getCounters().writeFailure).toBeGreaterThanOrEqual(1);
  });
});
