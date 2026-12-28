import { AdminProtocolError } from './admin-errors.js';
import { ADMIN_PLANE_RULES, adminApiBaseUrl } from './admin-client.js';
import {
  bearerJsonRequest,
  expectArray,
  expectNumber,
  expectOneOf,
  expectOptionalString,
  expectRecord,
  expectString,
  isRecord,
  type PlaneRules,
} from './transport.js';
import {
  CAPACITY_EVENT_KINDS,
  type CapacityConfig,
  type CapacityConfigPatch,
  type CapacityEvent,
  type CapacityEventsQuery,
  type CapacitySummary,
  type CapacitySummaryResponse,
  type DrainRequestBody,
  type DrainTask,
  type RecommendationItem,
  type RecommendationsResponse,
} from './types.js';

/**
 * 容量侧 live 客户端（complete-console-operations task 1.1）。
 *
 * 七端点严格对齐 services/seat-router/src/capacity/capacity-routes.ts:591-687：
 * - GET /admin/v1/capacity（快照 + 配置 + dataQuality）
 * - GET /admin/v1/capacity/recommendations
 * - PATCH /admin/v1/capacity/config（admin；auto 被 400 invalid_capacity_params 拒绝，E4/E7）
 * - POST /admin/v1/capacity/drain（admin；202 受理，identity/pod 二分支）
 * - GET /admin/v1/capacity/drain
 * - GET /admin/v1/capacity/events（query kind/limit/offset；ORDER BY event_id DESC）
 * - POST /admin/v1/capacity/pod-scale-events（admin；201 只留痕，不真实扩容）
 *
 * snake_case 响应在边界转 camelCase；请求体 camelCase（服务端 zod 就认 camelCase）。
 * ops 写请求 403 admin_forbidden 由传输层降级只读会话。
 */

/** 容量事件查询的条数上限（服务端 zod：1..200，缺省 50）。 */
export const CAPACITY_QUERY_LIMIT_MAX = 200;

async function capacityRequest(options: {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  query?: Record<string, string>;
  body?: object;
  signal?: AbortSignal;
}): Promise<unknown> {
  return bearerJsonRequest({
    baseUrl: adminApiBaseUrl(),
    method: options.method,
    path: options.path,
    query: options.query,
    body: options.body,
    rules: ADMIN_PLANE_RULES as PlaneRules,
    signal: options.signal,
  });
}

// ---------- 投影 ----------

function toDataQuality(value: unknown, field: string): { queue: string; logins: string; cache: string } {
  const row = expectRecord(value, field);
  return {
    queue: expectString(row.queue, `${field}.queue`),
    logins: expectString(row.logins, `${field}.logins`),
    cache: expectString(row.cache, `${field}.cache`),
  };
}

/** capacitySnapshotDto 白名单（capacity-routes.ts:161-180）。 */
export function toCapacitySummary(value: unknown): CapacitySummary {
  const row = expectRecord(value, '容量快照');
  const slotCapacity = expectRecord(row.slot_capacity, 'slot_capacity');
  const perPodRaw = expectRecord(slotCapacity.per_pod, 'slot_capacity.per_pod');
  const perPod: Record<string, number> = {};
  for (const [pod, slots] of Object.entries(perPodRaw)) {
    perPod[pod] = expectNumber(slots, `slot_capacity.per_pod.${pod}`);
  }
  const stateCountsRaw = expectRecord(row.state_counts, 'state_counts');
  const stateCounts = {} as CapacitySummary['stateCounts'];
  for (const key of Object.keys(stateCountsRaw)) {
    stateCounts[key as keyof typeof stateCounts] = expectNumber(
      stateCountsRaw[key],
      `state_counts.${key}`,
    ) as never;
  }
  const activeTarget =
    row.active_target === null || row.active_target === undefined
      ? null
      : expectNumber(row.active_target, 'active_target');
  return {
    collectedAt: expectString(row.collected_at, 'collected_at'),
    slotCapacity: { total: expectNumber(slotCapacity.total, 'slot_capacity.total'), perPod },
    activeTarget,
    actualActive: expectNumber(row.actual_active, 'actual_active'),
    stateCounts,
    dispatchableConcurrency: expectNumber(row.dispatchable_concurrency, 'dispatchable_concurrency'),
    queueDepth: expectNumber(row.queue_depth, 'queue_depth'),
    dispatchWaitP95Ms:
      row.dispatch_wait_p95_ms === null || row.dispatch_wait_p95_ms === undefined
        ? null
        : expectNumber(row.dispatch_wait_p95_ms, 'dispatch_wait_p95_ms'),
    slotUtilization:
      row.slot_utilization === null || row.slot_utilization === undefined
        ? null
        : expectNumber(row.slot_utilization, 'slot_utilization'),
    inflightTotal: expectNumber(row.inflight_total, 'inflight_total'),
    reserve: expectNumber(row.reserve, 'reserve'),
    loginsLastHour: expectNumber(row.logins_last_hour, 'logins_last_hour'),
    loginFailureRate:
      row.login_failure_rate === null || row.login_failure_rate === undefined
        ? null
        : expectNumber(row.login_failure_rate, 'login_failure_rate'),
    stickyBindings: expectNumber(row.sticky_bindings, 'sticky_bindings'),
    rebindsLastHour: expectNumber(row.rebinds_last_hour, 'rebinds_last_hour'),
    dataQuality: toDataQuality(row.data_quality, 'data_quality'),
  };
}

/** capacityConfigDto 十五字段白名单（capacity-routes.ts:140-158）。 */
export function toCapacityConfig(value: unknown): CapacityConfig {
  const row = expectRecord(value, '容量配置');
  let dailyPool: CapacityConfig['dailyPool'] = null;
  if (row.daily_pool !== null && row.daily_pool !== undefined) {
    const pool = expectRecord(row.daily_pool, 'daily_pool');
    dailyPool = {
      demand: expectNumber(pool.demand, 'daily_pool.demand'),
      dailyCap: expectNumber(pool.dailyCap ?? pool.daily_cap, 'daily_pool.dailyCap'),
      targetRatio: expectNumber(pool.targetRatio ?? pool.target_ratio, 'daily_pool.targetRatio'),
    };
  }
  return {
    mode: expectOneOf(row.mode, 'mode', ['off', 'manual', 'auto'] as const),
    activeTarget: expectNumber(row.active_target, 'active_target'),
    maxTotalSlots: expectNumber(row.max_total_slots, 'max_total_slots'),
    maxActiveIdentities: expectNumber(row.max_active_identities, 'max_active_identities'),
    maxNewLoginsPerHour: expectNumber(row.max_new_logins_per_hour, 'max_new_logins_per_hour'),
    maxIdentityTurnoverPercent: expectNumber(row.max_identity_turnover_percent, 'max_identity_turnover_percent'),
    scaleUpStepMax: expectNumber(row.scale_up_step_max, 'scale_up_step_max'),
    scaleDownStepMax: expectNumber(row.scale_down_step_max, 'scale_down_step_max'),
    scaleUpCooldownMs: expectNumber(row.scale_up_cooldown_ms, 'scale_up_cooldown_ms'),
    scaleDownCooldownMs: expectNumber(row.scale_down_cooldown_ms, 'scale_down_cooldown_ms'),
    evaluationIntervalMs: expectNumber(row.evaluation_interval_ms, 'evaluation_interval_ms'),
    dailyPool,
    version: expectNumber(row.version, 'version'),
    updatedBy: expectString(row.updated_by, 'updated_by'),
    updatedAt: expectString(row.updated_at, 'updated_at'),
  };
}

/** recommendationItemDto 四分支白名单（capacity-routes.ts:183-196）。 */
export function toRecommendationItem(value: unknown): RecommendationItem {
  const row = expectRecord(value, '建议条目');
  const action = expectOneOf(row.action, 'action', [
    'use_existing_capacity',
    'raise_active_target',
    'request_pod_scale',
    'hold',
  ] as const);
  if (action === 'raise_active_target') {
    const blockedBy = expectArray(row.blocked_by, 'blocked_by').map((check) => {
      const entry = expectRecord(check, 'blocked_by 条目');
      const ok = entry.ok === true;
      if (ok) return { ok: true };
      return {
        ok: false,
        code: expectString(entry.code, 'blocked_by.code'),
        reason: expectString(entry.reason, 'blocked_by.reason'),
      };
    });
    return {
      action,
      suggestedStep: expectNumber(row.suggested_step, 'suggested_step'),
      reason: expectString(row.reason, 'reason'),
      blockedBy,
    };
  }
  if (action === 'hold') {
    return {
      action,
      reason: expectString(row.reason, 'reason'),
      stopConditions: expectArray(row.stop_conditions, 'stop_conditions').map((c) =>
        expectString(c, 'stop_conditions'),
      ),
    };
  }
  return { action, reason: expectString(row.reason, 'reason') };
}

/** drainDto 九字段 + Pod 分支的 pending（capacity-routes.ts:199-211 与 654-663）。 */
export function toDrainTask(value: unknown): DrainTask {
  const row = expectRecord(value, '排空任务');
  let pending: DrainTask['pending'] = null;
  if (row.pending !== null && row.pending !== undefined) {
    pending = expectArray(row.pending, 'pending').map((entry) => {
      const item = expectRecord(entry, 'pending 条目');
      return {
        identityId: expectString(item.identity_id, 'pending.identity_id'),
        inflight: expectNumber(item.inflight, 'pending.inflight'),
        stickyCount: expectNumber(item.sticky_count, 'pending.sticky_count'),
      };
    });
  }
  return {
    drainId: expectNumber(row.drain_id, 'drain_id'),
    scope: expectOneOf(row.scope, 'scope', ['identity', 'pod'] as const),
    targetId: expectString(row.target_id, 'target_id'),
    reason: expectString(row.reason, 'reason'),
    requestedBy: expectString(row.requested_by, 'requested_by'),
    requestedAt: expectString(row.requested_at, 'requested_at'),
    deadlineAt: expectOptionalString(row.deadline_at, 'deadline_at'),
    finishedAt: expectOptionalString(row.finished_at, 'finished_at'),
    status: expectString(row.status, 'status'),
    pending,
  };
}

/** capacityEventDto 与调度事件 DTO 同形状；kind 必须落在封闭五类。 */
export function toCapacityEvent(value: unknown): CapacityEvent {
  const row = expectRecord(value, '容量事件行');
  const kind = expectString(row.kind, 'kind');
  if (!(CAPACITY_EVENT_KINDS as readonly string[]).includes(kind)) {
    throw new AdminProtocolError(`字段 kind 的取值 ${kind} 不在容量事件封闭集内`);
  }
  return {
    eventId: expectNumber(row.event_id, 'event_id'),
    ts: expectString(row.ts, 'ts'),
    identityId: expectOptionalString(row.identity_id, 'identity_id'),
    callerId: expectOptionalString(row.caller_id, 'caller_id'),
    kind,
    reason: expectOptionalString(row.reason, 'reason'),
    correlationId: expectOptionalString(row.correlation_id, 'correlation_id'),
    actor: expectOptionalString(row.actor, 'actor'),
    sourceIp: expectOptionalString(row.source_ip, 'source_ip'),
    beforeState: expectOptionalString(row.before_state, 'before_state'),
    afterState: expectOptionalString(row.after_state, 'after_state'),
    details: row.details === undefined || row.details === null ? {} : expectRecord(row.details, 'details'),
  };
}

// ---------- 查询 ----------

/** 容量总览：快照 + 配置（config=null 表示未初始化，控制卡显示空态）。 */
export async function fetchCapacity(signal?: AbortSignal): Promise<CapacitySummaryResponse> {
  const body = expectRecord(await capacityRequest({ method: 'GET', path: '/admin/v1/capacity', signal }), '容量响应');
  return {
    snapshot: toCapacitySummary(body.snapshot),
    config: body.config === null || body.config === undefined ? null : toCapacityConfig(body.config),
    dataQuality: toDataQuality(body.data_quality, 'data_quality'),
  };
}

/**
 * 有序扩容建议：config=null 或 mode=off 时 items=[]（服务端语义，页面显示
 * 「暂无建议」）。建议是规则输出，不是精确预测。
 */
export async function fetchCapacityRecommendations(signal?: AbortSignal): Promise<RecommendationsResponse> {
  const body = expectRecord(
    await capacityRequest({ method: 'GET', path: '/admin/v1/capacity/recommendations', signal }),
    '容量建议响应',
  );
  return {
    mode: expectOneOf(body.mode, 'mode', ['off', 'manual', 'auto'] as const),
    items: expectArray(body.items, 'items').map(toRecommendationItem),
    dataQuality: toDataQuality(body.data_quality, 'data_quality'),
  };
}

/** 调整容量配置（admin）：body 至少一个配置字段 + reason 必填；响应带新配置。 */
export async function patchCapacityConfig(
  patch: CapacityConfigPatch,
  signal?: AbortSignal,
): Promise<CapacityConfig> {
  const body = expectRecord(
    await capacityRequest({ method: 'PATCH', path: '/admin/v1/capacity/config', body: { ...patch }, signal }),
    '容量配置更新响应',
  );
  if (!isRecord(body.config)) throw new AdminProtocolError('容量配置更新响应缺 config 对象');
  return toCapacityConfig(body.config);
}

/** 提交排空任务（admin）：202 受理；响应 { drain }。 */
export async function submitDrain(body: DrainRequestBody, signal?: AbortSignal): Promise<DrainTask> {
  const response = expectRecord(
    await capacityRequest({ method: 'POST', path: '/admin/v1/capacity/drain', body: { ...body }, signal }),
    '排空提交响应',
  );
  return toDrainTask(response.drain);
}

/** 排空任务列表（无分页；Pod 行带 pending，identity 行 pending=null）。 */
export async function fetchDrains(signal?: AbortSignal): Promise<DrainTask[]> {
  const body = expectRecord(await capacityRequest({ method: 'GET', path: '/admin/v1/capacity/drain', signal }), '排空列表响应');
  return expectArray(body.drains, 'drains').map(toDrainTask);
}

/** 容量事件分页查询：服务端 ORDER BY event_id DESC（最新在前）。 */
export async function fetchCapacityEvents(
  query: CapacityEventsQuery,
  signal?: AbortSignal,
): Promise<{ events: CapacityEvent[]; total: number }> {
  const wireQuery: Record<string, string> = {
    limit: String(Math.min(Math.max(1, Math.trunc(query.limit)), CAPACITY_QUERY_LIMIT_MAX)),
    offset: String(Math.max(0, Math.trunc(query.offset))),
  };
  if (query.kind !== undefined) wireQuery.kind = query.kind;
  const body = expectRecord(
    await capacityRequest({ method: 'GET', path: '/admin/v1/capacity/events', query: wireQuery, signal }),
    '容量事件响应',
  );
  return {
    events: expectArray(body.events, 'events').map(toCapacityEvent),
    total: expectNumber(body.total, 'total'),
  };
}

/**
 * 提交 Pod 扩容申请（admin）：201 回执事件。只登记扩容事件由 SRE 执行，
 * 不改变 Pod 副本——UI 必须写明这一定位。
 */
export async function submitPodScaleEvent(
  reason: string,
  signal?: AbortSignal,
): Promise<CapacityEvent> {
  const response = expectRecord(
    await capacityRequest({ method: 'POST', path: '/admin/v1/capacity/pod-scale-events', body: { reason }, signal }),
    'Pod 扩容申请响应',
  );
  return toCapacityEvent(response.event);
}
