/**
 * IdentitySelector 端口与单身份实现单元测试（Task 7 Step 1）。
 *
 * 断言口径来自 task-7-brief.md 与裁决：
 * - 正常 select 返回配置身份（identityId/scope 精确等于配置值），attemptId
 *   形态 att_<uuid>（复用 contracts 的 ATTEMPT_ID_PATTERN 校验），且每次
 *   select 生成新的 attemptId；
 * - internalSessionId 占位 ge-session-<uuid>，每次 select 生成新值（GE
 *   session 粘滞归调度 change，本实现不做粘滞缓存）；
 * - identityId 为空（空串或纯空白）时 select 抛 AdapterError，
 *   kind='identity_unavailable' 且 retryable=true；
 * - release 幂等：同一租约重复 release 不抛错；
 * - fake selector 记录 select/release 调用次数与入参；预置 leases 按调用
 *   顺序弹出；selectError 注入后 select 抛出该错误且调用仍被记录。
 */
import { ATTEMPT_ID_PATTERN } from '@jupiter/contracts';
import { describe, expect, it } from 'vitest';

import { createFakeSelector } from '../../src/identity/fake.js';
import {
  createSingleIdentitySelector,
  recordReleasedAttemptId,
  RELEASED_ATTEMPT_IDS_CAP,
} from '../../src/identity/single-identity.js';
import type { IdentityLease } from '../../src/identity/types.js';
import { AdapterError } from '../../src/errors.js';

/** ge-session 占位内部会话标识形态：ge-session-<uuid>。 */
const GE_SESSION_PATTERN = /^ge-session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 测试用单身份配置。 */
function testConfig() {
  return {
    identityId: 'agy-assistant-001',
    scope: 'channel:assistant',
    internalSessionId: 'unused-in-this-phase',
  };
}

/** 单身份实现的 select 便捷入口。 */
async function selectOnce(callerId = 'caller-a'): Promise<IdentityLease> {
  const selector = createSingleIdentitySelector(testConfig());
  return selector.select({ callerId, sessionKey: 'sticky:caller-a:abcd', model: 'ge-streamassist' });
}

describe('createSingleIdentitySelector 正常 select', () => {
  it('返回配置身份：identityId 与 scope 精确等于配置值', async () => {
    const lease = await selectOnce();

    expect(lease.identityId).toBe('agy-assistant-001');
    expect(lease.scope).toBe('channel:assistant');
  });

  it('attemptId 形态为 att_<uuid>，两次 select 各生成新 attemptId', async () => {
    const selector = createSingleIdentitySelector(testConfig());
    const first = await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });
    const second = await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });

    expect(ATTEMPT_ID_PATTERN.test(first.attemptId)).toBe(true);
    expect(ATTEMPT_ID_PATTERN.test(second.attemptId)).toBe(true);
    expect(second.attemptId).not.toBe(first.attemptId);
  });

  it('internalSessionId 为 ge-session-<uuid> 占位，每次 select 生成新值', async () => {
    const selector = createSingleIdentitySelector(testConfig());
    const first = await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });
    const second = await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });

    expect(GE_SESSION_PATTERN.test(first.internalSessionId)).toBe(true);
    expect(GE_SESSION_PATTERN.test(second.internalSessionId)).toBe(true);
    expect(second.internalSessionId).not.toBe(first.internalSessionId);
  });

  it('租约字段精确为 attemptId、identityId、scope、internalSessionId 四个', async () => {
    const lease = await selectOnce();

    expect(Object.keys(lease).sort()).toEqual([
      'attemptId',
      'identityId',
      'internalSessionId',
      'scope',
    ]);
  });
});

describe('createSingleIdentitySelector 空 identityId', () => {
  it('identityId 为空串时 select 抛 identity_unavailable 且 retryable=true', async () => {
    const selector = createSingleIdentitySelector({ ...testConfig(), identityId: '' });

    let caught: unknown;
    try {
      await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AdapterError);
    const err = caught as AdapterError;
    expect(err.kind).toBe('identity_unavailable');
    expect(err.retryable).toBe(true);
    expect(err.httpStatus).toBe(503);
  });

  it('identityId 为纯空白同样按不可用拒绝', async () => {
    const selector = createSingleIdentitySelector({ ...testConfig(), identityId: '   ' });

    await expect(
      selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' }),
    ).rejects.toBeInstanceOf(AdapterError);
  });
});

describe('createSingleIdentitySelector release 幂等', () => {
  it('同一租约重复 release（含不同 result）不抛错', async () => {
    const selector = createSingleIdentitySelector(testConfig());
    const lease = await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });

    await expect(selector.release(lease, 'success')).resolves.toBeUndefined();
    await expect(selector.release(lease, 'failed')).resolves.toBeUndefined();
    await expect(selector.release(lease, 'cancelled')).resolves.toBeUndefined();
  });

  it('释放本 selector 未发出的租约同样静默返回，不影响后续 select', async () => {
    const selector = createSingleIdentitySelector(testConfig());
    const foreign: IdentityLease = {
      attemptId: 'att_00000000-0000-4000-8000-000000000000',
      identityId: 'other',
      scope: 'other',
      internalSessionId: 'ge-session-00000000-0000-4000-8000-000000000000',
    };

    await expect(selector.release(foreign, 'failed')).resolves.toBeUndefined();

    const lease = await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });
    expect(lease.identityId).toBe('agy-assistant-001');
  });
});

describe('releasedAttemptIds 容量上限（阶段一加固 f 项）', () => {
  it('未达上限时按插入顺序追加，不删除任何记录', () => {
    const set = new Set<string>();
    recordReleasedAttemptId(set, 'a');
    recordReleasedAttemptId(set, 'b');

    expect([...set]).toEqual(['a', 'b']);
  });

  it('重复记录同一值静默返回，不改变集合内容与顺序', () => {
    const set = new Set<string>();
    recordReleasedAttemptId(set, 'a');
    recordReleasedAttemptId(set, 'b');
    recordReleasedAttemptId(set, 'a');

    expect([...set]).toEqual(['a', 'b']);
  });

  it('集合达到上限时先删除最早插入值再插入新值，size 恒为上限', () => {
    const set = new Set<string>();
    for (let i = 0; i < RELEASED_ATTEMPT_IDS_CAP; i += 1) {
      recordReleasedAttemptId(set, `att_${String(i).padStart(4, '0')}`);
    }
    expect(set.size).toBe(RELEASED_ATTEMPT_IDS_CAP);

    recordReleasedAttemptId(set, 'att_new');

    expect(set.size).toBe(RELEASED_ATTEMPT_IDS_CAP);
    // FIFO：最早的 att_0000 被淘汰，次早的 att_0001 保留并成为新的队头。
    expect(set.has('att_0000')).toBe(false);
    expect(set.has('att_0001')).toBe(true);
    expect(set.values().next().value).toBe('att_0001');
    expect(set.has('att_new')).toBe(true);
  });

  it('连续释放超过上限数量的租约后，selector 仍正常 select 且 release 幂等', async () => {
    const selector = createSingleIdentitySelector(testConfig());
    const foreignLease = (i: number): IdentityLease => ({
      attemptId: `att_stress-${String(i).padStart(4, '0')}`,
      identityId: 'other',
      scope: 'other',
      internalSessionId: 'unused',
    });

    for (let i = 0; i < RELEASED_ATTEMPT_IDS_CAP + 10; i += 1) {
      await selector.release(foreignLease(i), 'failed');
    }

    const lease = await selector.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });
    expect(lease.identityId).toBe('agy-assistant-001');
    await expect(selector.release(lease, 'success')).resolves.toBeUndefined();
    await expect(selector.release(lease, 'success')).resolves.toBeUndefined();
  });
});

describe('createFakeSelector 调用记录', () => {
  it('记录每次 select 的入参，release 记录租约与 result', async () => {
    const fake = createFakeSelector();
    const input = { callerId: 'caller-a', sessionKey: 'sticky:caller-a:abcd', model: 'ge-streamassist' };

    const first = await fake.select(input);
    const second = await fake.select(input);
    await fake.release(first, 'success');
    await fake.release(second, 'cancelled');

    expect(fake.selectCalls).toHaveLength(2);
    expect(fake.selectCalls[0]).toEqual(input);
    expect(fake.selectCalls[1]).toEqual(input);
    expect(fake.releaseCalls).toHaveLength(2);
    expect(fake.releaseCalls[0]?.lease).toBe(first);
    expect(fake.releaseCalls[0]?.result).toBe('success');
    expect(fake.releaseCalls[1]?.lease).toBe(second);
    expect(fake.releaseCalls[1]?.result).toBe('cancelled');
  });

  it('预置 leases 按调用顺序弹出，弹完后生成合成租约且 attemptId 仍合法', async () => {
    const preset: IdentityLease[] = [
      {
        attemptId: 'att_11111111-1111-4111-8111-111111111111',
        identityId: 'agy-1',
        scope: 's1',
        internalSessionId: 'ge-session-11111111-1111-4111-8111-111111111111',
      },
      {
        attemptId: 'att_22222222-2222-4222-8222-222222222222',
        identityId: 'agy-2',
        scope: 's2',
        internalSessionId: 'ge-session-22222222-2222-4222-8222-222222222222',
      },
    ];
    const fake = createFakeSelector({ leases: preset });

    const first = await fake.select({ callerId: 'c', sessionKey: 'k', model: 'm' });
    const second = await fake.select({ callerId: 'c', sessionKey: 'k', model: 'm' });
    const third = await fake.select({ callerId: 'c', sessionKey: 'k', model: 'm' });

    expect(first).toBe(preset[0]);
    expect(second).toBe(preset[1]);
    expect(ATTEMPT_ID_PATTERN.test(third.attemptId)).toBe(true);
  });

  it('注入 selectError 后 select 抛出该错误，且调用仍被记录', async () => {
    const boom = new AdapterError({ kind: 'upstream_unavailable', detail: 'boom' });
    const onSelectInputs: Array<{ callerId: string; sessionKey: string; model: string }> = [];
    const fake = createFakeSelector({
      selectError: boom,
      onSelect: (input) => onSelectInputs.push(input),
    });

    await expect(
      fake.select({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' }),
    ).rejects.toBe(boom);

    expect(fake.selectCalls).toHaveLength(1);
    expect(onSelectInputs).toHaveLength(1);
    expect(onSelectInputs[0]).toEqual({ callerId: 'caller-a', sessionKey: 'k1', model: 'm' });
  });

  it('onRelease 钩子按调用顺序收到租约与 result', async () => {
    const seen: Array<{ identityId: string; result: string }> = [];
    const fake = createFakeSelector({
      onRelease: (lease, result) => seen.push({ identityId: lease.identityId, result }),
    });

    const lease = await fake.select({ callerId: 'c', sessionKey: 'k', model: 'm' });
    await fake.release(lease, 'failed');

    expect(seen).toEqual([{ identityId: lease.identityId, result: 'failed' }]);
  });
});
