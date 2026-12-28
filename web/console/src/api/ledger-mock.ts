import { PAYG_IDENTITY_PLACEHOLDER, type LedgerEvent } from '@jupiter/contracts';

import { registerMock } from './registry.js';
import type {
  AttemptRow,
  AttemptsQuery,
  DatasetResult,
  IdentityAggregateRow,
  IdentityUsageQuery,
  ModelUsageQuery,
  ModelUsageRow,
  ReconciliationQuery,
  ReconciliationRow,
} from './types.js';

/**
 * 台账数据集的 mock 模拟器（add-console-ledger-live task 5）。
 *
 * 在 api 进程内复刻 services/seat-ledger 的只读查询行为（过滤、排序、
 * BigInt 求和、分页），让 mock 模式与 live 模式对同一查询给出相同行集
 * （spec「mock/live 数据切换」，同构用例钉在 ledger-mock.test.ts）。语义
 * 事实来源与替身一致：services/seat-ledger/src/routes/attempts.ts、
 * routes/aggregate.ts、reconciliation/quota-diff.ts。
 */

/** 文本列（attempt_id/model 等）按字典序比较。 */
function cmpText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 时间列按 Date.parse 数值比较（task 3.6：timestamptz 语义，与替身 cmpTime 一致）。 */
function cmpTime(a: string, b: string): number {
  const left = Date.parse(a);
  const right = Date.parse(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 尝试行的时间归属：coalesce(finished_at, started_at, received_at)。 */
function effectiveTime(row: AttemptRow): string {
  return row.finishedAt ?? row.startedAt ?? row.receivedAt;
}

/**
 * contracts 台账事件 → attempts 表投影行（camelCase）。
 *
 * 列语义：contracts 事件没有 attempts 表的 attempt_id/new_api_request_id
 * 列，attempt_id 由 correlation_id 与 attempt_no 拼接，new_api_request_id
 * 置 null；token 六列只有通道二有值（bigint 线格式，转字符串），通道一的
 * 用量是 query_count；contracts 事件没有 started 状态（finished_at 必填）。
 * channel3（PAYG 兜底，add-payg-fallback-guard）无坐席组：投影口径与
 * shared/ledger-client pg-sink 的占位写法一致——identity/internal_session
 * 写稳定占位 payg-official-api、scope=provider、pod/slot=null。
 */
export function eventToAttemptRow(e: LedgerEvent): AttemptRow {
  const isChannel3 = e.channel === 'channel3';
  return {
    attemptId: `${e.correlation.correlation_id}-${e.result.attempt_no}`,
    correlationId: e.correlation.correlation_id,
    newApiRequestId: null,
    attemptNo: e.result.attempt_no,
    callerId: e.correlation.caller_id,
    model: e.correlation.model,
    channel: e.channel,
    identityId: isChannel3 ? PAYG_IDENTITY_PLACEHOLDER : e.seat.identity_id,
    scope: isChannel3 ? e.origin.provider : e.seat.scope,
    pod: isChannel3 ? null : e.seat.pod,
    slot: isChannel3 ? null : e.seat.slot,
    internalSessionId: isChannel3 ? PAYG_IDENTITY_PLACEHOLDER : e.seat.internal_session_id,
    switchedIdentity: e.result.switched_identity,
    status: e.result.status,
    errorClass: e.result.error_class,
    // 通道二用量联合收窄（contracts ledger-event D7）：缺失形态
    // （cancelled/intermediate_suppressed/timeout/upstream_error/usage_unavailable）
    // 按「不伪造」口径投影为 null（表格显示 —），MUST NOT 写全零冒充真实用量。
    queryCount: 'query_count' in e.usage ? e.usage.query_count : null,
    promptTokens: 'prompt_tokens' in e.usage ? String(e.usage.prompt_tokens) : null,
    candidatesTokens: 'prompt_tokens' in e.usage ? String(e.usage.candidates_tokens) : null,
    thoughtsTokens: 'prompt_tokens' in e.usage ? String(e.usage.thoughts_tokens) : null,
    cachedTokens: 'prompt_tokens' in e.usage ? String(e.usage.cached_tokens) : null,
    totalTokens: 'prompt_tokens' in e.usage ? String(e.usage.total_tokens) : null,
    quotatype: 'prompt_tokens' in e.usage ? e.usage.quotatype : null,
    firstChunkMs: e.result.first_chunk_ms,
    totalMs: e.result.total_ms,
    receivedAt: e.time.received_at,
    startedAt: e.time.started_at,
    finishedAt: e.time.finished_at,
    windowResetAt: e.time.window_reset_at,
  };
}

/**
 * 尝试明细分页查询的 mock 实现，对齐服务端：
 * 过滤 correlationId/callerId/channel/status 精确匹配，from/to 对
 * coalesce(finished_at, started_at, received_at) 做闭区间（>= from、<= to，
 * 时间列 Date.parse 数值比较，task 3.6）；排序 received_at DESC, attempt_id ASC；total 为过滤后
 * 总数，items 是当前页切片。
 */
export function simulateAttemptsQuery(rows: AttemptRow[], query: AttemptsQuery): DatasetResult<AttemptRow> {
  const filtered = rows.filter((row) => {
    if (query.correlationId !== undefined && row.correlationId !== query.correlationId) return false;
    if (query.callerId !== undefined && row.callerId !== query.callerId) return false;
    if (query.channel !== undefined && row.channel !== query.channel) return false;
    if (query.status !== undefined && row.status !== query.status) return false;
    const time = effectiveTime(row);
    if (query.from !== undefined && cmpTime(time, query.from) < 0) return false;
    if (query.to !== undefined && cmpTime(time, query.to) > 0) return false;
    return true;
  });
  const sorted = [...filtered].sort(
    (a, b) => cmpTime(b.receivedAt, a.receivedAt) || cmpText(a.attemptId, b.attemptId),
  );
  const offset = (query.page - 1) * query.pageSize;
  return {
    items: sorted.slice(offset, offset + query.pageSize),
    total: filtered.length,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** bigint token 列求和：pg 把 sum(bigint) 以字符串返回，BigInt 累加后回字符串。 */
function sumTokenColumn(rows: AttemptRow[], pick: (row: AttemptRow) => string | null): string {
  let sum = 0n;
  for (const row of rows) {
    const raw = pick(row);
    if (raw === null) continue;
    sum += BigInt(raw);
  }
  return sum.toString();
}

/**
 * 模型用量聚合的 mock 实现，对齐 /aggregate/models：channel/from/to 过滤后
 * 按 model 分组，token 五列 BigInt 求和回字符串；query_count 只计通道一且
 * 已结束的行（与替身 aggregateByModel 一致）；排序 attempts_count DESC,
 * model ASC；total 为分组数。
 */
export function simulateModelUsage(rows: AttemptRow[], query: ModelUsageQuery): DatasetResult<ModelUsageRow> {
  const filtered = rows.filter((row) => {
    if (query.channel !== undefined && row.channel !== query.channel) return false;
    const time = effectiveTime(row);
    if (query.from !== undefined && cmpTime(time, query.from) < 0) return false;
    if (query.to !== undefined && cmpTime(time, query.to) > 0) return false;
    return true;
  });
  const groups = new Map<string, AttemptRow[]>();
  for (const row of filtered) {
    const bucket = groups.get(row.model);
    if (bucket !== undefined) bucket.push(row);
    else groups.set(row.model, [row]);
  }
  const items: ModelUsageRow[] = [...groups.entries()].map(([model, group]) => ({
    model,
    attemptsCount: group.length,
    successCount: group.filter((row) => row.status === 'success').length,
    queryCount: group.filter((row) => row.channel === 'channel1' && row.status !== 'started').length,
    status429Count: group.filter((row) => row.errorClass === '429').length,
    status403Count: group.filter((row) => row.errorClass === '403').length,
    promptTokens: sumTokenColumn(group, (row) => row.promptTokens),
    candidatesTokens: sumTokenColumn(group, (row) => row.candidatesTokens),
    thoughtsTokens: sumTokenColumn(group, (row) => row.thoughtsTokens),
    cachedTokens: sumTokenColumn(group, (row) => row.cachedTokens),
    totalTokens: sumTokenColumn(group, (row) => row.totalTokens),
  }));
  items.sort((a, b) => b.attemptsCount - a.attemptsCount || cmpText(a.model, b.model));
  const offset = (query.page - 1) * query.pageSize;
  return {
    items: items.slice(offset, offset + query.pageSize),
    total: items.length,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/**
 * 对账报告分页查询的 mock 实现：channel/model 过滤（report_type 由注册键
 * 承担，一个键只喂一种报告的数据），from/to 由调用方传入前已作用于
 * window_start 时另行过滤；排序对齐替身 window_start DESC, report_type ASC,
 * report_id ASC；total 为过滤后总数。
 */
export function simulateReconciliationQuery(
  rows: ReconciliationRow[],
  query: ReconciliationQuery,
): DatasetResult<ReconciliationRow> {
  const filtered = rows.filter((row) => {
    if (query.channel !== undefined && row.channel !== query.channel) return false;
    if (query.model !== undefined && row.model !== query.model) return false;
    return true;
  });
  const sorted = [...filtered].sort(
    (a, b) =>
      cmpTime(b.windowStart, a.windowStart) ||
      cmpText(a.reportType, b.reportType) ||
      cmpText(a.reportId, b.reportId),
  );
  const offset = (query.page - 1) * query.pageSize;
  return {
    items: sorted.slice(offset, offset + query.pageSize),
    total: filtered.length,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/**
 * 坐席用量聚合的 mock 实现，对齐 /aggregate/identities 的过滤子集：
 * identity_id 精确、kinds 白名单、since/until 作用在 window_start，排序
 * window_start DESC；响应不分页。服务端缺省查近 7 天由 live 路径承担，
 * mock 只按显式给定的过滤条件筛，保证测试结果不依赖墙钟。
 */
function simulateIdentityUsage(rows: IdentityAggregateRow[], query: IdentityUsageQuery): IdentityAggregateRow[] {
  const filtered = rows.filter((row) => {
    if (query.identityId !== undefined && row.identityId !== query.identityId) return false;
    if (query.kinds !== undefined && !(query.kinds as string[]).includes(row.ledgerKind)) return false;
    if (query.since !== undefined && cmpTime(row.windowStart, query.since) < 0) return false;
    if (query.until !== undefined && cmpTime(row.windowStart, query.until) > 0) return false;
    return true;
  });
  return [...filtered].sort((a, b) => cmpTime(b.windowStart, a.windowStart));
}

/** 台账页注册给 mock 数据集的 fixtures（events 派生 attempts/models 两个数据集）。 */
export interface LedgerMockFixtures {
  events: LedgerEvent[];
  identities: IdentityAggregateRow[];
  reconQuotaDiff: ReconciliationRow[];
  reconAggregate: ReconciliationRow[];
}

/**
 * 注册台账页的 5 个数据集：ledger:attempts、ledger:models 由 events 派生，
 * ledger:identities、ledger:recon-quota-diff、ledger:recon-aggregate 用
 * 对应的聚合 fixtures。重复调用以后注册的为准（便于测试覆盖）。
 */
export function registerLedgerMockDatasets(fixtures: LedgerMockFixtures): void {
  const attemptRows = fixtures.events.map(eventToAttemptRow);
  registerMock('ledger:attempts', async (query) =>
    simulateAttemptsQuery(attemptRows, query as AttemptsQuery),
  );
  registerMock('ledger:models', async (query) =>
    simulateModelUsage(attemptRows, query as ModelUsageQuery),
  );
  registerMock('ledger:identities', async (query) =>
    simulateIdentityUsage(fixtures.identities, (query ?? {}) as IdentityUsageQuery),
  );
  registerMock('ledger:recon-quota-diff', async (query) =>
    simulateReconciliationQuery(fixtures.reconQuotaDiff, query as ReconciliationQuery),
  );
  registerMock('ledger:recon-aggregate', async (query) =>
    simulateReconciliationQuery(fixtures.reconAggregate, query as ReconciliationQuery),
  );
}

/** 注册请求监控页的数据集：requests:attempts 由台账事件派生。 */
export function registerRequestsMockDataset(events: LedgerEvent[]): void {
  const attemptRows = events.map(eventToAttemptRow);
  registerMock('requests:attempts', async (query) =>
    simulateAttemptsQuery(attemptRows, query as AttemptsQuery),
  );
}
