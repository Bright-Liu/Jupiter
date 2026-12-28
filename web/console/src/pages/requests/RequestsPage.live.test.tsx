import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetAdminSession, setAdminToken } from '../../api/admin-session.js';
import { formatLocalClock } from '../../api/time-format.js';
import {
  ADMIN_TOKEN,
  installFakeLedgerApi,
  requestsToLedger,
  type FakeLedgerApi,
} from '../../testing/fakeLedgerApi.js';
import { RequestsPage } from './RequestsPage.js';

/**
 * 请求监控页接台账 API 数据集（add-console-ledger-live task 8）的浏览器级测试。
 *
 * live 模式：setAdminToken + installFakeLedgerApi 替换全局 fetch，直接渲染
 * <RequestsPage>，断言一次尝试一行、started 行不崩、状态筛选与下钻的
 * 服务端查询参数、详情区汇总与「刷新」重发。不发真实网络请求。
 */

let api: FakeLedgerApi;
let user: UserEvent;

/** 取包含指定单元格文字的表格行。 */
function rowOf(cellText: string): HTMLElement {
  const row = screen.getByText(cellText).closest('tr');
  if (!row) throw new Error(`${cellText} 不在表格行内`);
  return row;
}

/** 时间单元格按本地时区渲染（task 3.3）：断言用同一格式化器算期望文本，测试不依赖机器时区。 */
function clockOf(iso: string): string {
  return formatLocalClock(iso);
}

/** attempts 表请求记录（简化断言书写）。 */
function attemptsRequests() {
  return requestsToLedger(api, 'GET', '/ledger/v1/attempts');
}

describe('live 模式：请求监控页接台账 API（fakeLedgerApi 替身）', () => {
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

  it('列表一次尝试一行：六条 seed 各占一行，同关联 ID 的两条尝试分两行渲染', async () => {
    render(<RequestsPage />);
    // 总数取服务端 total（seed 6 条尝试）
    expect(await screen.findByText(/共 6 条/)).toBeInTheDocument();
    // corr_seed_0002 的两次尝试：attempt_no 1（失败，finished 01:06:01）与
    // attempt_no 2（进行中，started_at 01:12:00）各占一行，身份不同
    const first = rowOf(clockOf('2026-12-23T01:06:01.300Z'));
    expect(within(first).getByText('seat-001')).toBeInTheDocument();
    const second = rowOf(clockOf('2026-12-23T01:12:00.100Z'));
    expect(within(second).getByText('seat-002')).toBeInTheDocument();
    expect(second).not.toBe(first);
  });

  it('started 行渲染「进行中」徽标而非崩溃：可空耗时列显示「—」', async () => {
    render(<RequestsPage />);
    expect(await screen.findByText(/共 6 条/)).toBeInTheDocument();
    const startedRow = rowOf(clockOf('2026-12-23T01:12:00.100Z'));
    expect((await screen.findAllByText('进行中')).length).toBeGreaterThan(0);
    expect(within(startedRow).getByText('进行中')).toBeInTheDocument();
    // finished_at 为 null：失败分类、首分片、总耗时三列显示「—」，不抛异常
    expect(within(startedRow).getAllByText('—')).toHaveLength(3);
  });

  it('点「失败」chip 后请求带 status=failed，行集只剩失败尝试', async () => {
    render(<RequestsPage />);
    expect(await screen.findByText(/共 6 条/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '失败' }));
    await waitFor(() => expect(attemptsRequests()).toHaveLength(2));
    expect(attemptsRequests()[1]?.query.get('status')).toBe('failed');
    // 服务端过滤后的行集：两条失败尝试（403 与 429），成功行消失
    expect(await screen.findByText(/共 2 条/)).toBeInTheDocument();
    expect(rowOf(clockOf('2026-12-23T01:06:01.300Z'))).toBeInTheDocument();
    expect(rowOf(clockOf('2026-12-23T01:04:01.000Z'))).toBeInTheDocument();
    expect(screen.queryByText(clockOf('2026-12-23T01:10:05.300Z'))).not.toBeInTheDocument();
  });

  it('点关联 ID 下钻：请求带 correlation_id，详情区出现「2 次尝试」与身份链', async () => {
    render(<RequestsPage />);
    expect(await screen.findByText(/共 6 条/)).toBeInTheDocument();

    // 同一关联 ID 的每次尝试都有下钻按钮，任点其一即可
    const drillButtons = screen.getAllByRole('button', { name: '下钻 corr_seed_0002' });
    expect(drillButtons.length).toBe(2);
    await user.click(drillButtons[0]!);
    await waitFor(() => expect(attemptsRequests()).toHaveLength(2));
    expect(attemptsRequests()[1]?.query.get('correlation_id')).toBe('corr_seed_0002');
    // 详情区：尝试数取服务端 total；最终结果取尝试号最大一行的 status（attempt_no 2 → 进行中）
    expect(await screen.findByText(/2 次尝试/)).toBeInTheDocument();
    expect(screen.getByText(/seat-001 → seat-002/)).toBeInTheDocument();
    const detail = screen.getByText(/2 次尝试/).closest('.card');
    expect(detail).not.toBeNull();
    expect(within(detail as HTMLElement).getByText('进行中')).toBeInTheDocument();
    // 列表经服务端过滤：只剩该关联 ID 的两行
    expect(screen.getByText(/共 2 条/)).toBeInTheDocument();
  });

  it('点「刷新」重新发当前查询：attempts 请求计数 +1', async () => {
    render(<RequestsPage />);
    expect(await screen.findByText(/共 6 条/)).toBeInTheDocument();
    expect(attemptsRequests()).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(attemptsRequests()).toHaveLength(2));
    // 刷新重发同一查询：不带筛选，参数与首查一致
    expect(attemptsRequests()[1]?.query.get('status')).toBeNull();
    expect(attemptsRequests()[1]?.query.get('correlation_id')).toBeNull();
    expect(attemptsRequests()[1]?.query.get('page')).toBe('1');
    expect(attemptsRequests()[1]?.query.get('page_size')).toBe('20');
  });
});
