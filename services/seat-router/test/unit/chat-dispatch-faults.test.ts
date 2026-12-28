import { describe, expect, it } from 'vitest';

import {
  createUpstreamFaultDisposition,
  type FaultDispositionHandler,
} from '../../src/routes/chat-dispatch.js';
import type { ClassificationRules } from '../../src/scheduling/upstream-error-classifier.js';
import type { SchedulingPolicyRecord } from '../../src/scheduling/policy-repository.js';

/**
 * 上游故障处置装配单测（add-seat-dispatch tasks.md 2.2）：分类 → 处置映射、
 * 5xx 红线、策略规则来源与默认表兜底。stub handler/policy 驱动，不依赖 PG。
 */

/** 记录调用序列的处置器桩。 */
class RecordingFaultHandler implements FaultDispositionHandler {
  readonly calls429: Array<{ identityId: string; classification: string; correlationId?: string }> = [];
  readonly calls403: Array<{ identityId: string; classification: string; correlationId?: string; model?: string }> = [];

  async handle429(
    identityId: string,
    classification: 'quota_429' | 'rate_limit_429' | 'unknown',
    ctx?: { correlationId?: string }
  ): Promise<'exhausted' | 'rate_limited' | 'recorded'> {
    this.calls429.push({ identityId, classification, correlationId: ctx?.correlationId });
    return 'recorded';
  }

  async handle403(
    identityId: string,
    classification: 'tos_403' | 'auth_403' | 'model_deny_403' | 'human_verification_403' | 'server_5xx',
    ctx?: { correlationId?: string; model?: string }
  ): Promise<'frozen_channel' | 'auth_pending' | 'auth_isolated' | 'model_blocked' | 'hv_isolated' | 'pool_breaked' | 'ignored'> {
    this.calls403.push({ identityId, classification, correlationId: ctx?.correlationId, model: ctx?.model });
    return 'ignored';
  }
}

/** 策略仓库桩：按注入值返回 classification 键。 */
function stubPolicy(classification: unknown): { get(): Promise<SchedulingPolicyRecord | null> } {
  return {
    async get() {
      return {
        policyData: { ...(classification !== undefined ? { classification } : {}) },
        version: 1,
        updatedBy: 'unit',
        updatedAt: new Date(0),
      };
    },
  };
}

function makeDisposition(handler: FaultDispositionHandler, classification?: unknown) {
  return createUpstreamFaultDisposition({ handler, policy: stubPolicy(classification) });
}

describe('createUpstreamFaultDisposition', () => {
  it('dispatches quota-pattern 429 to handle429 as quota_429', async () => {
    const handler = new RecordingFaultHandler();
    const dispose = makeDisposition(handler);

    await dispose({
      identityId: 'agy-aaa',
      httpStatus: 429,
      errorClass: 'RESOURCE_EXHAUSTED',
      model: 'agy-gemini-4-carbon',
      correlationId: 'req_disp-01',
    });

    expect(handler.calls429).toEqual([
      { identityId: 'agy-aaa', classification: 'quota_429', correlationId: 'req_disp-01' },
    ]);
    expect(handler.calls403).toEqual([]);
  });

  it('dispatches tos-pattern 403 to handle403 and skips unknown 403', async () => {
    const handler = new RecordingFaultHandler();
    const dispose = makeDisposition(handler);

    await dispose({ identityId: 'agy-bbb', httpStatus: 403, message: 'terms of service violation', model: 'm', correlationId: 'req_disp-02' });
    await dispose({ identityId: 'agy-bbb', httpStatus: 403, message: 'some other denial', model: 'm', correlationId: 'req_disp-03' });

    expect(handler.calls403).toEqual([
      { identityId: 'agy-bbb', classification: 'tos_403', correlationId: 'req_disp-02', model: 'm' },
    ]);
    expect(handler.calls429).toEqual([]);
  });

  it('never disposes 5xx (identity-agnostic upstream failure red line)', async () => {
    const handler = new RecordingFaultHandler();
    const dispose = makeDisposition(handler);

    await dispose({ identityId: 'agy-ccc', httpStatus: 503, message: 'quota exceeded wording must not matter', model: 'm' });
    await dispose({ identityId: 'agy-ccc', httpStatus: 500, model: 'm' });

    expect(handler.calls429).toEqual([]);
    expect(handler.calls403).toEqual([]);
  });

  it('uses policy classification rules when shaped correctly', async () => {
    const handler = new RecordingFaultHandler();
    const rules: ClassificationRules = {
      quota429Patterns: ['my-quota-marker'],
      rateLimit429Patterns: [],
      tos403Patterns: [],
      auth403Patterns: [],
      modelDeny403Patterns: [],
      humanVerification403Patterns: [],
    };
    const dispose = makeDisposition(handler, rules);

    await dispose({ identityId: 'agy-ddd', httpStatus: 429, message: 'hit MY-QUOTA-MARKER here', model: 'm' });

    expect(handler.calls429).toEqual([
      { identityId: 'agy-ddd', classification: 'quota_429', correlationId: undefined },
    ]);
  });

  it('falls back to default rules when policy shape is invalid or read fails', async () => {
    const handler = new RecordingFaultHandler();
    // 形状非法：quota429Patterns 非字符串数组 → 整体弃用，回默认表（默认表含 RESOURCE_EXHAUSTED）。
    const disposeInvalid = makeDisposition(handler, { quota429Patterns: 'not-an-array' });
    await disposeInvalid({ identityId: 'agy-eee', httpStatus: 429, errorClass: 'RESOURCE_EXHAUSTED', model: 'm' });
    expect(handler.calls429[0]?.classification).toBe('quota_429');

    // 策略读取抛错：同样回默认表，处置不中断。
    const disposeBroken = createUpstreamFaultDisposition({
      handler,
      policy: { get: () => Promise.reject(new Error('pg down')) },
    });
    await disposeBroken({ identityId: 'agy-eee', httpStatus: 429, errorClass: 'RESOURCE_EXHAUSTED', model: 'm' });
    expect(handler.calls429[1]?.classification).toBe('quota_429');
  });

  it('ignores statuses other than 429/403 without calling the handler', async () => {
    const handler = new RecordingFaultHandler();
    const dispose = makeDisposition(handler);

    await dispose({ identityId: 'agy-fff', httpStatus: 401, message: 'unauthorized', model: 'm' });
    await dispose({ identityId: 'agy-fff', model: 'm' });

    expect(handler.calls429).toEqual([]);
    expect(handler.calls403).toEqual([]);
  });
});
