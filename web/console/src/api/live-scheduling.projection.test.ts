import { describe, expect, it } from 'vitest';

import { AdminApiError, AdminProtocolError, describeAdminError } from './admin-errors.js';
import {
  breakerScopeOf,
  clampSchedulingLimit,
  rebuildBreakerStatus,
  toIdentityAdminRow,
  toPolicyRecord,
  toSchedulingEventRow,
  toSchedulingStateRow,
} from './live-scheduling.js';
import type { SchedulingEventRow } from './types.js';

/**
 * 调度侧 live 投影测试（complete-console-operations task 3.6）：
 * 直接喂线格式对象，钉住 snake_case → camelCase 白名单投影、缺字段与
 * 越界枚举按协议错误拒绝（不静默渲染）、新错误码的中文文案与回显口径。
 * 常规路径（fakeAdminApi 正常响应）由各页 *.live.test.tsx 覆盖。
 */

/** identityDto 十六字段线格式（scheduling-routes.ts:53-73）。 */
function identityWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity_id: 'seat-0100',
    channel: 'channel1',
    project_ref: 'proj-alpha',
    credential_ref: 'cred-alpha',
    allowed_models: ['gemini-3.8-flash'],
    max_concurrency: 3,
    enabled: true,
    tos_frozen: false,
    cooldown_until: null,
    quota_exhausted: false,
    notes: null,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-28T00:00:00Z',
    state: 'warm_idle',
    pod: 'pod-7',
    inflight: 1,
    ...overrides,
  };
}

/** schedulingStateDto 十字段线格式（scheduling-routes.ts:89-102）。 */
function stateWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    identity_id: 'seat-0203',
    channel: 'channel1',
    state: 'busy',
    pod: 'pod-7',
    inflight: 2,
    max_concurrency: 3,
    allowed_models: null,
    cooldown_until: null,
    quota_exhausted: false,
    last_error_class: null,
    ...overrides,
  };
}

/** schedulingEventDto 十二字段线格式（scheduling-routes.ts:108-123）。 */
function eventWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_id: 41,
    ts: '2026-12-28T09:14:00Z',
    identity_id: 'seat-0203',
    caller_id: null,
    kind: 'dispatch_finished',
    reason: null,
    correlation_id: 'corr-1',
    actor: null,
    source_ip: null,
    before_state: 'busy',
    after_state: 'warm_idle',
    details: { session: 'sess-1' },
    ...overrides,
  };
}

describe('toIdentityAdminRow 投影', () => {
  it('全字段映射与可空字段保留', () => {
    const row = toIdentityAdminRow(identityWire());
    expect(row).toEqual({
      identityId: 'seat-0100',
      channel: 'channel1',
      projectRef: 'proj-alpha',
      credentialRef: 'cred-alpha',
      allowedModels: ['gemini-3.8-flash'],
      maxConcurrency: 3,
      enabled: true,
      tosFrozen: false,
      cooldownUntil: null,
      quotaExhausted: false,
      notes: null,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-28T00:00:00Z',
      state: 'warm_idle',
      pod: 'pod-7',
      inflight: 1,
    });
  });

  it('state/cooldown/inflight 的 null 与缺省等价：投影为 null', () => {
    const row = toIdentityAdminRow(identityWire({ state: null, cooldown_until: null, inflight: undefined }));
    expect(row.state).toBeNull();
    expect(row.cooldownUntil).toBeNull();
    expect(row.inflight).toBeNull();
  });

  it('缺字段按协议错误拒绝并报出字段名', () => {
    const { identity_id: _omitted, ...rest } = identityWire();
    expect(() => toIdentityAdminRow(rest)).toThrow(AdminProtocolError);
    expect(() => toIdentityAdminRow(rest)).toThrow('字段 identity_id 缺失或不是字符串');
    expect(() => toIdentityAdminRow(identityWire({ max_concurrency: '3' }))).toThrow(
      '字段 max_concurrency 缺失或不是数字',
    );
  });

  it('越界状态枚举按协议错误拒绝，不静默渲染', () => {
    expect(() => toIdentityAdminRow(identityWire({ state: 'hibernating' }))).toThrow(
      '字段 state 的取值 hibernating 不在契约枚举内',
    );
  });

  it('allowed_models 不是字符串数组按协议错误拒绝', () => {
    expect(() => toIdentityAdminRow(identityWire({ allowed_models: 'gemini-3.8-flash' }))).toThrow(
      '字段 allowed_models 不是数组',
    );
    expect(() => toIdentityAdminRow(identityWire({ allowed_models: [7] }))).toThrow(
      '字段 allowed_models 缺失或不是字符串',
    );
  });
});

describe('toSchedulingStateRow 投影', () => {
  it('全字段映射，可空列 null 保留', () => {
    const row = toSchedulingStateRow(stateWire());
    expect(row).toEqual({
      identityId: 'seat-0203',
      channel: 'channel1',
      state: 'busy',
      pod: 'pod-7',
      inflight: 2,
      maxConcurrency: 3,
      allowedModels: null,
      cooldownUntil: null,
      quotaExhausted: false,
      lastErrorClass: null,
    });
  });

  it('state 必填：缺失或越界枚举按协议错误拒绝', () => {
    const { state: _omitted, ...rest } = stateWire();
    expect(() => toSchedulingStateRow(rest)).toThrow('字段 state 缺失或不是字符串');
    expect(() => toSchedulingStateRow(stateWire({ state: 'zombie' }))).toThrow(
      '字段 state 的取值 zombie 不在契约枚举内',
    );
  });

  it('max_concurrency/quota_exhausted 可空：null 投影为 null', () => {
    const row = toSchedulingStateRow(stateWire({ max_concurrency: null, quota_exhausted: null }));
    expect(row.maxConcurrency).toBeNull();
    expect(row.quotaExhausted).toBeNull();
  });
});

describe('toSchedulingEventRow 投影', () => {
  it('全字段映射，details 对象原样保留', () => {
    const row = toSchedulingEventRow(eventWire());
    expect(row.eventId).toBe(41);
    expect(row.kind).toBe('dispatch_finished');
    expect(row.details).toEqual({ session: 'sess-1' });
    expect(row.beforeState).toBe('busy');
    expect(row.afterState).toBe('warm_idle');
  });

  it('details 缺失或 null 归一为空对象；非对象按协议错误拒绝', () => {
    expect(toSchedulingEventRow(eventWire({ details: null })).details).toEqual({});
    const { details: _omitted, ...rest } = eventWire();
    expect(toSchedulingEventRow(rest).details).toEqual({});
    expect(() => toSchedulingEventRow(eventWire({ details: [1, 2] }))).toThrow('字段 details 不是 JSON 对象');
  });

  it('event_id 不是数字按协议错误拒绝', () => {
    expect(() => toSchedulingEventRow(eventWire({ event_id: '41' }))).toThrow('字段 event_id 缺失或不是数字');
  });
});

describe('toPolicyRecord 投影', () => {
  it('policy_data 整对象保留（浅拷贝），版本三元组映射', () => {
    const source = { freeze_threshold: 0.8, scale_step: 2 };
    const record = toPolicyRecord({
      policy_data: source,
      version: 7,
      updated_by: 'admin-1',
      updated_at: '2026-12-28T08:00:00Z',
    });
    expect(record.policyData).toEqual({ freeze_threshold: 0.8, scale_step: 2 });
    expect(record.version).toBe(7);
    expect(record.updatedBy).toBe('admin-1');
    expect(record.updatedAt).toBe('2026-12-28T08:00:00Z');
    // 浅拷贝：改动投影结果不影响来源对象
    record.policyData.freeze_threshold = 9;
    expect(source.freeze_threshold).toBe(0.8);
  });

  it('policy_data 缺失、非对象（含数组）按协议错误拒绝', () => {
    expect(() => toPolicyRecord({ version: 1, updated_by: 'a', updated_at: 't' })).toThrow(
      '字段 policy_data 缺失或不是 JSON 对象',
    );
    expect(() => toPolicyRecord({ policy_data: [1], version: 1, updated_by: 'a', updated_at: 't' })).toThrow(
      '字段 policy_data 缺失或不是 JSON 对象',
    );
  });

  it('version 缺失按协议错误拒绝', () => {
    expect(() => toPolicyRecord({ policy_data: {}, updated_by: 'a', updated_at: 't' })).toThrow(
      '字段 version 缺失或不是数字',
    );
  });
});

describe('熔断当前态重建（design 4.5 取数策略的纯函数部分）', () => {
  function breakerEvent(
    eventId: number,
    kind: SchedulingEventRow['kind'],
    details: Record<string, unknown> = {},
  ): SchedulingEventRow {
    return toSchedulingEventRow(eventWire({ event_id: eventId, kind, details, identity_id: 'seat-0031' }));
  }

  it('无事件或只有恢复事件：无熔断', () => {
    expect(rebuildBreakerStatus([])).toEqual({ active: false });
    expect(rebuildBreakerStatus([breakerEvent(5, 'channel_restored')])).toEqual({ active: false });
  });

  it('非熔断类 kind 全部忽略', () => {
    expect(rebuildBreakerStatus([breakerEvent(9, 'quota_exhausted')])).toEqual({ active: false });
  });

  it('pool_breaked 最新：active，scope=pool', () => {
    const status = rebuildBreakerStatus([breakerEvent(9, 'pool_breaked', { reason: 'reserve 耗尽' })]);
    expect(status).toMatchObject({ active: true, kind: 'pool_breaked', scope: 'pool' });
  });

  it('channel_frozen 最新：scope 取 details.scope，缺失回退 channel:channel2', () => {
    const withScope = rebuildBreakerStatus([breakerEvent(9, 'channel_frozen', { scope: 'channel:channel2' })]);
    expect(withScope).toMatchObject({ active: true, kind: 'channel_frozen', scope: 'channel:channel2' });
    const withoutScope = rebuildBreakerStatus([breakerEvent(9, 'channel_frozen', {})]);
    expect(withoutScope).toMatchObject({ active: true, scope: 'channel:channel2' });
  });

  it('event_id 最大的事件决定状态：先冻结后恢复为无熔断，先恢复后冻结为熔断', () => {
    const restored = rebuildBreakerStatus([
      breakerEvent(3, 'channel_frozen', { scope: 'channel:channel2' }),
      breakerEvent(5, 'channel_restored'),
    ]);
    expect(restored).toEqual({ active: false });
    const refrozen = rebuildBreakerStatus([
      breakerEvent(3, 'channel_frozen', { scope: 'channel:channel2' }),
      breakerEvent(5, 'channel_restored'),
      breakerEvent(9, 'pool_breaked'),
    ]);
    expect(refrozen).toMatchObject({ active: true, kind: 'pool_breaked' });
  });

  it('breakerScopeOf：pool 熔断 scope 恒为 pool；通道冻结回退缺省', () => {
    expect(breakerScopeOf('pool_breaked', {})).toBe('pool');
    expect(breakerScopeOf('channel_frozen', { scope: 'channel:channel9' })).toBe('channel:channel9');
    expect(breakerScopeOf('channel_frozen', {})).toBe('channel:channel2');
    expect(breakerScopeOf('channel_frozen', { scope: '' })).toBe('channel:channel2');
  });
});

describe('clampSchedulingLimit（服务端 zod 1..200 的前端夹取）', () => {
  it('域内原样、下界夹 1、上界夹 200、小数截断', () => {
    expect(clampSchedulingLimit(50)).toBe(50);
    expect(clampSchedulingLimit(0)).toBe(1);
    expect(clampSchedulingLimit(-5)).toBe(1);
    expect(clampSchedulingLimit(500)).toBe(200);
    expect(clampSchedulingLimit(200)).toBe(200);
    expect(clampSchedulingLimit(50.9)).toBe(50);
  });
});

describe('调度面新错误码文案（task 1.6 带外码回填）', () => {
  it('invalid_scheduling_query：语义文案 + 回显服务端原因 + 关联 ID', () => {
    const error = new AdminApiError(400, 'invalid_scheduling_query', 'req_1', 'limit must be at most 200');
    expect(describeAdminError(error)).toBe(
      '调度状态/事件查询参数非法（invalid_scheduling_query）：limit must be at most 200 · 关联 ID req_1',
    );
  });

  it('invalid_policy_params 与 invalid_breaker_scope 的文案', () => {
    expect(describeAdminError(new AdminApiError(400, 'invalid_policy_params', null, ''))).toBe(
      '调度策略字段非法或取值不符（invalid_policy_params）',
    );
    expect(describeAdminError(new AdminApiError(400, 'invalid_breaker_scope', null, ''))).toBe(
      '熔断 scope 非法（只接受 pool 与 channel:channel2）（invalid_breaker_scope）',
    );
  });
});
