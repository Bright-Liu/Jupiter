import type { Channel1LedgerEvent, Channel2LedgerEvent } from '@jupiter/contracts';

import type { IdentityAggregateRow, LedgerPageData, ReconciliationRow } from '../../api/index.js';
import { registerLedgerMockDatasets, registerMock } from '../../api/index.js';

/**
 * 台账页 fixtures。
 *
 * events 直接采用 contracts 台账事件类型（Channel1/Channel2 判别联合），
 * test/ledger.test.ts 会用 contracts 的 ledgerEventSchema 校验本文件，
 * 保证 fixtures 与跨服务契约不漂移。
 */

/** 通道二事件（一次上游尝试一条，换号另记一条）。 */
type Ch2Overrides = Partial<{
  correlation: Partial<Channel2LedgerEvent['correlation']>;
  seat: Partial<Channel2LedgerEvent['seat']>;
  result: Partial<Channel2LedgerEvent['result']>;
  usage: Partial<Channel2LedgerEvent['usage']>;
  time: Partial<Channel2LedgerEvent['time']>;
}>;

const ch2 = (overrides: Ch2Overrides): Channel2LedgerEvent => ({
  channel: 'channel2',
  correlation: {
    caller_id: 'caller-jiujiang',
    correlation_id: 'req-7f3a1c2d9e4b',
    model: 'agy-gemini-4-carbon',
    ...overrides.correlation,
  },
  seat: {
    identity_id: 'seat-0187',
    scope: 'jupiter-ge-pool',
    pod: 'seat-agent-7c9f',
    slot: 3,
    internal_session_id: 'acp-sess-8f3a',
    ...overrides.seat,
  },
  result: {
    status: 'success',
    error_class: null,
    switched_identity: false,
    attempt_no: 1,
    first_chunk_ms: 1800,
    total_ms: 42000,
    ...overrides.result,
  },
  time: {
    received_at: '2026-12-22T14:02:11.000+08:00',
    started_at: '2026-12-22T14:02:11.102+08:00',
    finished_at: '2026-12-22T14:02:53.000+08:00',
    window_reset_at: '2026-12-29T09:14:00.000+08:00',
    ...overrides.time,
  },
  usage: {
    prompt_tokens: 18204,
    candidates_tokens: 1372,
    thoughts_tokens: 412,
    cached_tokens: 12935,
    total_tokens: 19576,
    quotatype: 'seat-included',
    ...overrides.usage,
  },
});

type Ch1Overrides = Partial<{
  correlation: Partial<Channel1LedgerEvent['correlation']>;
  result: Partial<Channel1LedgerEvent['result']>;
}>;

const ch1 = (overrides: Ch1Overrides): Channel1LedgerEvent => ({
  channel: 'channel1',
  correlation: {
    caller_id: 'caller-jiujiang',
    correlation_id: 'req-a1b2c3d4e5f6',
    model: 'ge-assistant-carbon',
    ...overrides.correlation,
  },
  seat: {
    identity_id: 'ge-user-pool-011',
    scope: 'jupiter-assistant-pool',
    pod: null,
    slot: null,
    internal_session_id: 'ge-sess-a1b2',
  },
  result: {
    status: 'success',
    error_class: null,
    switched_identity: false,
    attempt_no: 1,
    first_chunk_ms: 900,
    total_ms: 6000,
  },
  time: {
    received_at: '2026-12-22T13:58:03.000+08:00',
    started_at: '2026-12-22T13:58:03.000+08:00',
    finished_at: '2026-12-22T13:58:09.000+08:00',
    window_reset_at: null,
  },
  usage: { query_count: 1 },
});

export const LEDGER: LedgerPageData = {
  events: [
    ch2({}),
    ch2({
      correlation: { caller_id: 'caller-research', correlation_id: 'req-2c91ab34de56', model: 'agy-gemini-4-hydrogen' },
      seat: { identity_id: 'seat-0211', pod: 'seat-agent-7d2k', slot: 1, internal_session_id: 'acp-sess-2c91' },
      usage: { prompt_tokens: 9410, candidates_tokens: 866, thoughts_tokens: 203, cached_tokens: 6022, total_tokens: 10276 },
    }),
    ch1({}),
    ch2({
      correlation: { correlation_id: 'req-9d4e12ab78cd' },
      seat: { identity_id: 'seat-0203', pod: 'seat-agent-7c9f', slot: 7, internal_session_id: 'acp-sess-9d4e' },
      result: { status: 'failed', error_class: 'RESOURCE_EXHAUSTED', switched_identity: true, attempt_no: 1, first_chunk_ms: null, total_ms: 400 },
      usage: { prompt_tokens: 42880, candidates_tokens: 3204, thoughts_tokens: 1105, cached_tokens: 35590, total_tokens: 46084, quotatype: 'PAYG' },
    }),
    ch2({
      correlation: { caller_id: 'caller-research', correlation_id: 'req-5c6df19e23aa' },
      seat: { identity_id: 'seat-0240', pod: 'seat-agent-7m4x', slot: 11, internal_session_id: 'acp-sess-5c6d' },
      result: { status: 'failed', error_class: 'upstream_5xx', first_chunk_ms: null, total_ms: 12000 },
    }),
    ch1({
      correlation: { correlation_id: 'req-3e8f6547bc21', model: 'ge-assistant-hydrogen' },
      result: { status: 'failed', error_class: 'model_not_allowed', first_chunk_ms: null, total_ms: 200 },
    }),
  ],
  byModel: [
    { model: 'agy-gemini-4-carbon', turns: 8412, tokens: '182.4M', sharePct: 71, usd: '$68.4' },
    { model: 'agy-gemini-4-hydrogen', turns: 5102, tokens: '48.2M', sharePct: 19, usd: '$12.1' },
    { model: 'agy-gemini-4-neon', turns: 1203, tokens: '26.6M', sharePct: 10, usd: '$15.9' },
  ],
  byCaller: [
    { callerId: 'caller-jiujiang', turns: 10204, tokens: '201.8M', sharePct: '79%', limit: '600 RPM / 40 并发' },
    { callerId: 'caller-research', turns: 3901, tokens: '55.4M', sharePct: '21%', limit: '120 RPM / 8 并发' },
  ],
  bySeat: [
    { identityId: 'seat-0187', period: '本周', turns: 214, tokens: '4.1M', usd: '$6.92', sharePct: 92, duration: '2h 14m', exitReason: '在岗' },
    { identityId: 'seat-0203', period: '本周', turns: 198, tokens: '4.5M', usd: '$7.50', sharePct: 100, duration: '2h 31m', exitReason: '用完 A' },
    { identityId: 'seat-0091', period: '本周', turns: 231, tokens: '4.4M', usd: '$7.50', sharePct: 100, duration: '2h 05m', exitReason: '用完 A' },
    { identityId: 'seat-0104', period: '上周', turns: 224, tokens: '4.3M', usd: '$7.50', sharePct: 100, duration: '2h 20m', exitReason: '用完 A' },
  ],
  reconcile: {
    official: [
      ['坐席台账合计（通道二折额度）', '$96.40'],
      ['Google 推理日志（Metadata logging）', '$97.10'],
      ['官方 agy -p /usage 累计扣减', '$96.85'],
      ['偏差', '0.7%（阈值内）'],
    ],
    newapi: [
      { callerId: 'caller-jiujiang', channelReq: 842, received: 839, diff: '3（超时未达）' },
      { callerId: 'caller-research', channelReq: 301, received: 301, diff: '0' },
    ],
  },
  pricing: [
    { model: 'agy-gemini-4-carbon', prompt: '$1.25', candidates: '$10.00', thoughts: '$10.00', cached: '$0.125', source: 'E3 占位' },
    { model: 'agy-gemini-4-hydrogen', prompt: '$0.30', candidates: '$2.50', thoughts: '$2.50', cached: '$0.03', source: 'E3 占位' },
    { model: 'agy-gemini-4-neon', prompt: '$0.15', candidates: '$1.20', thoughts: '$1.20', cached: '$0.015', source: 'E3 占位' },
  ],
};

registerMock('ledger', async () => LEDGER);

// ---------- 台账数据集 fixtures（add-console-ledger-live task 5） ----------
//
// 旧静态字段（byModel/byCaller/bySeat/reconcile/pricing）保留到 LedgerPage
// 改造为数据集取数为止（task 8 统一清理）；分页数据集的行由此处的聚合
// fixtures 提供，取数与过滤语义在 api/ledger-mock.ts 里模拟服务端行为。

/**
 * 坐席身份用量聚合 fixtures：与 LEDGER.events 同一世界（seat-0187/0211/0203/0240，
 * agy-gemini-4-carbon/hydrogen），daily 与 weekly 两种账种各两行。
 */
export const IDENTITY_FIXTURES: IdentityAggregateRow[] = [
  {
    identityId: 'seat-0187',
    ledgerKind: 'daily',
    windowStart: '2026-12-22T00:00:00.000Z',
    model: 'agy-gemini-4-carbon',
    attemptsCount: 214,
    successCount: 205,
    failedCount: 9,
    queryCount: 0,
    status429Count: 5,
    status403Count: 2,
    promptTokens: '3867210',
    candidatesTokens: '291544',
    thoughtsTokens: '87536',
    cachedTokens: '2751476',
    totalTokens: '4165680',
    lastUsedAt: '2026-12-22T14:02:53.000+08:00',
  },
  {
    identityId: 'seat-0211',
    ledgerKind: 'daily',
    windowStart: '2026-12-22T00:00:00.000Z',
    model: 'agy-gemini-4-hydrogen',
    attemptsCount: 128,
    successCount: 121,
    failedCount: 7,
    queryCount: 0,
    status429Count: 4,
    status403Count: 1,
    promptTokens: '1204430',
    candidatesTokens: '110848',
    thoughtsTokens: '26024',
    cachedTokens: '770816',
    totalTokens: '1315292',
    lastUsedAt: '2026-12-22T13:44:12.000+08:00',
  },
  {
    identityId: 'seat-0203',
    ledgerKind: 'weekly',
    windowStart: '2026-12-15T00:00:00.000Z',
    model: 'agy-gemini-4-carbon',
    attemptsCount: 892,
    successCount: 861,
    failedCount: 31,
    queryCount: 0,
    status429Count: 18,
    status403Count: 6,
    promptTokens: '16124880',
    candidatesTokens: '1216864',
    thoughtsTokens: '365512',
    cachedTokens: '11478620',
    totalTokens: '17356256',
    lastUsedAt: '2026-12-22T11:20:45.000+08:00',
  },
  {
    identityId: 'seat-0240',
    ledgerKind: 'weekly',
    windowStart: '2026-12-15T00:00:00.000Z',
    model: 'agy-gemini-4-hydrogen',
    attemptsCount: 503,
    successCount: 480,
    failedCount: 23,
    queryCount: 0,
    status429Count: 9,
    status403Count: 3,
    promptTokens: '4733270',
    candidatesTokens: '435596',
    thoughtsTokens: '102361',
    cachedTokens: '3031110',
    totalTokens: '5171776',
    lastUsedAt: null,
  },
];

/** 坐席额度差异报告 fixtures：一 flagged 一 ok，数值与坐席日账同量级。 */
export const RECON_QUOTA_DIFF_FIXTURES: ReconciliationRow[] = [
  {
    reportId: 'recon-qd-1222-seat-0187',
    reportType: 'quota_diff',
    identityId: 'seat-0187',
    ledgerKind: 'daily',
    channel: 'channel2',
    model: 'agy-gemini-4-carbon',
    windowStart: '2026-12-22T00:00:00.000Z',
    windowEnd: '2026-12-23T00:00:00.000Z',
    platformValue: '214',
    officialValue: '209',
    diffValue: '5',
    thresholdPct: '1',
    platformRequests: 214,
    officialRequests: 209,
    platformSuccesses: 205,
    officialSuccesses: 201,
    status: 'flagged',
    note: '坐席日账 query_count 与官方对账单差异超阈值',
    createdAt: '2026-12-23T01:05:00.000+08:00',
  },
  {
    reportId: 'recon-qd-1222-seat-0211',
    reportType: 'quota_diff',
    identityId: 'seat-0211',
    ledgerKind: 'daily',
    channel: 'channel2',
    model: 'agy-gemini-4-hydrogen',
    windowStart: '2026-12-22T00:00:00.000Z',
    windowEnd: '2026-12-23T00:00:00.000Z',
    platformValue: '128',
    officialValue: '128',
    diffValue: '0',
    thresholdPct: '1',
    platformRequests: 128,
    officialRequests: 128,
    platformSuccesses: 121,
    officialSuccesses: 121,
    status: 'ok',
    note: '坐席日账 query_count 与官方对账单一致',
    createdAt: '2026-12-23T01:05:00.000+08:00',
  },
];

/** 聚合总量核对报告 fixtures：一 flagged 一 ok，按通道核对请求与成功数合计。 */
export const RECON_AGGREGATE_FIXTURES: ReconciliationRow[] = [
  {
    reportId: 'recon-ag-1222-channel2',
    reportType: 'aggregate_check',
    identityId: null,
    ledgerKind: null,
    channel: 'channel2',
    model: 'agy-gemini-4-carbon',
    windowStart: '2026-12-22T00:00:00.000Z',
    windowEnd: '2026-12-23T00:00:00.000Z',
    platformValue: '10276',
    officialValue: '9876',
    diffValue: '400',
    thresholdPct: '2',
    platformRequests: 842,
    officialRequests: 839,
    platformSuccesses: 830,
    officialSuccesses: 828,
    status: 'flagged',
    note: '通道二聚合总量核对：平台侧合计与官方对账单差异超阈值',
    createdAt: '2026-12-23T01:10:00.000+08:00',
  },
  {
    reportId: 'recon-ag-1222-channel1',
    reportType: 'aggregate_check',
    identityId: null,
    ledgerKind: null,
    channel: 'channel1',
    model: 'ge-assistant-carbon',
    windowStart: '2026-12-22T00:00:00.000Z',
    windowEnd: '2026-12-23T00:00:00.000Z',
    platformValue: '1024',
    officialValue: '1024',
    diffValue: '0',
    thresholdPct: '2',
    platformRequests: 301,
    officialRequests: 301,
    platformSuccesses: 298,
    officialSuccesses: 298,
    status: 'ok',
    note: '通道一按次计量核对一致',
    createdAt: '2026-12-23T01:10:00.000+08:00',
  },
];

// 台账分页数据集注册：attempts/models 由 LEDGER.events 派生，聚合行用上面的 fixtures。
registerLedgerMockDatasets({
  events: LEDGER.events,
  identities: IDENTITY_FIXTURES,
  reconQuotaDiff: RECON_QUOTA_DIFF_FIXTURES,
  reconAggregate: RECON_AGGREGATE_FIXTURES,
});
