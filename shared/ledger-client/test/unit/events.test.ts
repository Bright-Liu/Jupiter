import { describe, expect, it } from 'vitest';

import {
  ATTEMPT_ID_PATTERN,
  FORBIDDEN_LEDGER_FIELDS,
} from '@jupiter/contracts';

import {
  LedgerValidationError,
  buildStartRecord,
  generateAttemptId,
  validateEndEvent,
  type StartAttemptInput,
} from '../../src/events.js';

/** 合法入参（不含 attempt_id 与 received_at，由模块生成/补默认值）。 */
const START_INPUT: StartAttemptInput = {
  channel: 'channel2',
  caller_id: 'newapi-jiujiang',
  correlation_id: 'req_abc12345',
  new_api_request_id: 'req_abc12345',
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

/** 每次返回新对象，避免用例间互相污染。 */
function channel2Event(withAttemptId: boolean = true) {
  return {
    channel: 'channel2',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: 'req_abc12345',
      ...(withAttemptId
        ? { attempt_id: 'att_123e4567-e89b-42d3-a456-426614174000' }
        : {}),
      new_api_request_id: 'req_abc12345',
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
      attempt_no: 1,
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

/** 通道一事件：correlation 不含 attempt_id（由 validateEndEvent 回填）。 */
function channel1Event() {
  return {
    channel: 'channel1',
    correlation: {
      caller_id: 'newapi-jiujiang',
      correlation_id: 'req_def67890',
      model: 'ge-assistant-query',
    },
    seat: {
      identity_id: 'assistant-pool-001',
      scope: 'sample-ge-project',
      pod: null,
      slot: null,
      internal_session_id: 'ge-sess-0001',
    },
    result: {
      status: 'failed',
      error_class: 'daily_quota_exhausted',
      switched_identity: true,
      attempt_no: 2,
      first_chunk_ms: null,
      total_ms: 320,
    },
    time: {
      received_at: '2026-12-22T09:00:00Z',
      started_at: null,
      finished_at: '2026-12-22T09:00:00Z',
      window_reset_at: '2026-12-23T08:00:00Z',
    },
    usage: {
      query_count: 1,
    },
  };
}

/** 捕获并断言抛出 LedgerValidationError，返回该错误供后续检查。 */
function catchLedgerValidationError(run: () => unknown): LedgerValidationError {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LedgerValidationError);
  return caught as LedgerValidationError;
}

describe('generateAttemptId', () => {
  it('生成 att_ 前缀的合法 attempt_id，两次调用互不相同', () => {
    const first = generateAttemptId();
    const second = generateAttemptId();
    expect(first).toMatch(ATTEMPT_ID_PATTERN);
    expect(second).toMatch(ATTEMPT_ID_PATTERN);
    expect(first).not.toBe(second);
  });
});

describe('buildStartRecord', () => {
  it('合法输入返回含 attempt_id 的 StartRecord，received_at 缺省补当前时间', () => {
    const record = buildStartRecord(START_INPUT);
    expect(record.attempt_id).toMatch(ATTEMPT_ID_PATTERN);
    expect(record.received_at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(record.received_at))).toBe(false);
    expect(record.correlation_id).toBe('req_abc12345');
  });

  it('非法 correlation_id 抛 LedgerValidationError，issues 只含字段路径', () => {
    const error = catchLedgerValidationError(() =>
      buildStartRecord({ ...START_INPUT, correlation_id: 'short' }),
    );
    expect(error.message).toBe('ledger event validation failed');
    expect(error.issues).toContain('correlation_id');
    expect(error.issues.join('|')).not.toContain('short');
  });

  it('非法 new_api_request_id 抛 LedgerValidationError', () => {
    const error = catchLedgerValidationError(() =>
      buildStartRecord({ ...START_INPUT, new_api_request_id: '' }),
    );
    expect(error.issues).toContain('new_api_request_id');
  });

  it('显式传 attempt_id 之外的未知键抛 LedgerValidationError', () => {
    const error = catchLedgerValidationError(() =>
      buildStartRecord({
        ...START_INPUT,
        unknown_field: 'x',
      } as unknown as StartAttemptInput),
    );
    expect(error.issues).toContain('unknown_field');
  });

  it('入参里的 attempt_id 显式传入即复用（complete-ledger-pipeline 2.5：start/finish 同 id）', () => {
    const callerHeld = 'att_123e4567-e89b-42d3-a456-426614174000';
    const record = buildStartRecord({
      ...START_INPUT,
      attempt_id: callerHeld,
    });
    expect(record.attempt_id).toBe(callerHeld);
  });

  it('缺省 attempt_id 仍由模块新生成（不传不复用的语义不变）', () => {
    const first = buildStartRecord(START_INPUT);
    const second = buildStartRecord(START_INPUT);
    expect(first.attempt_id).toMatch(ATTEMPT_ID_PATTERN);
    expect(second.attempt_id).toMatch(ATTEMPT_ID_PATTERN);
    expect(first.attempt_id).not.toBe(second.attempt_id);
  });
});

describe('validateEndEvent', () => {
  it('合法 channel2 事件（六 token 字段 + quotatype）通过且原样返回', () => {
    const event = channel2Event();
    const parsed = validateEndEvent(event);
    expect(parsed).toEqual(event);
    expect(parsed.channel).toBe('channel2');
    expect(parsed.usage.quotatype).toBe('gemini');
  });

  it('合法 channel1 事件（query_count: 1）通过', () => {
    const parsed = validateEndEvent(channel1Event());
    expect(parsed.channel).toBe('channel1');
    expect(parsed.usage).toEqual({ query_count: 1 });
  });

  it('usage.total_tokens 为负数时抛错，issues 含字段路径且不回显数值', () => {
    const broken = channel2Event();
    broken.usage.total_tokens = -5;
    const error = catchLedgerValidationError(() => validateEndEvent(broken));
    expect(error.message).toBe('ledger event validation failed');
    expect(error.issues).toContain('usage.total_tokens');
    expect(error.message).not.toContain('-5');
    expect(error.issues.join('|')).not.toContain('-5');
  });

  it.each(FORBIDDEN_LEDGER_FIELDS)(
    '禁存字段 %s 追加后被 strict 拒绝，错误文本不含键值',
    (field) => {
      const broken = { ...channel2Event(), [field]: 'should-not-store' };
      const error = catchLedgerValidationError(() => validateEndEvent(broken));
      expect(error.message).not.toContain('should-not-store');
      expect(error.issues.join('|')).not.toContain('should-not-store');
      // 字段路径（键名本身）允许出现在 issues 中，值绝不回显。
      expect(error.issues).toContain(field);
    },
  );

  it('缺 attempt_id 时回填合法 att_ 值', () => {
    const parsed = validateEndEvent(channel2Event(false));
    expect(parsed.correlation.attempt_id).toMatch(ATTEMPT_ID_PATTERN);
  });

  it('显式传入非法 attempt_id 被拒，且不回显该值', () => {
    const broken = channel2Event();
    broken.correlation.attempt_id = 'att_x';
    const error = catchLedgerValidationError(() => validateEndEvent(broken));
    expect(error.issues).toContain('correlation.attempt_id');
    expect(error.message).not.toContain('att_x');
    expect(error.issues.join('|')).not.toContain('att_x');
  });
});
