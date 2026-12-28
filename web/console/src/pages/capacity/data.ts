// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）。
//
// 本文件承载两类 mock 实现（design 3.1「mock/live 同构」）：
// 1. 数据集模拟器：在 fixtures 上实现与服务端相同的过滤、limit/offset 切片、
//    total 计数与空结果（capacity:summary / capacity:recommendations /
//    capacity:drains / capacity:events 四键 + 容量页日池卡复用的 pool:daily）。
//    种子值与 testing/fakeAdminApi.ts 的调度/容量种子刻意同值，mock 与 fake
//    live 的投影语义可对齐，差异只在下方注明处（如 mock 无熔断事件源）。
// 2. 写操作集 mockCapacityActions：与 api/live-capacity.ts 的三个写端点
//    （PATCH config / POST drain / POST pod-scale-events）同一接口。写路径
//    没有数据集机制，与 CallersPage 的 mockCallersActions / liveCallersActions
//    同款：页面按当前数据源选用，mock 行为对齐 fakeAdminApi 的校验与 400。
import {
  AdminApiError,
  registerMock,
  type CapacityConfig,
  type CapacityConfigPatch,
  type CapacityEvent,
  type CapacityEventsQuery,
  type CapacitySummaryResponse,
  type DrainRequestBody,
  type DrainTask,
  type IdentityAggregateRow,
  type RecommendationsResponse,
} from '../../api/index.js';

/** 桩源注记（与 fakeAdminApi / 真实服务 data_quality 同值）：非 ok 表示该读数是诚实桩。 */
const STUB_QUALITY = {
  queue: 'dispatch_rejects_no_queue_subsystem',
  logins: 'login_pipeline_not_wired_stub',
  cache: 'baseline_not_established_e7_pending',
};

/** mock 容量配置：值与 fakeAdminApi 种子一致（manual / 32 / 36 / 200 / 60 …）。 */
const SEED_CONFIG: CapacityConfig = {
  mode: 'manual',
  activeTarget: 32,
  maxTotalSlots: 36,
  maxActiveIdentities: 200,
  maxNewLoginsPerHour: 60,
  maxIdentityTurnoverPercent: 20,
  scaleUpStepMax: 4,
  scaleDownStepMax: 2,
  scaleUpCooldownMs: 300_000,
  scaleDownCooldownMs: 1_200_000,
  evaluationIntervalMs: 60_000,
  dailyPool: { demand: 2160, dailyCap: 120, targetRatio: 0.75 },
  version: 7,
  updatedBy: 'admin:0a1b2c3d',
  updatedAt: '2026-12-27T13:40:00.000Z',
};

/** mock 排空种子：identity 行（无 pending）+ Pod 行（带粘滞清单），与 fake 提交后的形态一致。 */
const SEED_DRAINS: DrainTask[] = [
  {
    drainId: 1,
    scope: 'identity',
    targetId: 'seat-0155',
    reason: '缩容：低负载持续 20 分钟',
    requestedBy: 'admin:0a1b2c3d',
    requestedAt: '2026-12-27T11:15:00.000Z',
    deadlineAt: null,
    finishedAt: null,
    status: 'draining',
    pending: null,
  },
  {
    drainId: 2,
    scope: 'pod',
    targetId: 'seat-agent-7m4x',
    reason: 'Pod 内存 84%：滚动重排',
    requestedBy: 'admin:0a1b2c3d',
    requestedAt: '2026-12-27T10:02:00.000Z',
    deadlineAt: '2026-12-27T10:12:00.000Z',
    finishedAt: null,
    status: 'draining',
    pending: [
      { identityId: 'seat-0162', inflight: 1, stickyCount: 3 },
      { identityId: 'seat-0170', inflight: 0, stickyCount: 2 },
    ],
  },
];

/** mock 容量事件种子：三类 kind 各一条（config / drain / pod-scale），id 升序。 */
function seedEvents(): CapacityEvent[] {
  return [
    {
      eventId: 3,
      ts: '2026-12-27T13:40:00.000Z',
      identityId: null,
      callerId: null,
      kind: 'capacity_config_updated',
      reason: '人工：active 28 → 32',
      correlationId: 'req_mock_cap1',
      actor: 'admin:0a1b2c3d',
      sourceIp: '10.0.0.9',
      beforeState: 'manual',
      afterState: 'manual',
      details: { before: { activeTarget: 28 }, after: { activeTarget: 32 }, version: 7 },
    },
    {
      eventId: 2,
      ts: '2026-12-27T11:40:00.000Z',
      identityId: 'seat-0148',
      callerId: null,
      kind: 'drain_finished',
      reason: '低负载缩容排空完成',
      correlationId: 'req_mock_cap2',
      actor: null,
      sourceIp: null,
      beforeState: 'draining',
      afterState: 'completed',
      details: { scope: 'identity', target: 'seat-0148' },
    },
    {
      eventId: 1,
      ts: '2026-12-27T10:02:00.000Z',
      identityId: null,
      callerId: null,
      kind: 'pod_scale_requested',
      reason: 'Pod 内存 84%，申请扩容',
      correlationId: 'req_mock_cap3',
      actor: 'admin:0a1b2c3d',
      sourceIp: '10.0.0.9',
      beforeState: null,
      afterState: null,
      details: { note: 'advisory-only; seat-router does not scale pods (SRE handles the request)' },
    },
  ];
}

/**
 * mock 会话态：模块级可变（写操作改它，随后的读操作看到新值）。vitest 每个测试
 * 文件独立模块实例，跨文件不串扰；同文件内多个用例顺序共享时在测试里自行考虑。
 */
const mock = {
  config: { ...SEED_CONFIG },
  drains: SEED_DRAINS.map((row) => ({ ...row, pending: row.pending?.map((p) => ({ ...p })) ?? null })),
  events: seedEvents(),
  drainSeq: SEED_DRAINS.length,
  eventSeq: 3,
};

function nowIso(): string {
  return new Date().toISOString();
}

/** 400 invalid_capacity_params（与服务端同码，消息写明具体原因供回显）。 */
function capacityRejection(message: string): AdminApiError {
  return new AdminApiError(400, 'invalid_capacity_params', 'req_mock', message);
}

/** 容量快照 mock：active_target 跟随 mock config（与 fake 后端同语义）。 */
function summaryBody(): CapacitySummaryResponse {
  const snapshot: CapacitySummaryResponse['snapshot'] = {
    collectedAt: nowIso(),
    slotCapacity: {
      total: mock.config.maxTotalSlots,
      perPod: { 'seat-agent-7c9f': 12, 'seat-agent-7d2k': 12, 'seat-agent-7m4x': 12 },
    },
    activeTarget: mock.config.activeTarget,
    actualActive: 32,
    // 七态全量含 0；reserve 数量沿用原 fixtures 的 3,842（储备不占槽位）。
    stateCounts: { reserve: 3842, cold: 2, warm_idle: 19, busy: 10, rate_limited: 1, cooldown: 2, frozen: 1 },
    dispatchableConcurrency: 13,
    queueDepth: 4,
    dispatchWaitP95Ms: 6200,
    slotUtilization: 0.82,
    inflightTotal: 59,
    reserve: 3842,
    loginsLastHour: 12,
    loginFailureRate: 0,
    stickyBindings: 6,
    rebindsLastHour: 2,
    dataQuality: { ...STUB_QUALITY },
  };
  return {
    snapshot,
    config: { ...mock.config, dailyPool: mock.config.dailyPool === null ? null : { ...mock.config.dailyPool } },
    dataQuality: { ...STUB_QUALITY },
  };
}

/** 建议模拟器：与 fakeAdminApi 同逻辑；mock 无熔断事件源，恒不含 hold 分支。 */
function recommendationsBody(): RecommendationsResponse {
  const items: RecommendationsResponse['items'] = [];
  if (mock.config.mode !== 'off') {
    const step = mock.config.scaleUpStepMax;
    const withinLimit = mock.config.activeTarget + step <= mock.config.maxActiveIdentities;
    items.push({
      action: 'raise_active_target',
      suggestedStep: step,
      reason: `排队会话存在且可派并发余量不足：建议激活目标 +${step}`,
      blockedBy: withinLimit
        ? [{ ok: true }]
        : [{ ok: false, code: 'exceeds_max_active_identities', reason: `max_active_identities=${mock.config.maxActiveIdentities}` }],
    });
  }
  return { mode: mock.config.mode, items, dataQuality: { ...STUB_QUALITY } };
}

/** 事件分页模拟器：kind 过滤 + event_id 倒序 + offset/limit 切片 + total（服务端同模型）。 */
function simulateEventPage(rows: CapacityEvent[], query: CapacityEventsQuery): { events: CapacityEvent[]; total: number } {
  const filtered = query.kind === undefined ? rows : rows.filter((row) => row.kind === query.kind);
  const sorted = [...filtered].sort((a, b) => b.eventId - a.eventId);
  return {
    events: sorted.slice(query.offset, query.offset + query.limit).map((row) => ({ ...row, details: { ...row.details } })),
    total: filtered.length,
  };
}

function appendEvent(event: Omit<CapacityEvent, 'eventId' | 'ts' | 'correlationId' | 'sourceIp'>): CapacityEvent {
  mock.eventSeq += 1;
  const row: CapacityEvent = { ...event, eventId: mock.eventSeq, ts: nowIso(), correlationId: `req_mock_${mock.eventSeq}`, sourceIp: '10.0.0.9' };
  mock.events.push(row);
  return { ...row, details: { ...row.details } };
}

// ---------- 写操作集（mock 分支，页面按数据源选用） ----------

/**
 * 容量页写操作集：与 api/live-capacity.ts 的 patchCapacityConfig / submitDrain /
 * submitPodScaleEvent 同形（页面在 live 分支直接包这三个函数）。行为对齐
 * fakeAdminApi 与服务端 zod：reason 必填、mode=auto 400（E4/E7）、
 * active_target 越上限 400、成功后 config version 自增并追加事件。
 */
export interface CapacityActions {
  /** 应用容量配置调整（含激活目标）；400 时抛 AdminApiError 供错误条回显 reason。 */
  applyConfig: (patch: CapacityConfigPatch) => Promise<CapacityConfig>;
  /** 提交排空任务；202 受理语义（mock 直接返回新任务行）。 */
  submitDrain: (body: DrainRequestBody) => Promise<DrainTask>;
  /** 提交 Pod 扩容申请：只登记事件，不改变 Pod 副本。 */
  submitPodScale: (reason: string) => Promise<CapacityEvent>;
}

function requireReason(reason: string): void {
  if (typeof reason !== 'string' || reason.length < 1 || reason.length > 512) {
    throw new AdminApiError(422, 'invalid_request_body', 'req_mock', 'request body must contain a reason (1..512 chars)');
  }
}

export const mockCapacityActions: CapacityActions = {
  async applyConfig(patch) {
    await Promise.resolve();
    requireReason(patch.reason);
    // CapacityConfigPatch 类型已把 mode 收窄为 off|manual；这里仍按服务端行为
    // 拦 auto（与 fakeAdminApi 同消息），防御绕过类型的调用方。
    if ((patch.mode as string) === 'auto') {
      throw capacityRejection("mode 'auto' is not available: E4/E7 calibration pending (scale windows and cache baseline not established)");
    }
    const before = mock.config.activeTarget;
    const beforeMode = mock.config.mode;
    if (patch.activeTarget !== undefined) {
      if (!Number.isInteger(patch.activeTarget) || patch.activeTarget < 0) {
        throw capacityRejection('activeTarget must be a non-negative integer');
      }
      if (patch.activeTarget > mock.config.maxActiveIdentities) {
        throw capacityRejection(`active_target exceeds max_active_identities (${mock.config.maxActiveIdentities})`);
      }
      mock.config.activeTarget = patch.activeTarget;
    }
    if (patch.mode !== undefined) mock.config.mode = patch.mode;
    mock.config.version += 1;
    mock.config.updatedBy = 'admin:0a1b2c3d';
    mock.config.updatedAt = nowIso();
    appendEvent({
      identityId: null,
      callerId: null,
      kind: 'capacity_config_updated',
      reason: patch.reason,
      actor: 'admin:0a1b2c3d',
      beforeState: beforeMode,
      afterState: mock.config.mode,
      details: { before: { activeTarget: before }, after: { activeTarget: mock.config.activeTarget }, version: mock.config.version },
    });
    return { ...mock.config };
  },

  async submitDrain(body) {
    await Promise.resolve();
    requireReason(body.reason);
    mock.drainSeq += 1;
    const row: DrainTask =
      body.scope === 'pod'
        ? {
            drainId: mock.drainSeq,
            scope: 'pod',
            targetId: body.podId,
            reason: body.reason,
            requestedBy: 'admin:0a1b2c3d',
            requestedAt: nowIso(),
            deadlineAt: new Date(Date.now() + body.timeoutMs).toISOString(),
            finishedAt: null,
            status: 'draining',
            pending: [{ identityId: 'seat-0162', inflight: 1, stickyCount: 3 }],
          }
        : {
            drainId: mock.drainSeq,
            scope: 'identity',
            targetId: body.identityId,
            reason: body.reason,
            requestedBy: 'admin:0a1b2c3d',
            requestedAt: nowIso(),
            deadlineAt: null,
            finishedAt: null,
            status: 'draining',
            pending: null,
          };
    if (row.targetId.length === 0) throw capacityRejection('drain target is required');
    mock.drains.push(row);
    appendEvent({
      identityId: body.scope === 'identity' ? body.identityId : null,
      callerId: null,
      kind: 'drain_requested',
      reason: body.reason,
      actor: 'admin:0a1b2c3d',
      beforeState: null,
      afterState: 'draining',
      details: { scope: row.scope, target: row.targetId },
    });
    return { ...row, pending: row.pending === null ? null : row.pending.map((p) => ({ ...p })) };
  },

  async submitPodScale(reason) {
    await Promise.resolve();
    requireReason(reason);
    return appendEvent({
      identityId: null,
      callerId: null,
      kind: 'pod_scale_requested',
      reason,
      actor: 'admin:0a1b2c3d',
      beforeState: null,
      afterState: null,
      details: { note: 'advisory-only; seat-router does not scale pods (SRE handles the request)' },
    });
  },
};

// ---------- 数据集注册（mock 模式经 loadDataset 查这里） ----------

registerMock('capacity:summary', async () => summaryBody());

registerMock('capacity:recommendations', async () => recommendationsBody());

registerMock('capacity:drains', async () =>
  mock.drains.map((row) => ({ ...row, pending: row.pending === null ? null : row.pending.map((p) => ({ ...p })) })),
);

registerMock('capacity:events', async (query) => simulateEventPage(mock.events, (query ?? { limit: 50, offset: 0 }) as CapacityEventsQuery));

/**
 * 容量页日池统计卡复用台账 daily 聚合（loadPoolDaily 的数据集键归坐席池页），
 * 这里登记本页测试可独立运行的种子；整页 mock 下后注册的坐席池 data.ts 会
 * 覆盖本条，两者都是 IdentityAggregateRow[] 形态。
 */
const MOCK_DAILY: IdentityAggregateRow[] = [
  {
    identityId: 'seat-0162',
    ledgerKind: 'daily',
    windowStart: '2026-12-27T00:00:00.000Z',
    model: 'agy-gemini-5-flash',
    attemptsCount: 58,
    successCount: 55,
    failedCount: 3,
    queryCount: 112,
    status429Count: 2,
    status403Count: 0,
    promptTokens: '412000',
    candidatesTokens: '98000',
    thoughtsTokens: '45000',
    cachedTokens: '260000',
    totalTokens: '555000',
    lastUsedAt: '2026-12-27T13:38:00.000Z',
  },
  {
    identityId: 'seat-0170',
    ledgerKind: 'daily',
    windowStart: '2026-12-27T00:00:00.000Z',
    model: 'agy-gemini-5-flash',
    attemptsCount: 61,
    successCount: 58,
    failedCount: 3,
    queryCount: 104,
    status429Count: 1,
    status403Count: 0,
    promptTokens: '398000',
    candidatesTokens: '88000',
    thoughtsTokens: '41000',
    cachedTokens: '244000',
    totalTokens: '527000',
    lastUsedAt: '2026-12-27T13:41:00.000Z',
  },
];

registerMock('pool:daily', async () => MOCK_DAILY.map((row) => ({ ...row })));
