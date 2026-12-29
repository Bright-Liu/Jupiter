/**
 * 通道一台账生产端接线单测（complete-ledger-pipeline tasks 2.4）。
 *
 * 假 writer 捕获 appendEnd 事件，断言：
 * - 一次成功草稿产生且仅产生一条合法 channel1 事件（usage.query_count=1），
 *   关联字段（caller_id/correlation_id/model/attempt_id）逐字落入；
 * - 失败/取消映射：failed 状态、取消 error_class=null、上游错误类原样保留；
 * - 时间补齐：finishedAt≈当下、receivedAt 按 totalMs 回推；
 * - append 的异步失败在回调内 catch 并 warn，绝不逃逸进 executor；
 * - 降级路径（不注入 writer 且配置关闭）：真实 writer 空实现，onLedger 退化为
 *   纯关联日志，close 立即返回。
 */

import { describe, expect, it, vi } from 'vitest';

import type { AdapterConfig } from '../../src/config.js';
import type { AttemptLedgerEvent } from '../../src/executor/assist-executor.js';
import { createLedgerProducer, type LedgerWriterLike } from '../../src/ledger/producer.js';
import type { RequestLog } from '../../src/server/observability.js';

/** AdapterConfig 最小字面量（生产端接线只消费 ledger 三个字段）。 */
function makeConfig(overrides: Partial<AdapterConfig> = {}): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj',
    location: 'global',
    appId: 'engine',
    assistantId: 'assistant-svc',
    upstreamTimeoutMs: 300_000,
    maxRetries: 1,
    modelMap: {},
    bearerToken: null,
    databaseUrl: 'postgres://db/control-plane',
    redisUrl: 'redis://cache:6379',
    trustedProxyCidrs: [],
    dropUnsupportedParams: false,
    ledgerUrl: null,
    ledgerWriterToken: null,
    ledgerEnabled: true,
    httpConnectionTimeoutMs: 10_000,
    httpRequestTimeoutMs: 120_000,
    ...overrides,
  };
}

/** 假 writer：记录事件与 close 调用，可注入行为异常。 */
function makeFakeWriter(overrides: Partial<LedgerWriterLike> = {}) {
  const events: unknown[] = [];
  let closeCalls = 0;
  const counters = {
    writeSuccess: 0,
    writeFailure: 0,
    writeDropped: 0,
    writeDeadLetter: 0,
    writeRejected: 0,
    writeCloseRemaining: 0,
    retries: 0,
  };
  const writer: LedgerWriterLike = {
    appendEnd(event: unknown): boolean {
      events.push(event);
      return true;
    },
    close: async () => {
      closeCalls += 1;
    },
    // tasks 2.6 指标面：假件给零计数快照（指标模块单测另用真快照替身断言）。
    getCounters: () => ({ ...counters }),
    pending: 0,
    ...overrides,
  };
  return { writer, events, get closeCalls() { return closeCalls; } };
}

/** 记录 info 行的假日志出口。 */
function makeLog() {
  const lines: Array<{ obj: Record<string, unknown>; msg: string }> = [];
  const log: RequestLog = {
    info: (obj: object, msg: string) => {
      lines.push({ obj: obj as Record<string, unknown>, msg });
    },
  };
  return { log, lines };
}

/** 成功草稿（Task 8 执行编排产出的 AttemptLedgerEvent 形态）。 */
function makeDraft(overrides: Partial<AttemptLedgerEvent> = {}): AttemptLedgerEvent {
  return {
    attemptId: 'att_2249d9e1-4a11-4a5f-9e19-c98a3ab2d001',
    attemptNo: 1,
    status: 'success',
    errorClass: null,
    switchedIdentity: false,
    firstChunkMs: 120,
    totalMs: 1500,
    upstreamDispatched: true,
    malformedCount: 0,
    lease: {
      identityId: 'assistant-svc-01',
      scope: 'channel1:assistant-svc',
      internalSessionId: 'ge-session-abc',
    },
    callerId: 'newapi-jiujiang',
    model: 'gemini-3.8-flash',
    correlationId: 'req_producer-001',
    ...overrides,
  };
}

describe('createLedgerProducer onLedger 组装与上报', () => {
  it('成功草稿 → 恰好一条合法 channel1 事件，query_count=1，关联字段逐字落入', () => {
    const fake = makeFakeWriter();
    const { log, lines } = makeLog();
    const producer = createLedgerProducer(makeConfig(), log, { writer: fake.writer });

    producer.onLedger(makeDraft());

    expect(fake.events).toHaveLength(1);
    const event = fake.events[0] as Record<string, unknown>;
    expect(event.channel).toBe('channel1');
    const usage = event.usage as { query_count: number };
    expect(usage.query_count).toBe(1);
    const correlation = event.correlation as Record<string, unknown>;
    expect(correlation.caller_id).toBe('newapi-jiujiang');
    expect(correlation.correlation_id).toBe('req_producer-001');
    expect(correlation.attempt_id).toBe('att_2249d9e1-4a11-4a5f-9e19-c98a3ab2d001');
    expect(correlation.model).toBe('gemini-3.8-flash');
    // 保留一行脱敏关联日志
    expect(lines).toHaveLength(1);
    expect(lines[0]!.msg).toBe('attempt finished');
    expect(lines[0]!.obj.correlation_id).toBe('req_producer-001');
  });

  it('失败草稿：status=failed、error_class 原样保留；取消：error_class=null', () => {
    const fake = makeFakeWriter();
    const { log } = makeLog();
    const producer = createLedgerProducer(makeConfig(), log, { writer: fake.writer });

    producer.onLedger(makeDraft({ status: 'failed', errorClass: 'upstream_status_429' }));
    producer.onLedger(makeDraft({ status: 'cancelled' }));

    expect(fake.events).toHaveLength(2);
    const failed = fake.events[0] as { result: { status: string; error_class: string | null } };
    const cancelled = fake.events[1] as { result: { status: string; error_class: string | null } };
    expect(failed.result.status).toBe('failed');
    expect(failed.result.error_class).toBe('upstream_status_429');
    expect(cancelled.result.status).toBe('failed'); // contracts 状态集合无 cancelled
    expect(cancelled.result.error_class).toBeNull();
  });

  it('时间补齐：finishedAt≈当下，receivedAt 按 totalMs 回推', () => {
    const fake = makeFakeWriter();
    const { log } = makeLog();
    const producer = createLedgerProducer(makeConfig(), log, { writer: fake.writer });
    const before = Date.now();

    producer.onLedger(makeDraft({ totalMs: 1500 }));

    const time = (fake.events[0] as { time: { received_at: string; finished_at: string } }).time;
    const receivedAt = Date.parse(time.received_at);
    const finishedAt = Date.parse(time.finished_at);
    expect(finishedAt).toBeGreaterThanOrEqual(before);
    expect(finishedAt - receivedAt).toBeGreaterThanOrEqual(1500);
    expect(finishedAt - receivedAt).toBeLessThan(1500 + 50);
  });

  it('appendEnd 返回 false（坏记录死信）不抛错，关联日志照常', () => {
    const fake = makeFakeWriter({ appendEnd: () => false });
    const { log, lines } = makeLog();
    const producer = createLedgerProducer(makeConfig(), log, { writer: fake.writer });

    expect(() => producer.onLedger(makeDraft())).not.toThrow();
    expect(lines).toHaveLength(1);
  });

  it('appendEnd 抛错：回调内 catch 并 warn，不逃逸进 executor', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fake = makeFakeWriter({
        appendEnd: () => {
          throw new Error('writer exploded');
        },
      });
      const { log, lines } = makeLog();
      const producer = createLedgerProducer(makeConfig(), log, { writer: fake.writer });

      expect(() => producer.onLedger(makeDraft())).not.toThrow();
      // 关联日志已写（append 是 fire-and-forget），warn 捕获异步失败；
      // catch 分支在微任务里跑，先冲刷再断言
      await new Promise((resolve) => setImmediate(resolve));
      expect(lines).toHaveLength(1);
      const warnPayload = JSON.parse(warnSpy.mock.calls[0]![0] as string) as {
        msg: string;
        error: string;
      };
      expect(warnPayload.msg).toBe('ledger append failed');
      expect(warnPayload.error).toBe('writer exploded');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('malformed_count 进 attempt finished 日志；>0 时附一行 warning，=0 时无 warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fake = makeFakeWriter();
      const { log, lines } = makeLog();
      const producer = createLedgerProducer(makeConfig(), log, { writer: fake.writer });

      // 基线：无畸形事件，info 行带 malformed_count=0，无 warning。
      producer.onLedger(makeDraft());
      expect(lines[0]!.obj.malformed_count).toBe(0);
      expect(warnSpy).not.toHaveBeenCalled();

      // 畸形事件 >0：同一字段进 info 行，另出一行 warning（修死计数的可见性）。
      producer.onLedger(makeDraft({ malformedCount: 3 }));
      expect(lines[1]!.obj.malformed_count).toBe(3);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warnPayload = JSON.parse(warnSpy.mock.calls[0]![0] as string) as {
        msg: string;
        attempt_id: string;
        malformed_count: number;
      };
      expect(warnPayload.msg).toBe('upstream sse malformed events skipped');
      expect(warnPayload.attempt_id).toBe('att_2249d9e1-4a11-4a5f-9e19-c98a3ab2d001');
      expect(warnPayload.malformed_count).toBe(3);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('createLedgerProducer close 与降级路径', () => {
  it('close() 委托 writer.close()', async () => {
    const fake = makeFakeWriter();
    const { log } = makeLog();
    const producer = createLedgerProducer(makeConfig(), log, { writer: fake.writer });

    await producer.close();

    expect(fake.closeCalls).toBe(1);
  });

  it('降级路径（不注入 writer、配置关闭）：真实 writer 空实现，onLedger 只留日志', async () => {
    const { log, lines } = makeLog();
    const producer = createLedgerProducer(
      makeConfig({ ledgerUrl: null, ledgerWriterToken: null, ledgerEnabled: false }),
      log
    );

    producer.onLedger(makeDraft());

    // 空实现不产生任何可观测副作用，只有关联日志
    expect(lines).toHaveLength(1);
    await expect(producer.close()).resolves.toBeUndefined();
  });
});
