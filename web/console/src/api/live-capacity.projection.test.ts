import { describe, expect, it } from 'vitest';

import { AdminApiError, AdminProtocolError, describeAdminError } from './admin-errors.js';
import {
  toCapacityConfig,
  toCapacityEvent,
  toCapacitySummary,
  toDrainTask,
  toRecommendationItem,
} from './live-capacity.js';
import { CAPACITY_EVENT_KINDS } from './types.js';

/**
 * 容量侧 live 投影测试（complete-console-operations task 3.6）：
 * 直接喂线格式对象，钉住 snake_case → camelCase 白名单投影、缺字段与
 * 越界枚举按协议错误拒绝、封闭事件集守卫、新错误码的中文文案。
 * 常规路径（fakeAdminApi 正常响应）由容量页 *.live.test.tsx 覆盖。
 */

/** capacitySnapshotDto 线格式（capacity-routes.ts:161-180）。 */
function snapshotWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    collected_at: '2026-12-28T12:00:00Z',
    slot_capacity: { total: 36, per_pod: { 'pod-7': 12, 'pod-8': 12, 'pod-9': 12 } },
    active_target: 32,
    actual_active: 30,
    state_counts: { warm_idle: 10, busy: 18, cold: 4 },
    dispatchable_concurrency: 54,
    queue_depth: 0,
    dispatch_wait_p95_ms: null,
    slot_utilization: 0.83,
    inflight_total: 18,
    reserve: 6,
    logins_last_hour: 2,
    login_failure_rate: null,
    sticky_bindings: 5,
    rebinds_last_hour: 1,
    data_quality: { queue: 'ok', logins: 'ok', cache: '命中率取自近 5 分钟窗口' },
    ...overrides,
  };
}

/** capacityConfigDto 十五字段线格式（capacity-routes.ts:140-158），daily_pool 用 snake_case。 */
function configWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'manual',
    active_target: 32,
    max_total_slots: 36,
    max_active_identities: 36,
    max_new_logins_per_hour: 200,
    max_identity_turnover_percent: 20,
    scale_up_step_max: 4,
    scale_down_step_max: 2,
    scale_up_cooldown_ms: 300000,
    scale_down_cooldown_ms: 1200000,
    evaluation_interval_ms: 60000,
    daily_pool: { demand: 2160, daily_cap: 120, target_ratio: 0.75 },
    version: 7,
    updated_by: 'admin-1',
    updated_at: '2026-12-28T08:00:00Z',
    ...overrides,
  };
}

describe('toCapacitySummary 投影', () => {
  it('全字段映射：per_pod 与 state_counts 逐键转数字，可空列 null 保留', () => {
    const row = toCapacitySummary(snapshotWire());
    expect(row.collectedAt).toBe('2026-12-28T12:00:00Z');
    expect(row.slotCapacity).toEqual({ total: 36, perPod: { 'pod-7': 12, 'pod-8': 12, 'pod-9': 12 } });
    expect(row.activeTarget).toBe(32);
    expect(row.actualActive).toBe(30);
    expect(row.stateCounts).toEqual({ warm_idle: 10, busy: 18, cold: 4 });
    expect(row.dispatchableConcurrency).toBe(54);
    expect(row.queueDepth).toBe(0);
    expect(row.dispatchWaitP95Ms).toBeNull();
    expect(row.slotUtilization).toBe(0.83);
    expect(row.inflightTotal).toBe(18);
    expect(row.reserve).toBe(6);
    expect(row.loginsLastHour).toBe(2);
    expect(row.loginFailureRate).toBeNull();
    expect(row.stickyBindings).toBe(5);
    expect(row.rebindsLastHour).toBe(1);
    expect(row.dataQuality).toEqual({ queue: 'ok', logins: 'ok', cache: '命中率取自近 5 分钟窗口' });
  });

  it('config 未设置时 active_target 为 null（服务端语义）', () => {
    expect(toCapacitySummary(snapshotWire({ active_target: null })).activeTarget).toBeNull();
    expect(toCapacitySummary(snapshotWire({ active_target: undefined })).activeTarget).toBeNull();
  });

  it('缺字段按协议错误拒绝并报出字段路径', () => {
    const { collected_at: _omitted, ...rest } = snapshotWire();
    expect(() => toCapacitySummary(rest)).toThrow('字段 collected_at 缺失或不是字符串');
    expect(() =>
      toCapacitySummary(snapshotWire({ slot_capacity: { total: 36, per_pod: { 'pod-7': '12' } } })),
    ).toThrow('字段 slot_capacity.per_pod.pod-7 缺失或不是数字');
    expect(() => toCapacitySummary(snapshotWire({ state_counts: 'busy:18' }))).toThrow('state_counts 不是 JSON 对象');
  });
});

describe('toCapacityConfig 投影', () => {
  it('十五字段映射；daily_pool snake_case 与 camelCase 双兼容', () => {
    const snake = toCapacityConfig(configWire());
    expect(snake.dailyPool).toEqual({ demand: 2160, dailyCap: 120, targetRatio: 0.75 });
    expect(snake.mode).toBe('manual');
    expect(snake.scaleUpCooldownMs).toBe(300000);
    expect(snake.version).toBe(7);

    const camel = toCapacityConfig(configWire({ daily_pool: { demand: 2160, dailyCap: 120, targetRatio: 0.75 } }));
    expect(camel.dailyPool).toEqual({ demand: 2160, dailyCap: 120, targetRatio: 0.75 });
  });

  it('daily_pool 为 null/缺失时投影为 null（未初始化日池）', () => {
    expect(toCapacityConfig(configWire({ daily_pool: null })).dailyPool).toBeNull();
    const { daily_pool: _omitted, ...rest } = configWire();
    expect(toCapacityConfig(rest).dailyPool).toBeNull();
  });

  it('mode 越界枚举按协议错误拒绝；缺字段报字段名', () => {
    expect(() => toCapacityConfig(configWire({ mode: 'aggressive' }))).toThrow(
      '字段 mode 的取值 aggressive 不在契约枚举内',
    );
    const { max_total_slots: _omitted, ...rest } = configWire();
    expect(() => toCapacityConfig(rest)).toThrow('字段 max_total_slots 缺失或不是数字');
    expect(() => toCapacityConfig(configWire({ daily_pool: { demand: 1 } }))).toThrow(
      '字段 daily_pool.dailyCap 缺失或不是数字',
    );
  });
});

describe('toRecommendationItem 四分支投影', () => {
  it('use_existing_capacity / request_pod_scale：action + reason', () => {
    expect(toRecommendationItem({ action: 'use_existing_capacity', reason: '余量充足' })).toEqual({
      action: 'use_existing_capacity',
      reason: '余量充足',
    });
    expect(toRecommendationItem({ action: 'request_pod_scale', reason: '持续满载' })).toEqual({
      action: 'request_pod_scale',
      reason: '持续满载',
    });
  });

  it('hold：含 stop_conditions 列表', () => {
    const item = toRecommendationItem({
      action: 'hold',
      reason: '熔断中',
      stop_conditions: ['pool_breaked 未恢复', 'E4 未校准'],
    });
    expect(item).toEqual({
      action: 'hold',
      reason: '熔断中',
      stopConditions: ['pool_breaked 未恢复', 'E4 未校准'],
    });
  });

  it('raise_active_target：suggested_step + blocked_by 的 ok 两态', () => {
    const item = toRecommendationItem({
      action: 'raise_active_target',
      suggested_step: 4,
      reason: '实际活跃贴近目标',
      blocked_by: [
        { ok: true },
        { ok: false, code: 'cooldown_active', reason: '扩容冷却中' },
      ],
    });
    expect(item).toEqual({
      action: 'raise_active_target',
      suggestedStep: 4,
      reason: '实际活跃贴近目标',
      blockedBy: [{ ok: true }, { ok: false, code: 'cooldown_active', reason: '扩容冷却中' }],
    });
  });

  it('action 越界或分支必填字段缺失按协议错误拒绝', () => {
    expect(() => toRecommendationItem({ action: 'shrink', reason: 'x' })).toThrow(
      '字段 action 的取值 shrink 不在契约枚举内',
    );
    expect(() => toRecommendationItem({ action: 'raise_active_target', reason: 'x', blocked_by: [] })).toThrow(
      '字段 suggested_step 缺失或不是数字',
    );
    expect(() =>
      toRecommendationItem({ action: 'raise_active_target', suggested_step: 1, reason: 'x', blocked_by: [{}] }),
    ).toThrow('字段 blocked_by.code 缺失或不是字符串');
    expect(() => toRecommendationItem({ action: 'hold', reason: 'x' })).toThrow('stop_conditions 不是数组');
  });
});

describe('toDrainTask 投影', () => {
  it('identity 分支：pending 为 null', () => {
    const task = toDrainTask({
      drain_id: 12,
      scope: 'identity',
      target_id: 'seat-0162',
      reason: '示例：单坐席轮换',
      requested_by: 'admin-1',
      requested_at: '2026-12-28T10:00:00Z',
      deadline_at: '2026-12-28T10:30:00Z',
      finished_at: null,
      status: 'running',
      pending: null,
    });
    expect(task).toEqual({
      drainId: 12,
      scope: 'identity',
      targetId: 'seat-0162',
      reason: '示例：单坐席轮换',
      requestedBy: 'admin-1',
      requestedAt: '2026-12-28T10:00:00Z',
      deadlineAt: '2026-12-28T10:30:00Z',
      finishedAt: null,
      status: 'running',
      pending: null,
    });
  });

  it('pod 分支：pending 条目映射 identity_id/inflight/sticky_count', () => {
    const task = toDrainTask({
      drain_id: 13,
      scope: 'pod',
      target_id: 'pod-7',
      reason: '节点回收',
      requested_by: 'admin-1',
      requested_at: '2026-12-28T10:00:00Z',
      deadline_at: null,
      finished_at: null,
      status: 'running',
      pending: [{ identity_id: 'seat-0162', inflight: 2, sticky_count: 3 }],
    });
    expect(task.pending).toEqual([{ identityId: 'seat-0162', inflight: 2, stickyCount: 3 }]);
  });

  it('scope 越界或缺字段按协议错误拒绝', () => {
    expect(() => toDrainTask({ drain_id: 1, scope: 'cluster', target_id: 'x' })).toThrow(
      '字段 scope 的取值 cluster 不在契约枚举内',
    );
    expect(() =>
      toDrainTask({ scope: 'identity', target_id: 'x', reason: 'r', requested_by: 'a', requested_at: 't', status: 's' }),
    ).toThrow('字段 drain_id 缺失或不是数字');
    expect(() =>
      toDrainTask({
        drain_id: 1,
        scope: 'pod',
        target_id: 'pod-7',
        reason: 'r',
        requested_by: 'a',
        requested_at: 't',
        status: 's',
        pending: [{ identity_id: 'seat-0162', inflight: 1 }],
      }),
    ).toThrow('字段 pending.sticky_count 缺失或不是数字');
  });
});

describe('toCapacityEvent 投影（kind 封闭集）', () => {
  it('五类 kind 全部接受，details 归一空对象', () => {
    for (const kind of CAPACITY_EVENT_KINDS) {
      const row = toCapacityEvent({
        event_id: 7,
        ts: '2026-12-28T10:00:00Z',
        identity_id: null,
        caller_id: null,
        kind,
        reason: null,
        correlation_id: null,
        actor: null,
        source_ip: null,
        before_state: null,
        after_state: null,
        details: null,
      });
      expect(row.kind).toBe(kind);
      expect(row.details).toEqual({});
    }
  });

  it('kind 超出封闭五类按协议错误拒绝（调度事件 kind 不混入容量事件）', () => {
    expect(() => toCapacityEvent({ event_id: 7, ts: 't', identity_id: null, kind: 'quota_exhausted' })).toThrow(
      '字段 kind 的取值 quota_exhausted 不在容量事件封闭集内',
    );
    expect(() => toCapacityEvent({ event_id: 7, ts: 't', identity_id: null })).toThrow(
      '字段 kind 缺失或不是字符串',
    );
  });

  it('event_id 不是数字按协议错误拒绝', () => {
    expect(() => toCapacityEvent({ event_id: null, ts: 't', identity_id: null, kind: 'drain_requested' })).toThrow(
      '字段 event_id 缺失或不是数字',
    );
  });
});

describe('容量面新错误码文案（task 1.6 带外码回填）', () => {
  it('invalid_capacity_params：语义文案 + 回显服务端 E4/E7 原因', () => {
    const error = new AdminApiError(400, 'invalid_capacity_params', 'req_9', 'E4 未校准：无容量评估基线');
    expect(describeAdminError(error)).toBe(
      '容量配置参数非法（含 auto 模式 E4/E7 未校准被拒）（invalid_capacity_params）：E4 未校准：无容量评估基线 · 关联 ID req_9',
    );
  });

  it('invalid_capacity_query 与 drain_not_found 的文案', () => {
    expect(describeAdminError(new AdminApiError(400, 'invalid_capacity_query', null, ''))).toBe(
      '容量事件查询参数非法（invalid_capacity_query）',
    );
    expect(describeAdminError(new AdminApiError(404, 'drain_not_found', null, ''))).toBe(
      '排空任务不存在（drain_not_found）',
    );
  });
});
