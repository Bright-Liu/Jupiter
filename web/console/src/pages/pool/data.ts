import type { IdentityState } from '@jupiter/contracts';

import {
  getApiMode,
  registerMock,
  type IdentityAdminRow,
  type IdentityAggregateRow,
  type PoolData,
  type SchedulingEventRow,
  type SchedulingEventsQuery,
  type SchedulingStateQuery,
  type SchedulingStateRow,
} from '../../api/index.js';

/**
 * 坐席池页 fixtures（假数据，形态对齐原型 tab-pool 六子视图）。
 * 身份状态一律用 contracts 七态枚举值，展示名取 IDENTITY_STATE_LABELS。
 *
 * complete-console-operations task 2.2：在岗/冷却中/冻结三子视图与生命周期事件改走
 * 服务端分页数据集（api/console-data.ts 的 loadPoolState/loadPoolIdentities/
 * loadPoolDaily/loadPoolLifecycleEvents）。本文件在 POOL fixtures 上派生四个数据集
 * 的 mock 模拟器：过滤、identity_id/event_id 排序、limit/offset 切片、total 与空结果
 * 语义与 seat-router 的 scheduling-schemas.ts 同口径（参考 api/ledger-mock.ts 的
 * simulateAttemptsQuery），mock/live 是同一查询模型，POOL 数值不改。
 *
 * 另导出两个 gap loader（live 无端点返回 null，页面渲染块级占位；mock 返回 fixtures
 * 派生值）：CD 截止分布与日池 cap。getApiMode 只在数据层出现，页面组件不读模式。
 */

/** 原型在岗列表 6 行 + 补充演示行，保证分页可翻页。 */
const ACTIVE_BASE: PoolData['active'] = [
  { id: 'seat-0187', pod: '7c9f', slot: '03', state: 'busy', weekUsedUsd: 6.92, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 134, sessions: 1, rate429: 0, verdict: '预警 B', verdictTone: 'cd', action: 'swap' },
  { id: 'seat-0203', pod: '7c9f', slot: '07', state: 'busy', weekUsedUsd: 7.5, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 151, sessions: 0, rate429: 0, verdict: '用完 A', verdictTone: 'frozen', action: 'wait-exit' },
  { id: 'seat-0211', pod: '7d2k', slot: '01', state: 'warm_idle', weekUsedUsd: 5.1, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 62, sessions: 2, rate429: 0, verdict: '正常', verdictTone: 'cold', action: 'swap' },
  { id: 'seat-0219', pod: '7d2k', slot: '05', state: 'warm_idle', weekUsedUsd: 2.3, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 48, sessions: 0, rate429: 0, verdict: '正常', verdictTone: 'cold', action: 'swap' },
  { id: 'seat-0234', pod: '7m4x', slot: '09', state: 'rate_limited', weekUsedUsd: 4.8, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 100, sessions: 0, rate429: 2, verdict: '冷却 8m', verdictTone: 'cold', action: 'release' },
  { id: 'seat-0240', pod: '7m4x', slot: '11', state: 'cold', weekUsedUsd: 0, weekCapUsd: 7.5, hourlyBucketKnown: false, durationMinutes: 6, sessions: 0, rate429: 0, verdict: '刚登入', verdictTone: 'cold', action: 'swap' },
];

function extraActive(count: number): PoolData['active'] {
  const states: IdentityState[] = ['busy', 'warm_idle', 'cold'];
  return Array.from({ length: count }, (_, i) => {
    const used = Math.round((1 + (i % 6)) * 1.1 * 100) / 100;
    return {
      id: `seat-0${250 + i}`,
      pod: ['7c9f', '7d2k', '7m4x'][i % 3],
      slot: String(1 + (i % 12)).padStart(2, '0'),
      state: states[i % 3],
      weekUsedUsd: used,
      weekCapUsd: 7.5,
      hourlyBucketKnown: false,
      durationMinutes: 15 + i * 7,
      sessions: i % 3,
      rate429: i % 4 === 0 ? 1 : 0,
      verdict: '正常',
      verdictTone: 'cold' as const,
      action: 'swap' as const,
    };
  });
}

const DAILY_BASE: PoolData['dailyPool'] = [
  { id: 'seat-u011', used: 87, cap: 120, sessions: 3, rate429: 0, status: '可用', statusTone: 'warm', recovery: '—' },
  { id: 'seat-u014', used: 54, cap: 120, sessions: 2, rate429: 0, status: '可用', statusTone: 'warm', recovery: '—' },
  { id: 'seat-u019', used: 96, cap: 120, sessions: 2, rate429: 0, status: '可用', statusTone: 'warm', recovery: '—' },
  { id: 'seat-u023', used: 120, cap: 120, sessions: 1, rate429: 0, status: '当日耗尽', statusTone: 'frozen', recovery: '次日 00:00' },
  { id: 'seat-u027', used: 120, cap: 120, sessions: 0, rate429: 0, status: '当日耗尽', statusTone: 'frozen', recovery: '次日 00:00' },
  { id: 'seat-u031', used: 33, cap: 120, sessions: 1, rate429: 1, status: '限速冷却 6m', statusTone: 'cool', recovery: '约 4m 后' },
];

function extraDaily(count: number): PoolData['dailyPool'] {
  return Array.from({ length: count }, (_, i) => {
    const used = 10 + i * 9;
    const exhausted = used >= 120;
    return {
      id: `seat-u0${40 + i}`,
      used: Math.min(used, 120),
      cap: 120,
      sessions: i % 2,
      rate429: 0,
      status: exhausted ? '当日耗尽' : '可用',
      statusTone: exhausted ? ('frozen' as const) : ('warm' as const),
      recovery: exhausted ? '次日 00:00' : '—',
    };
  });
}

const RESERVE_BASE: PoolData['reserve'] = [
  { id: 'seat-0301', kind: '专用服务账号', dept: '平台组', licenseExpiry: '2027-01-15', licenseExpiring: false, lastCooldownEnd: '从未登入', exhaustedCycles: 0, warmup: '通过', warmupTone: 'warm', tags: ['首批'] },
  { id: 'seat-0302', kind: '专用服务账号', dept: '平台组', licenseExpiry: '2027-01-15', licenseExpiring: false, lastCooldownEnd: '从未登入', exhaustedCycles: 0, warmup: '通过', warmupTone: 'warm', tags: ['首批'] },
  { id: 'seat-0104', kind: '专用服务账号', dept: '数据组', licenseExpiry: '2027-01-15', licenseExpiring: false, lastCooldownEnd: '12-22 09:00', exhaustedCycles: 1, warmup: '通过', warmupTone: 'warm', tags: [] },
  { id: 'seat-0112', kind: '员工自愿坐席', dept: '搜索组', licenseExpiry: '2027-03-01', licenseExpiring: false, lastCooldownEnd: '12-22 09:00', exhaustedCycles: 1, warmup: '待验证', warmupTone: 'cool', tags: ['自愿'] },
  { id: 'seat-0088', kind: '专用服务账号', dept: '平台组', licenseExpiry: '2027-01-02', licenseExpiring: true, lastCooldownEnd: '12-21 14:00', exhaustedCycles: 3, warmup: '失败：许可', warmupTone: 'frozen', tags: ['许可将到期'] },
];

function extraReserve(count: number): PoolData['reserve'] {
  return Array.from({ length: count }, (_, i) => ({
    id: `seat-03${String(10 + i).padStart(2, '0')}`,
    kind: i % 4 === 0 ? '员工自愿坐席' : '专用服务账号',
    dept: ['平台组', '数据组', '搜索组'][i % 3],
    licenseExpiry: '2027-01-15',
    licenseExpiring: false,
    lastCooldownEnd: '从未登入',
    exhaustedCycles: 0,
    warmup: '通过',
    warmupTone: 'warm' as const,
    tags: [],
  }));
}

const COOLDOWN_BASE: PoolData['cooldown'] = [
  { id: 'seat-0091', exitedAt: '14:02', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-29 09:14', remaining: '6d 19h', cdSource: 'official', status: '等冷却', statusTone: 'cd' },
  { id: 'seat-0092', exitedAt: '13:47', reason: '用完 C · 429', consumedUsd: '$7.61', cooldownUntil: '12-29 09:14', remaining: '6d 19h', cdSource: 'official', status: '等冷却', statusTone: 'cd' },
  { id: 'seat-0055', exitedAt: '12-21 16:30', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-28 16:30', remaining: '5d 2h', cdSource: 'fallback', status: '等冷却', statusTone: 'cd' },
  { id: 'seat-0061', exitedAt: '12-15 10:02', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-22 10:02', remaining: '已到期', cdSource: 'official', status: '预热中', statusTone: 'busy' },
  { id: 'seat-0067', exitedAt: '12-15 11:20', reason: '用完 A', consumedUsd: '$7.50', cooldownUntil: '12-22 11:20', remaining: '已到期', cdSource: 'official', status: '预热通过 → 储备', statusTone: 'warm' },
];

function extraCooldown(count: number): PoolData['cooldown'] {
  return Array.from({ length: count }, (_, i) => ({
    id: `seat-00${70 + i}`,
    exitedAt: `12-${String(15 + (i % 5)).padStart(2, '0')} 0${i % 9}:1${i % 6}`,
    reason: '用完 A',
    consumedUsd: '$7.50',
    cooldownUntil: `12-${String(22 + (i % 6)).padStart(2, '0')} 09:14`,
    remaining: `${3 + (i % 5)}d ${i % 20}h`,
    cdSource: i % 3 === 0 ? ('fallback' as const) : ('official' as const),
    status: '等冷却',
    statusTone: 'cd' as const,
  }));
}

export const POOL: PoolData = {
  active: [...ACTIVE_BASE, ...extraActive(6)],
  dailyPool: [...DAILY_BASE, ...extraDaily(6)],
  reserve: [...RESERVE_BASE, ...extraReserve(7)],
  cooldown: [...COOLDOWN_BASE, ...extraCooldown(7)],
  frozen: [
    { id: 'seat-0031', type: 'tos', triggeredAt: '12-21 22:31', reason: 'TOS_VIOLATION（演练）', credentialVolume: '已删除', googleSession: '已吊销' },
    { id: 'seat-0044', type: 'admin', triggeredAt: '12-20 10:00', reason: '人工停用：许可转移', credentialVolume: '已删除', googleSession: '已吊销' },
  ],
  lifecycle: {
    identityId: 'seat-0104',
    cycles: [
      { period: '第 4 周', loginAt: '12-15 09:02', duration: '2h 20m', consumedUsd: '$7.50', exitReason: '用完 A', cdUntil: '12-22 09:14', warmup: '通过' },
      { period: '第 3 周', loginAt: '12-08 09:01', duration: '2h 45m', consumedUsd: '$7.50', exitReason: '用完 A', cdUntil: '12-15 09:14', warmup: '通过' },
      { period: '第 2 周', loginAt: '12-01 09:03', duration: '2h 10m', consumedUsd: '$7.48', exitReason: '用完 C', cdUntil: '12-08 09:14', warmup: '通过' },
      { period: '第 1 周', loginAt: '11-24 09:00', duration: '3h 05m', consumedUsd: '$7.50', exitReason: '用完 A', cdUntil: '12-01 09:14', warmup: '通过' },
    ],
    cdDistribution: [
      { until: '周二 09:14', count: 118, meaning: '全部落在同一时刻' },
      { until: '其他时刻', count: 0, meaning: '' },
    ],
    uniformCdSignal: true,
  },
};

registerMock('pool', async () => POOL);

// ---------- 数据集模拟器（task 2.2：mock/live 同构，语义对齐 scheduling-schemas.ts） ----------

/** fixtures 紧凑时刻（'12-29 09:14'）→ 本年 ISO 串；仅 mock 派生用，fixtures 数值不改。 */
function fixtureIso(compact: string): string {
  const [md, hm] = compact.split(' ');
  const [mm, dd] = (md ?? '').split('-');
  return hm !== undefined ? `2026-${mm}-${dd}T${hm}:00.000Z` : compact;
}

/** 身份登记行上没有 fixtures 来源的字段取演示占位值（与 testing/fakeAdminApi 种子同风格）。 */
function mockIdentityBase(id: string): Pick<IdentityAdminRow, 'channel' | 'projectRef' | 'credentialRef' | 'allowedModels' | 'maxConcurrency' | 'createdAt' | 'updatedAt'> {
  return {
    channel: 'channel2',
    projectRef: 'projects/jupiter-seat',
    credentialRef: `kms://seats/${id}`,
    allowedModels: ['agy-gemini-5-flash'],
    maxConcurrency: 2,
    createdAt: '2026-12-18T01:00:00.000Z',
    updatedAt: '2026-12-26T06:00:00.000Z',
  };
}

/**
 * 调度状态视图 fixtures：POOL.active（占槽位四态）、POOL.cooldown（state=cooldown）、
 * POOL.frozen（state=frozen）派生；DTO 有而 fixtures 无的列投影为 null（页面显示「—」，
 * 不编造）。dailyPool 行是一次性日池计数，不进调度状态视图。
 */
const MOCK_STATE_ROWS: SchedulingStateRow[] = [
  ...POOL.active.map((r): SchedulingStateRow => ({
    identityId: r.id,
    channel: 'channel2',
    state: r.state,
    pod: r.pod,
    inflight: r.sessions,
    maxConcurrency: null,
    allowedModels: null,
    cooldownUntil: null,
    quotaExhausted: r.verdict.includes('用完'),
    lastErrorClass: r.state === 'rate_limited' ? 'RATE_LIMIT_EXCEEDED' : null,
  })),
  ...POOL.cooldown.map((r): SchedulingStateRow => ({
    identityId: r.id,
    channel: 'channel2',
    state: 'cooldown',
    pod: null,
    inflight: null,
    maxConcurrency: null,
    allowedModels: null,
    cooldownUntil: fixtureIso(r.cooldownUntil),
    quotaExhausted: r.reason.startsWith('用完'),
    lastErrorClass: null,
  })),
  ...POOL.frozen.map((r): SchedulingStateRow => ({
    identityId: r.id,
    channel: 'channel2',
    state: 'frozen',
    pod: null,
    inflight: null,
    maxConcurrency: null,
    allowedModels: null,
    cooldownUntil: null,
    quotaExhausted: null,
    lastErrorClass: null,
  })),
];

/** 身份全量 fixtures：/admin/v1/identities 无过滤参数，返回全部登记身份（含运行态合并列）。 */
const MOCK_IDENTITIES: IdentityAdminRow[] = [
  ...POOL.active.map((r): IdentityAdminRow => ({
    ...mockIdentityBase(r.id),
    identityId: r.id,
    enabled: true,
    tosFrozen: false,
    cooldownUntil: null,
    quotaExhausted: r.verdict.includes('用完'),
    notes: null,
    state: r.state,
    pod: r.pod,
    inflight: r.sessions,
  })),
  ...POOL.reserve.map((r): IdentityAdminRow => ({
    ...mockIdentityBase(r.id),
    identityId: r.id,
    enabled: true,
    tosFrozen: false,
    cooldownUntil: null,
    quotaExhausted: false,
    notes: null,
    state: 'reserve',
    pod: null,
    inflight: null,
  })),
  ...POOL.cooldown.map((r): IdentityAdminRow => ({
    ...mockIdentityBase(r.id),
    identityId: r.id,
    enabled: true,
    tosFrozen: false,
    cooldownUntil: fixtureIso(r.cooldownUntil),
    quotaExhausted: r.reason.startsWith('用完'),
    notes: null,
    state: 'cooldown',
    pod: null,
    inflight: null,
  })),
  ...POOL.frozen.map((r): IdentityAdminRow => ({
    ...mockIdentityBase(r.id),
    identityId: r.id,
    enabled: false,
    tosFrozen: r.type === 'tos',
    cooldownUntil: null,
    quotaExhausted: false,
    notes: r.reason,
    state: 'frozen',
    pod: null,
    inflight: null,
  })),
];

/** 冻结事件 fixtures：POOL.frozen 派生（触发时间/原因供冻结行关联，after_state=frozen）。 */
const MOCK_EVENTS: SchedulingEventRow[] = POOL.frozen.map((r, i): SchedulingEventRow => ({
  eventId: i + 1,
  ts: fixtureIso(r.triggeredAt),
  identityId: r.id,
  callerId: null,
  kind: r.type === 'tos' ? 'tos_403' : 'admin_locked',
  reason: r.reason,
  correlationId: `req_mock_ev${i + 1}`,
  actor: r.type === 'tos' ? 'fault-handler' : 'admin:0a1b2c3d',
  sourceIp: null,
  beforeState: 'busy',
  afterState: 'frozen',
  details: {},
}));

/** 日池台账聚合 fixtures：POOL.dailyPool 派生（used→queryCount、sessions→attempts、rate429→429）。 */
const MOCK_DAILY: IdentityAggregateRow[] = POOL.dailyPool.map((r): IdentityAggregateRow => ({
  identityId: r.id,
  ledgerKind: 'daily',
  windowStart: '2026-12-28T00:00:00.000Z',
  model: 'agy-gemini-5-flash',
  attemptsCount: r.sessions,
  successCount: Math.max(0, r.sessions - r.rate429),
  failedCount: r.rate429,
  queryCount: r.used,
  status429Count: r.rate429,
  status403Count: 0,
  promptTokens: '0',
  candidatesTokens: '0',
  thoughtsTokens: '0',
  cachedTokens: '0',
  totalTokens: '0',
  lastUsedAt: null,
}));

/**
 * pool:state 模拟器：identity_id/state/channel 精确过滤 + identity_id 升序 +
 * limit/offset 切片与 total（服务端 zod：limit 1..200 缺省 50）。
 */
export function simulatePoolState(
  rows: SchedulingStateRow[],
  query: SchedulingStateQuery,
): { rows: SchedulingStateRow[]; total: number } {
  const filtered = rows.filter((row) => {
    if (query.identityId !== undefined && row.identityId !== query.identityId) return false;
    if (query.state !== undefined && row.state !== query.state) return false;
    if (query.channel !== undefined && row.channel !== query.channel) return false;
    return true;
  });
  const sorted = [...filtered].sort((a, b) => (a.identityId < b.identityId ? -1 : a.identityId > b.identityId ? 1 : 0));
  const limit = Math.min(Math.max(1, Math.trunc(query.limit)), 200);
  const offset = Math.max(0, Math.trunc(query.offset));
  return { rows: sorted.slice(offset, offset + limit), total: filtered.length };
}

/** pool:events 模拟器：identity_id/kind 精确过滤 + event_id 升序 + limit/offset 切片与 total。 */
export function simulatePoolEvents(
  rows: SchedulingEventRow[],
  query: SchedulingEventsQuery,
): { events: SchedulingEventRow[]; total: number } {
  const filtered = rows.filter((row) => {
    if (query.identityId !== undefined && row.identityId !== query.identityId) return false;
    if (query.kind !== undefined && row.kind !== query.kind) return false;
    return true;
  });
  const sorted = [...filtered].sort((a, b) => a.eventId - b.eventId);
  const limit = Math.min(Math.max(1, Math.trunc(query.limit)), 200);
  const offset = Math.max(0, Math.trunc(query.offset));
  return { events: sorted.slice(offset, offset + limit), total: filtered.length };
}

registerMock('pool:state', async (query) => simulatePoolState(MOCK_STATE_ROWS, (query ?? {}) as SchedulingStateQuery));
registerMock('pool:identities', async () => MOCK_IDENTITIES);
registerMock('pool:daily', async () => MOCK_DAILY);
registerMock('pool:events', async (query) => simulatePoolEvents(MOCK_EVENTS, (query ?? {}) as SchedulingEventsQuery));

// ---------- gap loaders（live 无端点返回 null → 页面渲染块级占位；mock 返回 fixtures 派生值） ----------

/** 生命周期块 · CD 截止分布与「按项目算信号」的数据形状。 */
export interface PoolCdGap {
  cdDistribution: PoolData['lifecycle']['cdDistribution'];
  uniformCdSignal: boolean;
}

/**
 * CD 截止时刻分布（design 4.2）：全量聚合端点缺失期间 live 返回显式 null，页面渲染
 * MissingDataSource（承接 complete-ledger-pipeline / add-seat-pool-scheduling），
 * 禁止用 state/events 单页数据计算「全部同一时刻」这类总体结论；mock 仍由
 * POOL.lifecycle 供数，保证原型评审不丢。
 */
export function loadPoolCdGap(): Promise<PoolCdGap | null> {
  if (getApiMode() === 'live') {
    return Promise.resolve(null);
  }
  return Promise.resolve({
    cdDistribution: POOL.lifecycle.cdDistribution,
    uniformCdSignal: POOL.lifecycle.uniformCdSignal,
  });
}

/**
 * 日池单身份上限（capacity config.daily_pool.dailyCap 的投影源）：本页未接 capacity
 * summary 数据集，live 无来源返回 null（cap 列显示「—」并注 E8）；mock 取 POOL.dailyPool
 * fixtures 的 cap。
 */
export function loadPoolDailyCap(): Promise<Record<string, number> | null> {
  if (getApiMode() === 'live') {
    return Promise.resolve(null);
  }
  return Promise.resolve(Object.fromEntries(POOL.dailyPool.map((r) => [r.id, r.cap])));
}
