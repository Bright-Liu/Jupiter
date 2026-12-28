import { describe, expect, it } from 'vitest';

import {
  ATTEMPT_ID_PATTERN,
  channel3LedgerEventSchema,
  FORBIDDEN_LEDGER_FIELDS,
  PAYG_QUOTA_TYPE,
  type LedgerEvent,
} from '@jupiter/contracts';
import { generateAttemptId, LedgerValidationError, validateEndEvent } from '@jupiter/ledger-client';

import {
  buildPaygFallbackEvent,
  CONTRACT_LEDGER_USAGE_MISSING_REASONS,
  isPaygUsageMissingReason,
  PAYG_ERROR_CLASS_VALUES,
  PAYG_USAGE_MISSING_REASONS,
  PaygLedgerSink,
  type PaygFallbackEventInput,
} from '../../../src/payg/payg-ledger-sink.js';

/**
 * PAYG 台账事件 sink 单元测试（tasks 5.2）。
 *
 * 断言方式：全部产出事件经 contracts channel3LedgerEventSchema（或等价的
 * validateEndEvent，其内部就是 ledgerEventSchema 判别联合）逐条校验，
 * 字段值逐项断言；禁存字段用例证明 strict schema 拒收；错误用例复核
 * LedgerValidationError 不回显字段值的纪律（message 固定，issues 只含路径）。
 * 全程无网络、无 PG：写入端口用内存数组替身。
 */

/** 合法入参基座：按本模块输入接口构造，不含任何禁存字段。 */
function makeInput(overrides: Partial<PaygFallbackEventInput> = {}): PaygFallbackEventInput {
  return {
    callerId: 'caller-alpha',
    correlationId: 'req_payg-sink-test-0001',
    attemptId: generateAttemptId(),
    model: 'gemini-2.5-flash',
    provider: 'gemini-dev',
    projectRef: 'jupiter-payg-prod',
    credentialRef: 'secret:seat-router-secret/GEMINI_API_KEY',
    status: 'success',
    errorClass: null,
    receivedAt: '2026-12-28T00:00:00Z',
    startedAt: '2026-12-28T00:00:00.010Z',
    finishedAt: '2026-12-28T00:00:00.900Z',
    usage: {
      status: 'ok',
      tokens: {
        promptTokens: 120,
        candidatesTokens: 45,
        thoughtsTokens: 30,
        cachedTokens: 5,
        totalTokens: 200,
      },
    },
    ...overrides,
  };
}

/** 禁存字段的诱饵值：只用于验证被拒与不回显，绝不进入合法事件。 */
const POISON_VALUES: Record<string, unknown> = {
  prompt_text: '解释一下我们的生产数据库架构',
  new_api_token: 'sk-newapi-poison-token-value',
  employee_email: 'someone@example.com',
  employee_amount: 42,
};

describe('buildPaygFallbackEvent 成功事件（五 token）', () => {
  it('产出 channel3 合法事件且字段值逐项正确', () => {
    const event = buildPaygFallbackEvent(makeInput());

    // 产出恒合法的保证点：再次独立过 contracts strict schema。
    expect(channel3LedgerEventSchema.safeParse(event).success).toBe(true);

    expect(event.channel).toBe('channel3');
    expect(event.family).toBe('official-api');
    expect(event.fallback).toBe(true);

    expect(event.correlation.caller_id).toBe('caller-alpha');
    expect(event.correlation.correlation_id).toBe('req_payg-sink-test-0001');
    expect(event.correlation.attempt_id).toMatch(ATTEMPT_ID_PATTERN);
    expect(event.correlation.model).toBe('gemini-2.5-flash');

    expect(event.origin).toEqual({
      provider: 'gemini-dev',
      project_ref: 'jupiter-payg-prod',
      credential_ref: 'secret:seat-router-secret/GEMINI_API_KEY',
    });

    expect(event.result.status).toBe('success');
    expect(event.result.error_class).toBeNull();
    expect(event.result.switched_identity).toBe(false);
    expect(event.result.attempt_no).toBe(1);
    expect(event.result.first_chunk_ms).toBeNull();
    expect(event.result.total_ms).toBeNull();

    expect(event.time).toEqual({
      received_at: '2026-12-28T00:00:00Z',
      started_at: '2026-12-28T00:00:00.010Z',
      finished_at: '2026-12-28T00:00:00.900Z',
      window_reset_at: null,
    });

    expect(event.usage).toEqual({
      prompt_tokens: 120,
      candidates_tokens: 45,
      thoughts_tokens: 30,
      cached_tokens: 5,
      total_tokens: 200,
      quotatype: PAYG_QUOTA_TYPE,
    });
    expect(event.usage).not.toHaveProperty('status');
  });

  it('new_api_request_id 传入时进入 correlation 组，缺省时键不存在（strict 面干净）', () => {
    const withId = buildPaygFallbackEvent(makeInput({ newApiRequestId: 'newapi-req-42' }));
    expect(withId.correlation.new_api_request_id).toBe('newapi-req-42');

    const withoutId = buildPaygFallbackEvent(makeInput());
    expect('new_api_request_id' in withoutId.correlation).toBe(false);
  });

  it('流式成功变体：first_chunk_ms/total_ms 如实入账且过 schema', () => {
    const event = buildPaygFallbackEvent(
      makeInput({ firstChunkMs: 120, totalMs: 800, startedAt: null }),
    );
    expect(channel3LedgerEventSchema.safeParse(event).success).toBe(true);
    expect(event.result.first_chunk_ms).toBe(120);
    expect(event.result.total_ms).toBe(800);
    expect(event.result.attempt_no).toBe(1);
    expect(event.result.switched_identity).toBe(false);
  });
});

describe('buildPaygFallbackEvent 用量缺失语义（绝不写零值冒充）', () => {
  it('成功但缺 usageMetadata：missing + usage_unavailable，无任何 token 键', () => {
    const event = buildPaygFallbackEvent(
      makeInput({ usage: { status: 'missing', reason: 'usage_unavailable' } }),
    );
    expect(channel3LedgerEventSchema.safeParse(event).success).toBe(true);
    expect(event.usage).toEqual({ status: 'missing', reason: 'usage_unavailable' });

    // 零值冒充防线：缺失形态下不允许出现任何 token 计数键。
    expect(event.usage).not.toHaveProperty('prompt_tokens');
    expect(event.usage).not.toHaveProperty('candidates_tokens');
    expect(event.usage).not.toHaveProperty('thoughts_tokens');
    expect(event.usage).not.toHaveProperty('cached_tokens');
    expect(event.usage).not.toHaveProperty('total_tokens');
    expect(event.usage).not.toHaveProperty('quotatype');
  });

  it('成功 + 缺失 reason 非 usage_unavailable（如 timeout）被构造层拒绝', () => {
    const attempt = () =>
      buildPaygFallbackEvent(makeInput({ usage: { status: 'missing', reason: 'timeout' } }));
    expect(attempt).toThrow(LedgerValidationError);
    try {
      attempt();
    } catch (error) {
      expect((error as LedgerValidationError).issues).toEqual(['usage.reason']);
    }
  });
});

describe('buildPaygFallbackEvent 失败事件（脱敏分类 + 缺失用量）', () => {
  it('429 限流：error_class=provider_rate_limited，usage missing + upstream_error', () => {
    const event = buildPaygFallbackEvent(
      makeInput({
        status: 'failed',
        errorClass: 'provider_rate_limited',
        startedAt: null,
        usage: { status: 'missing', reason: 'upstream_error' },
      }),
    );
    expect(channel3LedgerEventSchema.safeParse(event).success).toBe(true);
    expect(event.result.status).toBe('failed');
    expect(event.result.error_class).toBe('provider_rate_limited');
    expect(event.result.switched_identity).toBe(false);
    expect(event.result.attempt_no).toBe(1);
    expect(event.usage).toEqual({ status: 'missing', reason: 'upstream_error' });
  });

  it('超时变体：reason=timeout，error_class=provider_timeout', () => {
    const event = buildPaygFallbackEvent(
      makeInput({
        status: 'failed',
        errorClass: 'provider_timeout',
        startedAt: null,
        usage: { status: 'missing', reason: 'timeout' },
      }),
    );
    expect(channel3LedgerEventSchema.safeParse(event).success).toBe(true);
    expect(event.usage).toEqual({ status: 'missing', reason: 'timeout' });
    expect(event.result.error_class).toBe('provider_timeout');
  });

  it('取消变体：reason=cancelled，error_class 可为 null（不可归类）', () => {
    const event = buildPaygFallbackEvent(
      makeInput({
        status: 'failed',
        errorClass: null,
        startedAt: null,
        usage: { status: 'missing', reason: 'cancelled' },
      }),
    );
    expect(channel3LedgerEventSchema.safeParse(event).success).toBe(true);
    expect(event.usage).toEqual({ status: 'missing', reason: 'cancelled' });
    expect(event.result.error_class).toBeNull();
  });

  it('失败事件带 token 计数被构造层拒绝（失败只有缺失形态）', () => {
    const attempt = () =>
      buildPaygFallbackEvent(
        makeInput({
          status: 'failed',
          errorClass: 'provider_error',
          usage: {
            status: 'ok',
            tokens: { promptTokens: 1, candidatesTokens: 1, thoughtsTokens: 1, cachedTokens: 1, totalTokens: 4 },
          },
        }),
      );
    expect(attempt).toThrow(LedgerValidationError);
    try {
      attempt();
    } catch (error) {
      expect((error as LedgerValidationError).issues).toEqual(['usage']);
    }
  });

  it('成功事件带非 null error_class 被构造层拒绝', () => {
    const attempt = () => buildPaygFallbackEvent(makeInput({ errorClass: 'provider_error' }));
    expect(attempt).toThrow(LedgerValidationError);
    try {
      attempt();
    } catch (error) {
      expect((error as LedgerValidationError).issues).toEqual(['result.error_class']);
    }
  });
});

describe('origin 组构造期防线', () => {
  it('project_ref 纯数字（GCP 项目号）被构造层拒绝', () => {
    const attempt = () => buildPaygFallbackEvent(makeInput({ projectRef: '1234567890123' }));
    expect(attempt).toThrow(LedgerValidationError);
    try {
      attempt();
    } catch (error) {
      expect((error as LedgerValidationError).issues).toEqual(['origin.project_ref']);
    }
  });

  it('credential_ref 非 secret: 前缀被拒绝（凭据值形态 AIza 不可能带此前缀）', () => {
    const attempt = () =>
      buildPaygFallbackEvent(makeInput({ credentialRef: 'AIzaSyD-1234567890abcdefghijklmnopqrstuv' }));
    expect(attempt).toThrow(LedgerValidationError);
    try {
      attempt();
    } catch (error) {
      expect((error as LedgerValidationError).issues).toEqual(['origin.credential_ref']);
    }
  });

  it('credential_ref 带 secret: 前缀但内嵌凭据值形态（AIza/ya29.）被形状校验拒绝', () => {
    const aiza = () =>
      buildPaygFallbackEvent(
        makeInput({ credentialRef: 'secret:leaked/AIzaSyD-1234567890abcdefghijklmnopqrstuv' }),
      );
    expect(aiza).toThrow(LedgerValidationError);

    const ya29 = () =>
      buildPaygFallbackEvent(makeInput({ credentialRef: 'secret:leaked/ya29.a0ARrdaM-EXAMPLE' }));
    expect(ya29).toThrow(LedgerValidationError);
  });

  it('纯数字 project_ref 绕过构造层也会被契约 schema 的 refine 兜底拒绝', () => {
    const event = buildPaygFallbackEvent(makeInput());
    const poisoned = {
      ...event,
      origin: { ...event.origin, project_ref: '987654321' },
    };
    expect(() => validateEndEvent(poisoned)).toThrow(LedgerValidationError);
  });
});

describe('禁存字段防线（strict schema 兜底）', () => {
  it('四类禁存键混入事件对象被 validateEndEvent 拒绝，issues 只含键名路径', () => {
    const event = buildPaygFallbackEvent(makeInput());
    const poisoned: Record<string, unknown> = { ...event, ...POISON_VALUES };

    let caught: unknown;
    try {
      validateEndEvent(poisoned);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LedgerValidationError);
    const issues = (caught as LedgerValidationError).issues;
    for (const field of FORBIDDEN_LEDGER_FIELDS) {
      expect(issues).toContain(field);
    }
  });

  it('禁存字段值绝不回显：错误 message 固定且不含诱饵值', () => {
    const event = buildPaygFallbackEvent(makeInput());
    const poisoned: Record<string, unknown> = { ...event, ...POISON_VALUES };

    let caught: unknown;
    try {
      validateEndEvent(poisoned);
    } catch (error) {
      caught = error;
    }
    const validationError = caught as LedgerValidationError;
    expect(validationError.message).toBe('ledger event validation failed');
    for (const value of Object.values(POISON_VALUES)) {
      expect(validationError.message).not.toContain(String(value));
      expect(validationError.issues.join('|')).not.toContain(String(value));
    }
  });

  it('输出事件永不携带禁存键（输入对象混入多余键也不透传）', () => {
    // TS 类型面没有禁存字段；用 as 模拟 JS 调用方绕过类型混入多余键。
    const dirtyInput = {
      ...makeInput(),
      prompt_text: POISON_VALUES.prompt_text,
      employee_email: POISON_VALUES.employee_email,
    } as unknown as PaygFallbackEventInput;

    const event = buildPaygFallbackEvent(dirtyInput);
    for (const field of FORBIDDEN_LEDGER_FIELDS) {
      expect(event).not.toHaveProperty(field);
    }
    expect(JSON.stringify(event)).not.toContain('解释一下');
    expect(JSON.stringify(event)).not.toContain('someone@example.com');
  });
});

describe('attempt_id 纪律（design 5.3）', () => {
  it('att_<uuid>-payg 派生后缀不符合 ATTEMPT_ID_PATTERN，被 schema 拒绝', () => {
    const derived = `${generateAttemptId()}-payg`;
    expect(ATTEMPT_ID_PATTERN.test(derived)).toBe(false);

    const attempt = () => buildPaygFallbackEvent(makeInput({ attemptId: derived }));
    expect(attempt).toThrow(LedgerValidationError);
  });

  it('新生成的 att_<uuid> 合法且原样进入事件', () => {
    const attemptId = generateAttemptId();
    const event = buildPaygFallbackEvent(makeInput({ attemptId }));
    expect(event.correlation.attempt_id).toBe(attemptId);
  });
});

describe('LedgerValidationError 纪律复核', () => {
  it('构造期与 schema 期错误 message 均固定，不含字段值', () => {
    const constructionError = (() => {
      try {
        buildPaygFallbackEvent(makeInput({ projectRef: '42' }));
      } catch (error) {
        return error as LedgerValidationError;
      }
      throw new Error('expected throw');
    })();

    expect(constructionError.message).toBe('ledger event validation failed');
    expect(constructionError.name).toBe('LedgerValidationError');
    expect(constructionError.issues).toEqual(['origin.project_ref']);
  });

  it('PAYG 缺失 reason 词表是契约全集的真子集（intermediate_suppressed 属通道二）', () => {
    for (const reason of PAYG_USAGE_MISSING_REASONS) {
      expect(isPaygUsageMissingReason(reason)).toBe(true);
      expect(CONTRACT_LEDGER_USAGE_MISSING_REASONS).toContain(reason);
    }
    expect(isPaygUsageMissingReason('intermediate_suppressed')).toBe(false);
    expect(PAYG_USAGE_MISSING_REASONS).not.toContain('intermediate_suppressed');
  });

  it('error_class 词表有界且含 429/超时分类，不含自由文本通道', () => {
    expect(PAYG_ERROR_CLASS_VALUES).toContain('provider_rate_limited');
    expect(PAYG_ERROR_CLASS_VALUES).toContain('provider_timeout');
    expect(PAYG_ERROR_CLASS_VALUES).toContain('provider_auth_error');
    expect(PAYG_ERROR_CLASS_VALUES).toContain('provider_error');
    expect(PAYG_ERROR_CLASS_VALUES).toContain('invalid_request');
    expect(PAYG_ERROR_CLASS_VALUES).toHaveLength(5);
  });
});

describe('PaygLedgerSink 写入端口', () => {
  it('record 构造校验后转交端口，返回与转交的是同一条已校验事件', async () => {
    const written: LedgerEvent[] = [];
    const sink = new PaygLedgerSink(async (event) => {
      written.push(event);
    });

    const returned = await sink.record(makeInput());

    expect(written).toHaveLength(1);
    expect(written[0]).toBe(returned);
    expect(channel3LedgerEventSchema.safeParse(returned).success).toBe(true);
    expect(returned.usage).toMatchObject({ quotatype: PAYG_QUOTA_TYPE });
  });

  it('构造非法（纯数字 project_ref）在进端口前抛出，端口零调用', async () => {
    const written: LedgerEvent[] = [];
    const sink = new PaygLedgerSink(async (event) => {
      written.push(event);
    });

    await expect(
      sink.record(makeInput({ projectRef: '1234567890123' })),
    ).rejects.toBeInstanceOf(LedgerValidationError);
    expect(written).toHaveLength(0);
  });

  it('端口转交失败原样上抛，由调用方（编排器）按日志处置', async () => {
    const sink = new PaygLedgerSink(async () => {
      throw new Error('writer down');
    });
    await expect(sink.record(makeInput())).rejects.toThrow('writer down');
  });
});
