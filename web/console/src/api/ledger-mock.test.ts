import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Channel1LedgerEvent, Channel2LedgerEvent, LedgerEvent } from '@jupiter/contracts';

import { resetAdminSession, setAdminToken } from './admin-session.js';
import { BackendNotReadyError } from './live.js';
import { resetMockRegistry } from './registry.js';
import type {
  AttemptRow,
  IdentityAggregateRow,
  ReconciliationRow,
} from './types.js';
import { ADMIN_TOKEN, installFakeLedgerApi, type FakeLedgerApi, type FakeWireAttempt } from '../testing/fakeLedgerApi.js';

/**
 * 台账数据集 mock 模拟器（add-console-ledger-live task 5）。
 *
 * 核心用例是 mock 与 live 的同构：同一份 6 事件 fixtures，mock 路径由
 * simulateAttemptsQuery 现算，live 路径由 fakeLedgerApi（对齐 seat-ledger
 * 服务端行为的替身）应答，两边对同一查询必须给出相同行集（items.length、
 * total、首行 correlationId）——防的是两边筛选/排序语义漂移。
 */

// ---------- 测试事件 fixtures：6 条，channel1/channel2、success/failed 混合 ----------

interface Ch2Spec {
  correlationId: string;
  callerId: string;
  model: string;
  identityId: string;
  status: 'success' | 'failed';
  attemptNo: number;
  switchedIdentity: boolean;
  receivedAt: string;
}

function ch2Event(spec: Ch2Spec): Channel2LedgerEvent {
  return {
    channel: 'channel2',
    correlation: { caller_id: spec.callerId, correlation_id: spec.correlationId, model: spec.model },
    seat: {
      identity_id: spec.identityId,
      scope: 'jupiter-ge-pool',
      pod: 'seat-agent-7c9f',
      slot: 3,
      internal_session_id: `acp-sess-${spec.correlationId}`,
    },
    result: {
      status: spec.status,
      error_class: null,
      switched_identity: spec.switchedIdentity,
      attempt_no: spec.attemptNo,
      first_chunk_ms: spec.status === 'success' ? 1800 : null,
      total_ms: spec.status === 'success' ? 42000 : 400,
    },
    time: {
      received_at: spec.receivedAt,
      started_at: spec.receivedAt,
      finished_at: spec.receivedAt,
      window_reset_at: null,
    },
    usage: {
      prompt_tokens: 18204,
      candidates_tokens: 1372,
      thoughts_tokens: 412,
      cached_tokens: 12935,
      total_tokens: 19576,
      quotatype: 'seat-included',
    },
  };
}

interface Ch1Spec {
  correlationId: string;
  callerId: string;
  model: string;
  status: 'success' | 'failed';
  receivedAt: string;
}

function ch1Event(spec: Ch1Spec): Channel1LedgerEvent {
  return {
    channel: 'channel1',
    correlation: { caller_id: spec.callerId, correlation_id: spec.correlationId, model: spec.model },
    seat: {
      identity_id: 'ge-user-pool-011',
      scope: 'jupiter-assistant-pool',
      pod: null,
      slot: null,
      internal_session_id: 'ge-sess-a1b2',
    },
    result: {
      status: spec.status,
      error_class: null,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: 900,
      total_ms: spec.status === 'success' ? 6000 : 200,
    },
    time: {
      received_at: spec.receivedAt,
      started_at: spec.receivedAt,
      finished_at: spec.receivedAt,
      window_reset_at: null,
    },
    usage: { query_count: 1 },
  };
}

/** mock 与 live 两条路径共用的事件集：6 条，failed 3 条。 */
const EVENTS: LedgerEvent[] = [
  ch2Event({ correlationId: 'corr-0001', callerId: 'caller-alpha', model: 'agy-gemini-2.5-pro', identityId: 'seat-001', status: 'success', attemptNo: 1, switchedIdentity: false, receivedAt: '2026-12-22T14:02:11.000+08:00' }),
  ch2Event({ correlationId: 'corr-0002', callerId: 'caller-alpha', model: 'agy-gemini-2.5-pro', identityId: 'seat-002', status: 'failed', attemptNo: 1, switchedIdentity: false, receivedAt: '2026-12-22T14:01:50.000+08:00' }),
  ch2Event({ correlationId: 'corr-0002', callerId: 'caller-alpha', model: 'agy-gemini-2.5-pro', identityId: 'seat-003', status: 'success', attemptNo: 2, switchedIdentity: true, receivedAt: '2026-12-22T14:01:51.000+08:00' }),
  ch1Event({ correlationId: 'corr-0003', callerId: 'caller-alpha', model: 'ge-assistant-carbon', status: 'success', receivedAt: '2026-12-22T13:58:03.000+08:00' }),
  ch2Event({ correlationId: 'corr-0004', callerId: 'caller-beta', model: 'agy-gemini-2.5-flash', identityId: 'seat-002', status: 'failed', attemptNo: 1, switchedIdentity: false, receivedAt: '2026-12-22T13:55:29.000+08:00' }),
  ch1Event({ correlationId: 'corr-0005', callerId: 'caller-beta', model: 'ge-assistant-hydrogen', status: 'failed', receivedAt: '2026-12-22T13:49:33.000+08:00' }),
];

/** 与事件集同世界的坐席聚合 fixtures（identities 注册用）。 */
const IDENTITIES: IdentityAggregateRow[] = [
  {
    identityId: 'seat-001',
    ledgerKind: 'daily',
    windowStart: '2026-12-22T00:00:00.000Z',
    model: 'agy-gemini-2.5-pro',
    attemptsCount: 12,
    successCount: 10,
    failedCount: 2,
    queryCount: 9,
    status429Count: 1,
    status403Count: 1,
    promptTokens: '111',
    candidatesTokens: '222',
    thoughtsTokens: '33',
    cachedTokens: '44',
    totalTokens: '555',
    lastUsedAt: '2026-12-22T23:40:00.000Z',
  },
  {
    identityId: 'seat-002',
    ledgerKind: 'weekly',
    windowStart: '2026-12-17T00:00:00.000Z',
    model: 'agy-gemini-2.5-pro',
    attemptsCount: 48,
    successCount: 44,
    failedCount: 4,
    queryCount: 0,
    status429Count: 3,
    status403Count: 1,
    promptTokens: '1200',
    candidatesTokens: '3400',
    thoughtsTokens: '500',
    cachedTokens: '600',
    totalTokens: '19576',
    lastUsedAt: null,
  },
];

/** 与事件集同世界的对账报告 fixtures（report_type 两类各一）。 */
const RECON_QUOTA_DIFF: ReconciliationRow[] = [
  {
    reportId: 'rep-qd-0001',
    reportType: 'quota_diff',
    identityId: 'seat-001',
    ledgerKind: 'daily',
    channel: 'channel1',
    model: 'agy-gemini-2.5-pro',
    windowStart: '2026-12-22T00:00:00.000Z',
    windowEnd: '2026-12-23T00:00:00.000Z',
    platformValue: '9',
    officialValue: '10',
    diffValue: '-1',
    thresholdPct: '5',
    platformRequests: 12,
    officialRequests: 12,
    platformSuccesses: 10,
    officialSuccesses: 11,
    status: 'flagged',
    note: '额度差异对账（query_count）',
    createdAt: '2026-12-23T01:00:00.000Z',
  },
];

const RECON_AGGREGATE: ReconciliationRow[] = [
  {
    reportId: 'rep-ag-0001',
    reportType: 'aggregate_check',
    identityId: null,
    ledgerKind: null,
    channel: 'channel2',
    model: 'agy-gemini-2.5-pro',
    windowStart: '2026-12-22T00:00:00.000Z',
    windowEnd: '2026-12-23T00:00:00.000Z',
    platformValue: null,
    officialValue: null,
    diffValue: null,
    thresholdPct: '5',
    platformRequests: 100,
    officialRequests: 98,
    platformSuccesses: 90,
    officialSuccesses: 90,
    status: 'ok',
    note: '聚合总量核对',
    createdAt: '2026-12-23T01:05:00.000Z',
  },
];

// ---------- AttemptRow → 替身 wire 行（ledger-client toAttemptRow 的逆映射） ----------

function rowToWire(row: AttemptRow): FakeWireAttempt {
  return {
    attempt_id: row.attemptId,
    correlation_id: row.correlationId,
    new_api_request_id: row.newApiRequestId,
    attempt_no: row.attemptNo,
    caller_id: row.callerId,
    model: row.model,
    channel: row.channel,
    identity_id: row.identityId,
    scope: row.scope,
    pod: row.pod,
    slot: row.slot,
    internal_session_id: row.internalSessionId,
    switched_identity: row.switchedIdentity,
    status: row.status,
    error_class: row.errorClass,
    query_count: row.queryCount,
    prompt_tokens: row.promptTokens,
    candidates_tokens: row.candidatesTokens,
    thoughts_tokens: row.thoughtsTokens,
    cached_tokens: row.cachedTokens,
    total_tokens: row.totalTokens,
    quotatype: row.quotatype,
    first_chunk_ms: row.firstChunkMs,
    total_ms: row.totalMs,
    received_at: row.receivedAt,
    started_at: row.startedAt,
    finished_at: row.finishedAt,
    window_reset_at: row.windowResetAt,
  };
}

/** 原地替换替身 seed 数组内容（替身按引用读取，重新赋值无效）。 */
function reseed<T>(target: T[], ...rows: T[]): void {
  target.splice(0, target.length, ...rows);
}

// ---------- 用例 ----------

let api: FakeLedgerApi | undefined;

beforeEach(() => {
  resetMockRegistry();
  resetAdminSession();
});

afterEach(() => {
  api?.uninstall();
  api = undefined;
  resetAdminSession();
  vi.unstubAllEnvs();
});

describe('mock 与 live 同构（task 5 核心）', () => {
  it('status=failed 过滤 + page=1/pageSize=5：两条路径返回相同 items.length、total 与首行 correlationId', async () => {
    const query = { status: 'failed', page: 1, pageSize: 5 } as const;

    // mock 路径：事件经 eventToAttemptRow 派生数据集，simulateAttemptsQuery 现算
    vi.stubEnv('VITE_API_MODE', 'mock');
    const { registerLedgerMockDatasets } = await import('./ledger-mock.js');
    const { loadAttempts } = await import('./ledger-data.js');
    registerLedgerMockDatasets({ events: EVENTS, identities: IDENTITIES, reconQuotaDiff: RECON_QUOTA_DIFF, reconAggregate: RECON_AGGREGATE });
    const mockResult = await loadAttempts({ ...query });

    // live 路径：同一批事件转 wire 回填替身，fakeLedgerApi 按 seat-ledger 行为应答
    vi.stubEnv('VITE_API_MODE', 'live');
    const { eventToAttemptRow } = await import('./ledger-mock.js');
    const { loadAttempts: loadAttemptsLive } = await import('./ledger-data.js');
    api = installFakeLedgerApi();
    setAdminToken(ADMIN_TOKEN);
    reseed(
      api.attempts,
      ...EVENTS.map((event) => rowToWire(eventToAttemptRow(event))),
    );
    const liveResult = await loadAttemptsLive({ ...query });

    expect(mockResult.items.length).toBeGreaterThan(0);
    expect(mockResult.items.length).toBe(liveResult.items.length);
    expect(mockResult.total).toBe(liveResult.total);
    expect(mockResult.items[0]?.correlationId).toBe(liveResult.items[0]?.correlationId);
    // 过滤语义真的生效：全部行都是 failed，且失败共 3 条
    for (const row of [...mockResult.items, ...liveResult.items]) {
      expect(row.status).toBe('failed');
    }
    expect(mockResult.total).toBe(3);
    expect(mockResult.items[0]?.correlationId).toBe('corr-0002');
  });

  it('排序语义一致：received_at DESC（receivedAt 相同并列入的行也按 attempt_id 稳定排序）', async () => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    const { registerLedgerMockDatasets } = await import('./ledger-mock.js');
    const { loadAttempts } = await import('./ledger-data.js');
    registerLedgerMockDatasets({ events: EVENTS, identities: IDENTITIES, reconQuotaDiff: RECON_QUOTA_DIFF, reconAggregate: RECON_AGGREGATE });

    vi.stubEnv('VITE_API_MODE', 'live');
    const { eventToAttemptRow } = await import('./ledger-mock.js');
    const { loadAttempts: loadAttemptsLive } = await import('./ledger-data.js');
    api = installFakeLedgerApi();
    setAdminToken(ADMIN_TOKEN);
    reseed(api.attempts, ...EVENTS.map((event) => rowToWire(eventToAttemptRow(event))));

    const query = { page: 1, pageSize: 20 } as const;
    const mockIds = (await loadAttempts({ ...query })).items.map((row) => row.attemptId);
    const liveIds = (await loadAttemptsLive({ ...query })).items.map((row) => row.attemptId);
    expect(mockIds).toEqual(liveIds);
  });
});

describe('simulateModelUsage', () => {
  it('token 列用 BigInt 求和后回字符串（对齐 pg bigint 线格式）', async () => {
    const { eventToAttemptRow, simulateModelUsage } = await import('./ledger-mock.js');
    const rows = [
      eventToAttemptRow(EVENTS[0]!),
      eventToAttemptRow(EVENTS[2]!),
    ];
    const result = simulateModelUsage(rows, { page: 1, pageSize: 20 });
    expect(result.items.length).toBe(1);
    const row = result.items[0]!;
    expect(row.model).toBe('agy-gemini-2.5-pro');
    expect(row.promptTokens).toBe(String(18204 * 2));
    expect(row.totalTokens).toBe(String(19576 * 2));
    expect(typeof row.promptTokens).toBe('string');
    expect(row.attemptsCount).toBe(2);
    expect(row.successCount).toBe(2);
    // 通道二不计查询次数
    expect(row.queryCount).toBe(0);
    expect(result.total).toBe(1);
  });

  it('排序 attemptsCount DESC、model ASC；通道一 query_count 参与求和', async () => {
    const { eventToAttemptRow, simulateModelUsage } = await import('./ledger-mock.js');
    const rows = [
      eventToAttemptRow(EVENTS[3]!), // ch1 ge-assistant-carbon, query_count 1
      eventToAttemptRow(EVENTS[0]!), // ch2 pro
      eventToAttemptRow(EVENTS[1]!), // ch2 pro
      eventToAttemptRow(EVENTS[4]!), // ch2 flash
    ];
    const result = simulateModelUsage(rows, { page: 1, pageSize: 20 });
    expect(result.items.map((row) => row.model)).toEqual([
      'agy-gemini-2.5-pro',
      'agy-gemini-2.5-flash',
      'ge-assistant-carbon',
    ]);
    expect(result.items[2]!.queryCount).toBe(1);
    expect(result.total).toBe(3);
  });
});

describe('数据集注册与未就绪语义', () => {
  it('未注册时 mock 模式 loadAttempts 拒绝 BackendNotReadyError', async () => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    const { loadAttempts } = await import('./ledger-data.js');
    await expect(loadAttempts({ page: 1, pageSize: 20 })).rejects.toBeInstanceOf(BackendNotReadyError);
  });

  it('reconciliation 按 report_type 选数据集：quota_diff 只回 quota_diff 行', async () => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    const { registerLedgerMockDatasets } = await import('./ledger-mock.js');
    const { loadReconciliation } = await import('./ledger-data.js');
    registerLedgerMockDatasets({ events: EVENTS, identities: IDENTITIES, reconQuotaDiff: RECON_QUOTA_DIFF, reconAggregate: RECON_AGGREGATE });

    const quotaDiff = await loadReconciliation({ reportType: 'quota_diff', page: 1, pageSize: 20 });
    expect(quotaDiff.total).toBe(1);
    expect(quotaDiff.items[0]!.reportType).toBe('quota_diff');
    expect(quotaDiff.items[0]!.status).toBe('flagged');

    const aggregate = await loadReconciliation({ reportType: 'aggregate_check', page: 1, pageSize: 20 });
    expect(aggregate.total).toBe(1);
    expect(aggregate.items[0]!.reportType).toBe('aggregate_check');
    expect(aggregate.items[0]!.status).toBe('ok');
  });

  it('identities 注册返回全量聚合行（不分页）', async () => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    const { registerLedgerMockDatasets } = await import('./ledger-mock.js');
    const { loadIdentityUsage } = await import('./ledger-data.js');
    registerLedgerMockDatasets({ events: EVENTS, identities: IDENTITIES, reconQuotaDiff: RECON_QUOTA_DIFF, reconAggregate: RECON_AGGREGATE });

    const items = await loadIdentityUsage({});
    expect(items.length).toBe(IDENTITIES.length);
    expect(items.map((row) => row.identityId)).toEqual(['seat-001', 'seat-002']);
  });
});

describe('eventToAttemptRow 列映射', () => {
  it('通道二：token 列为字符串、queryCount 为 null、attemptId 由 correlation 与 attempt_no 拼接', async () => {
    const { eventToAttemptRow } = await import('./ledger-mock.js');
    const row = eventToAttemptRow(EVENTS[0]!);
    expect(row.attemptId).toBe('corr-0001-1');
    expect(row.attemptNo).toBe(1);
    expect(row.promptTokens).toBe('18204');
    expect(row.totalTokens).toBe('19576');
    expect(row.quotatype).toBe('seat-included');
    expect(row.queryCount).toBeNull();
    expect(row.newApiRequestId).toBeNull();
    expect(row.receivedAt).toBe('2026-12-22T14:02:11.000+08:00');
    expect(row.pod).toBe('seat-agent-7c9f');
  });

  it('通道一：token 列为 null、queryCount 取 usage.query_count、pod/slot 为 null', async () => {
    const { eventToAttemptRow } = await import('./ledger-mock.js');
    const row = eventToAttemptRow(EVENTS[3]!);
    expect(row.promptTokens).toBeNull();
    expect(row.totalTokens).toBeNull();
    expect(row.quotatype).toBeNull();
    expect(row.queryCount).toBe(1);
    expect(row.pod).toBeNull();
    expect(row.slot).toBeNull();
  });
});
