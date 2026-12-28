import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetAdminSession, setAdminToken } from '../../api/admin-session.js';
import { formatLocalClock } from '../../api/time-format.js';
import { eventToAttemptRow, simulateAttemptsQuery } from '../../api/ledger-mock.js';
import { registerMock } from '../../api/registry.js';
import type { AttemptRow, AttemptsQuery, IdentityAggregateRow } from '../../api/types.js';
import {
  ADMIN_TOKEN,
  installFakeLedgerApi,
  requestsToLedger,
  type FakeLedgerApi,
  type FakeWireAttempt,
} from '../../testing/fakeLedgerApi.js';
import { LEDGER } from './data.js';
import { LedgerPage } from './LedgerPage.js';

/**
 * 台账页五子视图接台账 API 数据集（add-console-ledger-live task 7）的浏览器级测试。
 *
 * live 模式：setAdminToken + installFakeLedgerApi 替换全局 fetch，直接渲染
 * <LedgerPage>（PageProps 按 SubviewNav 现有签名），断言行渲染、服务端筛选
 * 参数（from/caller_id/page）与「数据源未提供」块级占位。
 * mock 模式：同一组断言走 registry 里的 fixtures 数据集（对 ledger:attempts
 * 叠加一层记录查询参数的 spy，便于断言同一查询模型），验证页面组件不区分数据源。
 * 不发真实网络请求。
 */

/** 时间单元格按本地时区渲染（task 3.3）：断言用同一格式化器算期望文本，测试不依赖机器时区。 */
function clockOf(iso: string): string {
  return formatLocalClock(iso);
}

let api: FakeLedgerApi;
let user: UserEvent;

const DAY_MS = 24 * 3600 * 1000;

/** 渲染台账页指定子视图；navigate 在本文件无断言需求。 */
function openLedger(view: string): void {
  render(<LedgerPage view={view} navigate={() => {}} />);
}

/** 取包含指定单元格文字的表格行。 */
function rowOf(cellText: string): HTMLElement {
  const row = screen.getByText(cellText).closest('tr');
  if (!row) throw new Error(`${cellText} 不在表格行内`);
  return row;
}

/** attempts 表请求记录（简化断言书写）。 */
function attemptsRequests() {
  return requestsToLedger(api, 'GET', '/ledger/v1/attempts');
}

/**
 * 本地时区的本周一 00:00 的 ISO 串。与页面 rangeStart 同式但独立写出，
 * 钉住「本周」换算出的 wire 参数形态。
 */
function weekStartIso(): string {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start.toISOString();
}

/** 追加到替身 seed 的额外尝试行：received_at 各不相同且早于默认 seed（排序稳定）。 */
function extraWireAttempt(i: number): FakeWireAttempt {
  return {
    attempt_id: `att_extra_${String(i).padStart(4, '0')}`,
    correlation_id: `corr_extra_${String(i).padStart(4, '0')}`,
    new_api_request_id: null,
    attempt_no: 1,
    caller_id: 'caller-gamma',
    model: 'agy-gemini-2.5-flash',
    channel: 'channel2',
    identity_id: 'seat-003',
    scope: 'workspace',
    pod: 'pod-9',
    slot: 1,
    internal_session_id: `sess_extra_${String(i).padStart(4, '0')}`,
    switched_identity: false,
    status: 'success',
    error_class: null,
    query_count: null,
    prompt_tokens: '1',
    candidates_tokens: '1',
    thoughts_tokens: '1',
    cached_tokens: '1',
    total_tokens: '2',
    quotatype: null,
    first_chunk_ms: 100,
    total_ms: 200,
    received_at: `2026-12-23T00:00:${String(40 + i).padStart(2, '0')}.000Z`,
    started_at: `2026-12-23T00:00:${String(40 + i).padStart(2, '0')}.100Z`,
    finished_at: `2026-12-23T00:00:${String(40 + i).padStart(2, '0')}.200Z`,
    window_reset_at: null,
  };
}

/** 原地替换替身 seed 数组内容（替身按引用读取，重新赋值无效）。 */
function reseed<T>(target: T[], ...rows: T[]): void {
  target.splice(0, target.length, ...rows);
}

/** 窗口随当前时间滚动的身份聚合行：不受「缺省近 7 天」随时间推移影响。 */
function freshIdentity(overrides: Partial<IdentityAggregateRow> = {}): IdentityAggregateRow {
  return {
    identityId: 'seat-fresh',
    ledgerKind: 'daily',
    windowStart: new Date(Date.now() - DAY_MS).toISOString(),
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
    lastUsedAt: new Date().toISOString(),
    ...overrides,
  };
}

/** IdentityAggregateRow → 替身 wire 行（客户端映射的逆变换，仅测试用）。 */
function identityToWire(row: IdentityAggregateRow): Record<string, unknown> {
  return {
    identity_id: row.identityId,
    ledger_kind: row.ledgerKind,
    window_start: row.windowStart,
    model: row.model,
    attempts_count: row.attemptsCount,
    success_count: row.successCount,
    failed_count: row.failedCount,
    query_count: row.queryCount,
    status_429_count: row.status429Count,
    status_403_count: row.status403Count,
    prompt_tokens: row.promptTokens,
    candidates_tokens: row.candidatesTokens,
    thoughts_tokens: row.thoughtsTokens,
    cached_tokens: row.cachedTokens,
    total_tokens: row.totalTokens,
    last_used_at: row.lastUsedAt,
  };
}

describe('live 模式：五子视图接台账 API（fakeLedgerApi 替身）', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_MODE', 'live');
    setAdminToken(ADMIN_TOKEN);
    api = installFakeLedgerApi();
    user = userEvent.setup();
  });

  afterEach(() => {
    api.uninstall();
    cleanup();
    resetAdminSession();
    vi.unstubAllEnvs();
  });

  it('上游请求台账渲染台账行：通道二 token 数值、通道一「—」与「N 次」、started 行不崩', async () => {
    openLedger('turns');
    // 通道二成功行（att_seed_0004）：token 五列数值渲染
    expect(await screen.findByText('agy-gemini-2.5-flash')).toBeInTheDocument();
    expect(within(rowOf(clockOf('2026-12-23T01:08:06.200Z'))).getByText('19,576')).toBeInTheDocument();
    expect(within(rowOf(clockOf('2026-12-23T01:08:06.200Z'))).getByText('1,200')).toBeInTheDocument();
    // 通道一按次计量：query_count=1 显示「1 次」、=3 显示「3 次」，token 列「—」
    expect(screen.getByText('1 次')).toBeInTheDocument();
    expect(screen.getByText('3 次')).toBeInTheDocument();
    // started 行（att_seed_0003，finished_at/tokens 均为 null）以 started_at 时间渲染且不崩溃
    const startedRow = rowOf(clockOf('2026-12-23T01:12:00.100Z'));
    // 六个可空单元格（四列 token、合计、quotatype）都显示「—」
    expect(within(startedRow).getAllByText('—')).toHaveLength(6);
    // 总数取服务端 total（seed 6 行）
    expect(screen.getByText(/共 6 条/)).toBeInTheDocument();
  });

  it('切到「本周」携带 from 参数重新查询；「全部」不携带时间参数', async () => {
    openLedger('turns');
    await screen.findByText('agy-gemini-2.5-flash');
    expect(attemptsRequests()).toHaveLength(1);
    expect(attemptsRequests()[0]?.query.get('from')).toBeNull();

    await user.click(screen.getByRole('button', { name: '本周' }));
    await waitFor(() => expect(attemptsRequests()).toHaveLength(2));
    const second = attemptsRequests()[1];
    expect(second?.query.get('from')).toBe(weekStartIso());
    expect(second?.query.get('page')).toBe('1');
    expect(second?.query.get('page_size')).toBe('20');

    // 时间范围工具条里 range 的「全部」在通道筛选的「全部」之前渲染
    await user.click(screen.getAllByRole('button', { name: '全部' })[0]!);
    await waitFor(() => expect(attemptsRequests()).toHaveLength(3));
    expect(attemptsRequests()[2]?.query.get('from')).toBeNull();
  });

  it('翻到第 2 页发起 page=2 的新请求，总数与行集都来自服务端', async () => {
    // seed 6 行 + 20 行额外行 = 26 行，每页 20 → 有第 2 页
    api.attempts.push(...Array.from({ length: 20 }, (_, i) => extraWireAttempt(i)));
    openLedger('turns');
    expect(await screen.findByText(/共 26 条/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(attemptsRequests()).toHaveLength(2));
    expect(attemptsRequests()[1]?.query.get('page')).toBe('2');
    // 第 2 页只剩额外行（caller-gamma），seed 行不再渲染
    expect(await screen.findByText(/共 26 条/)).toBeInTheDocument();
    expect(screen.getAllByText('caller-gamma')).toHaveLength(6);
    expect(screen.queryByText('caller-alpha')).not.toBeInTheDocument();
  });

  it('接入方输入精确匹配：提交后请求带 caller_id，行集只含该接入方', async () => {
    openLedger('turns');
    await screen.findByText('agy-gemini-2.5-flash');
    await user.type(screen.getByLabelText('接入方 caller_id'), 'caller-beta');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(attemptsRequests()).toHaveLength(2));
    expect(attemptsRequests()[1]?.query.get('caller_id')).toBe('caller-beta');
    // 行集经服务端过滤：caller-alpha 的行不再出现
    expect(screen.queryByText('caller-alpha')).not.toBeInTheDocument();
    expect(screen.getAllByText('caller-beta')).toHaveLength(2);
  });

  it('坐席额度系数子视图显示「数据源未提供」占位，不渲染表格也不发请求', async () => {
    openLedger('pricing');
    const missing = await screen.findByTestId('missing-data');
    expect(missing).toHaveTextContent('坐席额度系数');
    expect(missing).toHaveTextContent('台账 API 不提供');
    expect(document.querySelector('table')).toBeNull();
    expect(api.requests).toHaveLength(0);
  });

  it('按模型：一次取全部分组（page_size=100），占比按 BigInt 客户端计算，「按接入方分布」为空态卡', async () => {
    openLedger('bymodel');
    const missing = await screen.findByTestId('missing-data');
    expect(missing).toHaveTextContent('按接入方分布');
    expect(missing).toHaveTextContent('caller_id');
    // 旧的按接入方分布表不再渲染（旧表头是 caller_id）
    expect(screen.queryByText('回合')).not.toBeInTheDocument();
    // 模型聚合表照常渲染；尝试数列取行字段 attemptsCount（pro 组 seed 5 次尝试）
    expect(await screen.findByText('agy-gemini-2.5-flash')).toBeInTheDocument();
    expect(within(rowOf('agy-gemini-2.5-pro')).getByText('5')).toBeInTheDocument();
    const req = requestsToLedger(api, 'GET', '/ledger/v1/aggregate/models')[0];
    expect(req?.query.get('page_size')).toBe('100');
    // 唯一有 token 的分组是 flash（19576）→ 占比 100%；pro 组无 token → 0%
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByText('0%')).toBeInTheDocument();
    // 折美元列占位
    expect(within(rowOf('agy-gemini-2.5-flash')).getAllByText('—')).toHaveLength(1);
  });

  it('按坐席身份：一次取回（浏览器内翻页），含模型列，四列保留但显示「—」', async () => {
    // 窗口随时间滚动的行，避免「缺省近 7 天」随日期推移把 seed 过滤掉
    reseed(
      api.identities,
      identityToWire(freshIdentity()),
      identityToWire(freshIdentity({ identityId: 'seat-stale', ledgerKind: 'weekly', windowStart: new Date(Date.now() - 8 * DAY_MS).toISOString() })),
    );
    openLedger('byseat');
    expect(await screen.findByText('seat-fresh')).toBeInTheDocument();
    // 一次请求取回，不带分页参数（端点不分页）
    expect(requestsToLedger(api, 'GET', '/ledger/v1/aggregate/identities')).toHaveLength(1);
    // 模型列（spec 场景要求 MUST 含模型列）
    expect(within(rowOf('seat-fresh')).getByText('agy-gemini-2.5-pro')).toBeInTheDocument();
    // 计数列取行字段：尝试数 attemptsCount=12、token 合计 totalTokens='555'
    expect(within(rowOf('seat-fresh')).getByText('12')).toBeInTheDocument();
    expect(within(rowOf('seat-fresh')).getByText('555')).toBeInTheDocument();
    // 折美元/占周上限/在岗时长/退出原因四列显示「—」（spec 场景要求，不删列）
    expect(within(rowOf('seat-fresh')).getAllByText('—')).toHaveLength(4);
    // 账种列渲染线格式值
    expect(within(rowOf('seat-fresh')).getByText('daily')).toBeInTheDocument();
  });

  it('坐席额度核对：两张表按 report_type 分别查询并渲染', async () => {
    openLedger('reconcile');
    await waitFor(() => expect(requestsToLedger(api, 'GET', '/ledger/v1/reconciliation')).toHaveLength(2));
    const types = requestsToLedger(api, 'GET', '/ledger/v1/reconciliation')
      .map((r) => r.query.get('report_type'))
      .sort();
    expect(types).toEqual(['aggregate_check', 'quota_diff']);
    // 额度差异表渲染身份与状态；聚合核对表渲染通道与请求计数
    expect(await screen.findByText('seat-001')).toBeInTheDocument();
    expect(screen.getByText('flagged')).toBeInTheDocument();
    expect(screen.getByText('ok')).toBeInTheDocument();
    expect(screen.getByText('channel2')).toBeInTheDocument();
  });

  it('台账 API 返回 401 时清除凭证并提示重新输入，提示来自台账文案表', async () => {
    const { errorBody, jsonResponse } = await import('../../testing/fakeAdminApi.js');
    api.failures.set('GET /ledger/v1/attempts', () =>
      jsonResponse(401, errorBody('admin_auth_required', 'admin authentication required', 'req_ledger401')),
    );
    openLedger('turns');
    const prompt = await screen.findByTestId('admin-token-prompt');
    expect(prompt).toHaveTextContent('admin_auth_required');
    expect(prompt).toHaveTextContent('重新输入');
    // 401 后传输层已清凭证；不重试，不残留半截数据
    expect(attemptsRequests()).toHaveLength(1);
    expect(screen.queryByText('agy-gemini-2.5-flash')).not.toBeInTheDocument();
    expect(screen.queryByTestId('missing-data')).not.toBeInTheDocument();
  });

  it('台账 API 报 500 时按台账文案表提示请求失败原因', async () => {
    const { errorBody, jsonResponse } = await import('../../testing/fakeAdminApi.js');
    api.failures.set('GET /ledger/v1/attempts', () =>
      jsonResponse(500, errorBody('internal_error', 'internal server error', 'req_ledger500')),
    );
    openLedger('turns');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('internal_error');
    expect(alert).toHaveTextContent('req_ledger500');
    expect(screen.queryByTestId('missing-data')).not.toBeInTheDocument();
  });
});

describe('mock 模式：同一组断言走 fixtures 数据集（同构验证）', () => {
  /** 记录 ledger:attempts 收到的查询参数（叠加在 fixtures 模拟器外层）。 */
  let attemptsQueries: AttemptsQuery[];

  beforeEach(() => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    attemptsQueries = [];
    // registerMock 重复登记以后者为准：外包一层参数 spy，行集仍由 fixtures 模拟器现算
    registerMock('ledger:attempts', async (query) => {
      attemptsQueries.push(query as AttemptsQuery);
      return simulateAttemptsQuery(
        LEDGER.events.map(eventToAttemptRow),
        query as AttemptsQuery,
      );
    });
    user = userEvent.setup();
  });

  afterEach(() => {
    cleanup();
    resetAdminSession();
    vi.unstubAllEnvs();
  });

  it('上游请求台账渲染 fixtures 行，接入方输入经查询模型过滤行集', async () => {
    openLedger('turns');
    expect(await screen.findByText('agy-gemini-4-hydrogen')).toBeInTheDocument();
    expect(screen.getAllByText('1 次')).toHaveLength(2);
    expect(attemptsQueries[0]).toEqual({ page: 1, pageSize: 20 });

    await user.type(screen.getByLabelText('接入方 caller_id'), 'caller-research');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(attemptsQueries).toHaveLength(2));
    expect(attemptsQueries[1]?.callerId).toBe('caller-research');
    // fixtures 模拟器按同一查询模型过滤：caller-jiujiang 的通道一行消失
    expect(screen.queryByText('ge-assistant-carbon')).not.toBeInTheDocument();
    expect(screen.getByText('agy-gemini-4-carbon')).toBeInTheDocument();
  });

  it('切到「本周」后查询带 from；翻页查询带 page=2（22 行 fixtures 扩充）', async () => {
    // 22 行扩充数据集：每页 20 → 有第 2 页；received_at 秒序递增，排序确定。
    // 时刻锚定本周一 +1h：与组件 rangeStart('week') 同源换算，真实日期推进后
    // 行集始终落在「本周」窗口内（写死日期在跨周后会使过滤总数归零，12-28 首次暴露）。
    const weekBaseMs = new Date(weekStartIso()).getTime();
    const rows: AttemptRow[] = Array.from({ length: 22 }, (_, i) => ({
      ...eventToAttemptRow(LEDGER.events[0]!),
      attemptId: `att_page_${String(i).padStart(2, '0')}`,
      correlationId: `corr_page_${String(i).padStart(2, '0')}`,
      receivedAt: new Date(weekBaseMs + 3_600_000 + i * 1_000).toISOString(),
      startedAt: null,
      finishedAt: null,
    }));
    const queries: AttemptsQuery[] = [];
    registerMock('ledger:attempts', async (query) => {
      queries.push(query as AttemptsQuery);
      return simulateAttemptsQuery(rows, query as AttemptsQuery);
    });

    openLedger('turns');
    expect(await screen.findByText(/共 22 条/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '本周' }));
    await waitFor(() => expect(queries).toHaveLength(2));
    expect(queries[1]?.from).toBe(weekStartIso());

    await user.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(queries).toHaveLength(3));
    expect(queries[2]?.page).toBe(2);
    // fixtures 模拟器切片：第 2 页只剩最早的 2 行（corr_page_00/01）
    expect(await screen.findByText('corr_page_00')).toBeInTheDocument();
    expect(screen.queryByText('corr_page_21')).not.toBeInTheDocument();
  });

  it('坐席额度系数与「按接入方分布」显示空态卡，按模型走 fixtures 聚合', async () => {
    openLedger('pricing');
    const missing = await screen.findByTestId('missing-data');
    expect(missing).toHaveTextContent('坐席额度系数');
    expect(document.querySelector('table')).toBeNull();

    cleanup();
    openLedger('bymodel');
    const byCallerMissing = await screen.findByTestId('missing-data');
    expect(byCallerMissing).toHaveTextContent('按接入方分布');
    // fixtures 聚合：carbon 三行通道二（19576+46084+19576=85236）、hydrogen 一行（10276）
    // → 占比 89% 与 10%（BigInt 整数百分比，客户端计算）
    expect(await screen.findByText('agy-gemini-4-carbon')).toBeInTheDocument();
    expect(screen.getByText('89%')).toBeInTheDocument();
    expect(screen.getByText('10%')).toBeInTheDocument();
  });

  it('按坐席身份与坐席额度核对渲染 fixtures 聚合行与对账行', async () => {
    openLedger('byseat');
    expect(await screen.findByText('seat-0187')).toBeInTheDocument();
    expect(within(rowOf('seat-0187')).getByText('agy-gemini-4-carbon')).toBeInTheDocument();
    expect(within(rowOf('seat-0187')).getAllByText('—')).toHaveLength(4);

    cleanup();
    openLedger('reconcile');
    // fixtures：quota_diff 一 flagged 一 ok；aggregate 一 flagged 一 ok
    expect((await screen.findAllByText('flagged')).length).toBe(2);
    expect(screen.getAllByText('ok').length).toBe(2);
  });
});
