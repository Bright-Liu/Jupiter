import { describe, expect, it } from 'vitest';

import {
  FORBIDDEN_CREDENTIAL_EVENT_FIELDS,
  GE_CREDENTIAL_ACTION_VALUES,
  GE_CREDENTIAL_STATE_VALUES,
  credentialLifecycleEventSchema,
  geCredentialActionSchema,
  geCredentialStateSchema,
} from '../src/credential-lifecycle-event.js';

const VALID_EVENT = {
  action: 'refresh_succeeded',
  identity_id: 'assistant-pool-001',
  secret_ref: { namespace: 'jupiter', name: 'assistant-adapter-ge-oauth' },
  state: 'active',
  reason_code: 'refresh_granted',
  correlation_id: 'req_2f6a9c1e',
  attempt_id: 'att_7c9e6679-7425-40de-944b-e07fc1f90ae7',
  occurred_at: '2026-12-29T08:00:00Z',
} as const;

describe('GE 凭据生命周期事件（add-ge-credential-refresh tasks 1.2）', () => {
  it('全字段事件解析通过', () => {
    const parsed = credentialLifecycleEventSchema.parse(VALID_EVENT);
    expect(parsed.action).toBe('refresh_succeeded');
    expect(parsed.secret_ref.name).toBe('assistant-adapter-ge-oauth');
  });

  it('最小事件通过：reason_code/correlation_id/attempt_id 可缺省', () => {
    const minimal = {
      action: 'token_rotated',
      identity_id: 'assistant-pool-001',
      secret_ref: VALID_EVENT.secret_ref,
      state: 'active',
      occurred_at: '2026-12-29T08:05:00+08:00',
    };
    expect(credentialLifecycleEventSchema.safeParse(minimal).success).toBe(true);
  });

  it.each(GE_CREDENTIAL_ACTION_VALUES)('action 枚举值 %s 可通过', (action) => {
    expect(geCredentialActionSchema.safeParse(action).success).toBe(true);
  });

  it('action 枚举封闭：私造事件名被拒绝', () => {
    expect(
      geCredentialActionSchema.safeParse('token_expired_probing').success,
    ).toBe(false);
    expect(
      credentialLifecycleEventSchema.safeParse({ ...VALID_EVENT, action: 'refresh_ok' }).success,
    ).toBe(false);
  });

  it('state 枚举封闭：令牌状态机七态之外被拒绝', () => {
    expect(GE_CREDENTIAL_STATE_VALUES).toHaveLength(7);
    expect(geCredentialStateSchema.safeParse('invalid_grant').success).toBe(true);
    expect(
      credentialLifecycleEventSchema.safeParse({ ...VALID_EVENT, state: 'expired' }).success,
    ).toBe(false);
  });

  it.each(FORBIDDEN_CREDENTIAL_EVENT_FIELDS)('禁存字段 %s 被拒绝', (field) => {
    const broken = { ...VALID_EVENT, [field]: 'should-not-store' };
    expect(credentialLifecycleEventSchema.safeParse(broken).success).toBe(false);
  });

  it('identity_id 邮箱形态被拒绝，不透明标识可通过', () => {
    expect(
      credentialLifecycleEventSchema.safeParse({
        ...VALID_EVENT,
        identity_id: 'someone@example.com',
      }).success,
    ).toBe(false);
    expect(
      credentialLifecycleEventSchema.safeParse({
        ...VALID_EVENT,
        identity_id: 'assistant-pool_002.test',
      }).success,
    ).toBe(true);
  });

  it('reason_code 只接受小写 snake_case 短码，自由文本被拒绝', () => {
    expect(
      credentialLifecycleEventSchema.safeParse({ ...VALID_EVENT, reason_code: 'invalid_grant' })
        .success,
    ).toBe(true);
    expect(
      credentialLifecycleEventSchema.safeParse({
        ...VALID_EVENT,
        reason_code: 'upstream said no; details follow',
      }).success,
    ).toBe(false);
  });

  it('secret_ref 缺 namespace/name 或含多余键被拒绝', () => {
    expect(
      credentialLifecycleEventSchema.safeParse({
        ...VALID_EVENT,
        secret_ref: { namespace: 'jupiter' },
      }).success,
    ).toBe(false);
    expect(
      credentialLifecycleEventSchema.safeParse({
        ...VALID_EVENT,
        secret_ref: { ...VALID_EVENT.secret_ref, key: 'refresh_token' },
      }).success,
    ).toBe(false);
  });

  it('occurred_at 缺时区或缺失被拒绝', () => {
    expect(
      credentialLifecycleEventSchema.safeParse({
        ...VALID_EVENT,
        occurred_at: '2026-12-29T08:00:00',
      }).success,
    ).toBe(false);
    const { occurred_at, ...rest } = VALID_EVENT;
    expect(credentialLifecycleEventSchema.safeParse(rest).success).toBe(false);
  });

  it('correlation_id 非法形态被拒绝', () => {
    expect(
      credentialLifecycleEventSchema.safeParse({ ...VALID_EVENT, correlation_id: 'short' }).success,
    ).toBe(false);
  });

  it('非法 secret_ref 命名空间（大写/下划线）被拒绝', () => {
    expect(
      credentialLifecycleEventSchema.safeParse({
        ...VALID_EVENT,
        secret_ref: { namespace: 'Jupiter', name: 'assistant-adapter-ge-oauth' },
      }).success,
    ).toBe(false);
  });
});
