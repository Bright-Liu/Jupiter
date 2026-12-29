/**
 * 通道一台账事件与 LedgerSink 单元测试（Task 9 Step 1）。
 *
 * 断言口径来自 task-9-brief.md：
 * - 成功 draft → usage.query_count===1、status='success'、error_class=null、schema parse 通过；
 * - 失败 draft → status='failed'、error_class='upstream_status_429'；
 * - schema 拒绝多余键（往事件塞 prompt_text 后 parse 抛错）；
 * - LoggingLedgerSink 输出行 JSON.parse 后不含 prompt、Bearer、sk- 子串；
 * - 时间字段裁决：started_at 复用 receivedAt，window_reset_at 恒 null；
 * - cancelled 映射裁决：contracts 状态集合只有 success/failed，取消按 failed 记账。
 */
import { describe, expect, it } from 'vitest';

import { channel1LedgerEventSchema, type Channel1LedgerEvent } from '@jupiter/contracts';

import type { AttemptLedgerDraft } from '../../src/executor/assist-executor.js';
import { buildChannel1Event } from '../../src/ledger/attempt-event.js';
import { InMemoryLedgerSink, LoggingLedgerSink } from '../../src/ledger/sink.js';

/** 基准成功 draft；各用例按需覆盖字段。 */
function makeDraft(overrides: Partial<AttemptLedgerDraft> = {}): AttemptLedgerDraft {
  return {
    attemptId: 'att_123e4567-e89b-12d3-a456-426614174000',
    attemptNo: 1,
    status: 'success',
    errorClass: null,
    switchedIdentity: false,
    firstChunkMs: 120.5,
    totalMs: 300.25,
    upstreamDispatched: true,
    malformedCount: 0,
    lease: {
      identityId: 'assistant-svc-01',
      scope: 'proj-jupiter',
      internalSessionId: 'ge-session-abc',
    },
    ...overrides,
  };
}

/** 固定时刻输入，避免用例间时序漂移。 */
function makeInput(draft: AttemptLedgerDraft) {
  return {
    callerId: 'c1',
    correlationId: 'req_test-correlation-01',
    model: 'gemini-3-pro',
    draft,
    receivedAt: new Date('2026-12-22T08:00:00.000Z'),
    finishedAt: new Date('2026-12-22T08:00:01.000Z'),
  };
}

describe('buildChannel1Event', () => {
  it('成功 draft：query_count=1、status=success、error_class=null，事件通过 schema 校验', () => {
    const event = buildChannel1Event(makeInput(makeDraft()));

    expect(event.channel).toBe('channel1');
    expect(event.usage.query_count).toBe(1);
    expect(event.result.status).toBe('success');
    expect(event.result.error_class).toBeNull();
    // 组装函数内部已 parse 过；再 parse 一次确认产物可独立通过契约校验。
    expect(() => channel1LedgerEventSchema.parse(event)).not.toThrow();
  });

  it('失败 draft：status=failed、error_class=upstream_status_429', () => {
    const event = buildChannel1Event(
      makeInput(makeDraft({ status: 'failed', errorClass: 'upstream_status_429' })),
    );

    expect(event.result.status).toBe('failed');
    expect(event.result.error_class).toBe('upstream_status_429');
  });

  it('未触达上游的失败 draft（upstreamDispatched=false）：query_count 记 0', () => {
    // 2026-12-29 评审修复：凭证缺失/连接被拒等未发出上游请求的尝试不虚计查询次数。
    const event = buildChannel1Event(
      makeInput(makeDraft({
        status: 'failed',
        errorClass: 'credential_missing',
        upstreamDispatched: false,
      })),
    );

    expect(event.usage).toEqual({ query_count: 0 });
    expect(event.result.status).toBe('failed');
  });

  it('cancelled draft 映射为 failed、error_class 取 draft（取消路径为 null）', () => {
    const event = buildChannel1Event(makeInput(makeDraft({ status: 'cancelled' })));

    // 映射裁决：LEDGER_RESULT_STATUS_VALUES 不含 cancelled，取消的尝试按 failed 记账；
    // Task 8 取消路径 errorClass 记 null，此处原样保留。
    expect(event.result.status).toBe('failed');
    expect(event.result.error_class).toBeNull();
  });

  it('时间字段：received_at 与 finished_at 为入参时刻，started_at 复用 received_at，window_reset_at 恒 null', () => {
    const event = buildChannel1Event(makeInput(makeDraft()));

    expect(event.time.received_at).toBe('2026-12-22T08:00:00.000Z');
    expect(event.time.started_at).toBe('2026-12-22T08:00:00.000Z');
    expect(event.time.finished_at).toBe('2026-12-22T08:00:01.000Z');
    expect(event.time.window_reset_at).toBeNull();
  });

  it('seat 组：身份字段取自 draft.lease，pod 与 slot 恒 null', () => {
    const event = buildChannel1Event(makeInput(makeDraft()));

    expect(event.seat.identity_id).toBe('assistant-svc-01');
    expect(event.seat.scope).toBe('proj-jupiter');
    expect(event.seat.internal_session_id).toBe('ge-session-abc');
    expect(event.seat.pod).toBeNull();
    expect(event.seat.slot).toBeNull();
  });

  it('关联组：caller_id、correlation_id、attempt_id、model 逐字落入事件', () => {
    const event = buildChannel1Event(makeInput(makeDraft()));

    expect(event.correlation.caller_id).toBe('c1');
    expect(event.correlation.correlation_id).toBe('req_test-correlation-01');
    expect(event.correlation.attempt_id).toBe('att_123e4567-e89b-12d3-a456-426614174000');
    expect(event.correlation.model).toBe('gemini-3-pro');
  });

  it('first_chunk_ms 与 total_ms 直接取 draft 数值，switched_identity 与 attempt_no 原样透传', () => {
    const event = buildChannel1Event(
      makeInput(makeDraft({ switchedIdentity: true, attemptNo: 2 })),
    );

    expect(event.result.first_chunk_ms).toBe(120.5);
    expect(event.result.total_ms).toBe(300.25);
    expect(event.result.switched_identity).toBe(true);
    expect(event.result.attempt_no).toBe(2);
  });

  it('first_chunk_ms 为 null（未收到首分片）时字段保持 null', () => {
    const event = buildChannel1Event(makeInput(makeDraft({ firstChunkMs: null })));

    expect(event.result.first_chunk_ms).toBeNull();
  });

  it('schema 拒绝多余键：塞入 prompt_text 后 parse 抛错', () => {
    const event = buildChannel1Event(makeInput(makeDraft()));

    expect(() =>
      channel1LedgerEventSchema.parse({ ...event, prompt_text: 'should never be stored' }),
    ).toThrow();
  });
});

describe('InMemoryLedgerSink', () => {
  it('append 后事件进入 events 数组，顺序与写入一致', async () => {
    const sink = new InMemoryLedgerSink();
    const first: Channel1LedgerEvent = buildChannel1Event(makeInput(makeDraft()));
    const second: Channel1LedgerEvent = buildChannel1Event(
      makeInput(makeDraft({ attemptNo: 2, status: 'failed', errorClass: 'upstream_status_429' })),
    );

    await sink.append(first);
    await sink.append(second);

    expect(sink.events).toHaveLength(2);
    expect(sink.events[0]).toBe(first);
    expect(sink.events[1]).toBe(second);
  });
});

describe('LoggingLedgerSink', () => {
  it('每事件输出一行 JSON，解析后不含 prompt、Bearer、sk- 子串', async () => {
    const lines: string[] = [];
    const sink = new LoggingLedgerSink({ write: (line) => lines.push(line) });

    await sink.append(buildChannel1Event(makeInput(makeDraft())));

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    const text = JSON.stringify(parsed);
    expect(text).not.toContain('prompt');
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('sk-');
    // 原始行同步复核：序列化前后都不含敏感子串。
    expect(lines[0]).not.toContain('Bearer');
    expect(lines[0]).not.toContain('sk-');
    // 解析产物就是合法通道一事件。
    expect(() => channel1LedgerEventSchema.parse(parsed)).not.toThrow();
  });

  it('两次 append 输出两行，每行可独立解析', async () => {
    const lines: string[] = [];
    const sink = new LoggingLedgerSink({ write: (line) => lines.push(line) });

    await sink.append(buildChannel1Event(makeInput(makeDraft())));
    await sink.append(
      buildChannel1Event(makeInput(makeDraft({ attemptNo: 2, status: 'cancelled' }))),
    );

    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const parsed: unknown = JSON.parse(line);
      expect(parsed).toBeTypeOf('object');
    }
  });
});
