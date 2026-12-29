import { describe, expect, it } from 'vitest';

import {
  FORBIDDEN_LEDGER_FIELDS,
  channel1LedgerEventSchema,
  channel2LedgerEventSchema,
  ledgerEventSchema,
} from '../src/ledger-event.js';

const CHANNEL2_EVENT = {
  channel: 'channel2',
  correlation: {
    caller_id: 'newapi-jiujiang',
    correlation_id: 'req_abc12345',
    attempt_id: 'att_123e4567-e89b-42d3-a456-426614174000',
    new_api_request_id: 'req_abc12345',
    model: 'agy-gemini-4-carbon',
  },
  seat: {
    identity_id: 'agy-pool-001',
    scope: 'min-test-0716',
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
} as const;

const CHANNEL1_EVENT = {
  channel: 'channel1',
  correlation: {
    caller_id: 'newapi-jiujiang',
    correlation_id: 'req_def67890',
    model: 'ge-assistant-query',
  },
  seat: {
    identity_id: 'assistant-pool-001',
    scope: 'min-test-0716',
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
} as const;

describe('通道二台账事件', () => {
  it('六 token 字段加 quotatype 完整解析', () => {
    const parsed = channel2LedgerEventSchema.parse(CHANNEL2_EVENT);
    expect(parsed.usage.total_tokens).toBe(180);
    expect(parsed.usage.quotatype).toBe('gemini');
  });

  it('token 字段缺失被拒绝', () => {
    const { usage, ...rest } = CHANNEL2_EVENT;
    const broken = {
      ...rest,
      usage: { ...usage, thoughts_tokens: undefined },
    };
    expect(channel2LedgerEventSchema.safeParse(broken).success).toBe(false);
  });
});

describe('通道一台账事件', () => {
  it('按次计数形态可构造，无 token 数值，slot 与 pod 为 null', () => {
    const parsed = channel1LedgerEventSchema.parse(CHANNEL1_EVENT);
    expect(parsed.usage).toEqual({ query_count: 1 });
    expect(parsed.seat.slot).toBeNull();
    expect(parsed.seat.pod).toBeNull();
  });

  it('通道一事件携带 token 数值被拒绝', () => {
    const broken = {
      ...CHANNEL1_EVENT,
      usage: { query_count: 1, prompt_tokens: 10 },
    };
    expect(channel1LedgerEventSchema.safeParse(broken).success).toBe(false);
  });

  it('query_count=0（未触达上游的尝试）合法，query_count=2 被拒绝', () => {
    // 2026-12-29 评审修复：通道一用量从恒 1 放宽为 0|1，0=未发出上游请求的失败。
    const parsed = channel1LedgerEventSchema.parse({ ...CHANNEL1_EVENT, usage: { query_count: 0 } });
    expect(parsed.usage).toEqual({ query_count: 0 });
    const broken = { ...CHANNEL1_EVENT, usage: { query_count: 2 } };
    expect(channel1LedgerEventSchema.safeParse(broken).success).toBe(false);
  });
});

describe('统一 schema 与禁存字段', () => {
  it('discriminatedUnion 接受两种通道事件', () => {
    expect(ledgerEventSchema.parse(CHANNEL2_EVENT).channel).toBe('channel2');
    expect(ledgerEventSchema.parse(CHANNEL1_EVENT).channel).toBe('channel1');
  });

  it.each(FORBIDDEN_LEDGER_FIELDS)('禁存字段 %s 被拒绝', (field) => {
    const broken = { ...CHANNEL2_EVENT, [field]: 'should-not-store' };
    expect(ledgerEventSchema.safeParse(broken).success).toBe(false);
  });

  it('未知键一律拒绝，非法关联 ID 被拒绝', () => {
    expect(
      ledgerEventSchema.safeParse({
        ...CHANNEL2_EVENT,
        correlation: { ...CHANNEL2_EVENT.correlation, internal_notes: 'x' },
      }).success,
    ).toBe(false);
    expect(
      ledgerEventSchema.safeParse({
        ...CHANNEL2_EVENT,
        correlation: { ...CHANNEL2_EVENT.correlation, correlation_id: 'short' },
      }).success,
    ).toBe(false);
  });

  it('未知 channel 值被拒绝', () => {
    expect(
      ledgerEventSchema.safeParse({ ...CHANNEL2_EVENT, channel: 'channel3' }).success,
    ).toBe(false);
  });
});

describe('modality_counts（add-multimodal-image-input design D7）', () => {
  const COUNTS = {
    images: 2,
    image_format_buckets: { png: 2 },
    image_size_buckets: { lt_100k: 2 },
  };

  it('带 modality_counts 的事件通过', () => {
    const withCounts = {
      ...CHANNEL2_EVENT,
      result: { ...CHANNEL2_EVENT.result, modality_counts: COUNTS },
    };
    const parsed = channel2LedgerEventSchema.parse(withCounts);
    expect(parsed.result.modality_counts).toEqual(COUNTS);
  });

  it('缺省 modality_counts 的事件照常通过（旧事件兼容）', () => {
    const parsed = channel2LedgerEventSchema.parse(CHANNEL2_EVENT);
    expect(parsed.result.modality_counts).toBeUndefined();
    expect(channel1LedgerEventSchema.parse(CHANNEL1_EVENT).result.modality_counts).toBeUndefined();
  });

  it.each(['image_base64', 'url', 'host'])('modality_counts 未知键 %s 被 strict 拒绝', (key) => {
    const broken = {
      ...CHANNEL2_EVENT,
      result: { ...CHANNEL2_EVENT.result, modality_counts: { ...COUNTS, [key]: 'leak' } },
    };
    expect(channel2LedgerEventSchema.safeParse(broken).success).toBe(false);
  });

  it('modality_counts 非法桶名与负数被拒绝', () => {
    const badBucket = {
      ...CHANNEL2_EVENT,
      result: {
        ...CHANNEL2_EVENT.result,
        modality_counts: { images: 1, image_format_buckets: { bmp: 1 }, image_size_buckets: {} },
      },
    };
    expect(channel2LedgerEventSchema.safeParse(badBucket).success).toBe(false);
    const negative = {
      ...CHANNEL2_EVENT,
      result: { ...CHANNEL2_EVENT.result, modality_counts: { ...COUNTS, images: -1 } },
    };
    expect(channel2LedgerEventSchema.safeParse(negative).success).toBe(false);
  });
});
