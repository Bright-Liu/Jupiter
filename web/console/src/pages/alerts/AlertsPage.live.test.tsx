import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';
import { demoteToReadOnly, resetAdminSession, setAdminToken } from '../../api/admin-session.js';
import {
  ADMIN_TOKEN,
  OPS_TOKEN,
  errorBody,
  installFakeAdminApi,
  jsonResponse,
  requestsTo,
  type FakeAdminApi,
  type FakeSchedulingEvent,
} from '../../testing/fakeAdminApi.js';

/**
 * 告警与熔断页 live 接线（tasks 2.5.1-2.5.5）的浏览器级测试。
 *
 * 以 live 模式渲染整个应用，用假管理 API 替换全局 fetch：熔断横幅由三类事件
 * 按 event_id 末页策略重建、事件流服务端分页、恢复通道两段式确认、规则/SLO
 * 无数据源占位。重点验证「不伪造数据」：mock 规则名与 SLO 数值不进 live 视图，
 * 未知 kind 不丢行，ops 与无熔断态恢复按钮禁用。不发真实网络请求。
 */
let api: FakeAdminApi;
let user: UserEvent;

/** restore 请求的记录路径（scope 里的冒号在线格式是 %3A）。 */
const RESTORE_PATH = '/admin/v1/scheduling/breakers/channel%3Achannel2/restore';

beforeEach(() => {
  vi.stubEnv('VITE_API_MODE', 'live');
  setAdminToken(ADMIN_TOKEN);
  api = installFakeAdminApi();
  user = userEvent.setup();
});

afterEach(() => {
  api.uninstall();
  resetAdminSession();
  window.location.hash = '';
  vi.unstubAllEnvs();
});

/** 打开应用并切到告警与熔断页。 */
function open(): ReturnType<typeof render> {
  window.location.hash = '#tab=alerts';
  return render(<App />);
}

/** 事件流表的查询请求（breaker 重建的请求带 kind 参数，据此区分）。 */
function eventsTableRequests() {
  return requestsTo(api, 'GET', '/admin/v1/scheduling/events').filter(
    (r) => r.query.get('kind') === null && r.query.get('identity_id') === null,
  );
}

/** 事件流表元素：分页器与表格是同级兄弟，从分页器的 aria-label 反查。 */
function eventsTable(): HTMLTableElement {
  const table = screen.getByLabelText('事件流分页').previousElementSibling;
  if (!(table instanceof HTMLTableElement)) throw new Error('事件流表未找到');
  return table;
}

/** 取包含指定单元格文字的表格行。 */
function rowOf(cellText: string): HTMLElement {
  const row = screen.getByText(cellText).closest('tr');
  if (!row) throw new Error(`${cellText} 不在表格行内`);
  return row;
}

/** 追加到 fake 事件种子的额外事件行（event_id 递增，ts 随之走）。 */
function extraEvent(eventId: number, kind: string, identityId: string | null, reason: string): FakeSchedulingEvent {
  return {
    event_id: eventId,
    ts: `2026-12-28T0${eventId % 10}:00:00.000Z`,
    identity_id: identityId,
    caller_id: null,
    kind,
    reason,
    correlation_id: `req_extra_${eventId}`,
    actor: null,
    source_ip: null,
    before_state: null,
    after_state: null,
    details: {},
  };
}

describe('熔断横幅：由三类调度事件重建', () => {
  it('冻结事件让横幅出现：scope/reason/identity/ts 来自 fake 事件', async () => {
    open();
    const banner = await screen.findByTestId('breaker-banner');
    expect(banner).toHaveTextContent('通道二熔断中');
    expect(banner).toHaveTextContent('tos_violation');
    expect(banner).toHaveTextContent('seat-0031');
    // 时间本地化渲染，title 保留原始 ISO（原始 UTC 时刻）
    expect(within(banner).getByTitle('2026-12-27T22:31:00.000Z')).toBeInTheDocument();

    // 重建取数走「limit=1 读 total 再取末页」策略：channel_frozen 两次请求
    const frozen = requestsTo(api, 'GET', '/admin/v1/scheduling/events').filter(
      (r) => r.query.get('kind') === 'channel_frozen',
    );
    expect(frozen).toHaveLength(2);
    expect(frozen[0]?.query.get('limit')).toBe('1');
    expect(frozen[0]?.query.get('offset')).toBe('0');
    // 等事件流也就绪，避免测试结束后仍有数据集更新（act 警告）
    expect(await screen.findByText(/共 3 条/)).toBeInTheDocument();
  });

  it('恢复事件入列后重建为「无熔断」，恢复按钮禁用', async () => {
    api.events.push(extraEvent(4, 'channel_restored', null, '人工确认恢复'));
    open();
    expect(await screen.findByTestId('no-breaker')).toBeInTheDocument();
    expect(screen.queryByTestId('breaker-banner')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('no-breaker')).getByRole('button', { name: '恢复通道' })).toBeDisabled();
    expect(await screen.findByText(/共 4 条/)).toBeInTheDocument();
  });
});

describe('事件流：服务端分页与级别映射', () => {
  it('请求带 limit/offset，total 取响应，页内反序最新在上', async () => {
    open();
    expect(await screen.findByText(/共 3 条/)).toBeInTheDocument();
    const first = eventsTableRequests()[0];
    expect(first?.query.get('limit')).toBe('5');
    expect(first?.query.get('offset')).toBe('0');

    // 种子 event_id 1..3 升序取回，页内反序：3（channel_frozen）→ 2 → 1
    const rows = [...eventsTable().querySelectorAll('tbody tr')].map((tr) => tr.textContent ?? '');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('seat-0031 · channel_frozen · tos_violation');
    expect(rows[1]).toContain('seat-0211 · dispatch_finished');
    expect(rows[2]).toContain('seat-0203 · quota_exhausted');
    // 等熔断横幅也就绪（breaker 重建链最慢），避免测试结束后仍有更新
    expect(await screen.findByTestId('breaker-banner')).toBeInTheDocument();
  });

  it('级别按 kind 映射：quota_exhausted→中、channel_frozen→最高；动作列取 details 处置字段', async () => {
    open();
    await screen.findByText(/共 3 条/);
    const rows = [...eventsTable().querySelectorAll('tbody tr')];
    // channel_frozen → crit「最高」，动作取 details.scope
    expect(rows[0]?.textContent).toContain('最高');
    expect(rows[0]?.textContent).toContain('channel:channel2');
    // quota_exhausted → warn「中」，details 无处置字段 → 动作「—」
    expect(rows[2]?.textContent).toContain('中');
    expect(rows[2]?.textContent).toContain('—');
    expect(await screen.findByTestId('breaker-banner')).toBeInTheDocument();
  });

  it('翻页携带 offset 重新请求，行集来自服务端切片', async () => {
    api.events.push(
      extraEvent(10, 'quota_exhausted', 'seat-0203', '配额类 429：RESOURCE_EXHAUSTED'),
      extraEvent(11, 'dispatch_finished', 'seat-0211', '会话派单完成'),
      extraEvent(12, 'dispatch_finished', 'seat-0187', '会话派单完成'),
      extraEvent(13, 'dispatch_finished', 'seat-0219', '会话派单完成'),
      extraEvent(14, 'dispatch_finished', 'seat-0240', '会话派单完成'),
      // 未知 kind：不在映射表内，按 info 渲染且不丢行
      extraEvent(15, 'warmup_passed', 'seat-0301', '预热通过'),
    );
    open();
    expect(await screen.findByText(/共 9 条/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(eventsTableRequests()).toHaveLength(2));
    expect(eventsTableRequests()[1]?.query.get('offset')).toBe('5');
    expect(eventsTableRequests()[1]?.query.get('limit')).toBe('5');
    // 第 2 页只剩 event_id 12..15（页内反序 15 → 12），未知 kind 行在其中
    expect(await screen.findByText('seat-0301 · warmup_passed · 预热通过')).toBeInTheDocument();
    expect(screen.queryByText('seat-0031 · channel_frozen · tos_violation')).not.toBeInTheDocument();
    const rows = [...eventsTable().querySelectorAll('tbody tr')];
    expect(rows).toHaveLength(4);
    // 未知 kind → info「信息」，不丢行
    expect(rows[0]?.textContent).toContain('warmup_passed');
    expect(rows[0]?.textContent).toContain('信息');
    expect(await screen.findByTestId('breaker-banner')).toBeInTheDocument();
  });

  it('「刷新」重发当前查询：push 未知 kind 后刷新可见新行', async () => {
    open();
    await screen.findByText(/共 3 条/);
    api.events.push(extraEvent(4, 'warmup_passed', 'seat-0302', '预热通过（未知 kind 演练）'));
    await user.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/共 4 条/)).toBeInTheDocument();
    expect(await screen.findByText('seat-0302 · warmup_passed · 预热通过（未知 kind 演练）')).toBeInTheDocument();
    expect(await screen.findByTestId('breaker-banner')).toBeInTheDocument();
  });
});

describe('恢复通道：两段式确认（KeyTables REVOKE_CONFIRM_RESET_MS 模式）', () => {
  it('确认分支：第二次点击才 POST restore，成功后横幅回到「无熔断」', async () => {
    open();
    const banner = await screen.findByTestId('breaker-banner');
    await user.click(within(banner).getByRole('button', { name: '恢复通道' }));
    // 第一次点击只进入待确认态，不发请求
    expect(requestsTo(api, 'POST', RESTORE_PATH)).toHaveLength(0);
    expect(within(banner).getByRole('button', { name: '确认恢复' })).toBeInTheDocument();
    expect(within(banner).getByRole('button', { name: '取消' })).toBeInTheDocument();

    await user.click(within(banner).getByRole('button', { name: '确认恢复' }));
    await waitFor(() => expect(requestsTo(api, 'POST', RESTORE_PATH)).toHaveLength(1));
    expect(requestsTo(api, 'POST', RESTORE_PATH)[0]?.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);

    // 成功后重拉 events：channel_restored 追加进事件，重建结果应为无熔断
    expect(await screen.findByTestId('no-breaker')).toBeInTheDocument();
    expect(screen.queryByTestId('breaker-banner')).not.toBeInTheDocument();
    expect(within(screen.getByTestId('no-breaker')).getByRole('button', { name: '恢复通道' })).toBeDisabled();
    // 事件流同步重取：恢复事件入列（channel_restored → info）
    expect(await screen.findByText(/channel_restored/)).toBeInTheDocument();
    expect(await screen.findByText(/共 4 条/)).toBeInTheDocument();
  });

  it('取消分支：待确认态点取消退回普通态，不发请求', async () => {
    open();
    const banner = await screen.findByTestId('breaker-banner');
    await user.click(within(banner).getByRole('button', { name: '恢复通道' }));
    expect(within(banner).getByRole('button', { name: '确认恢复' })).toBeInTheDocument();
    await user.click(within(banner).getByRole('button', { name: '取消' }));
    expect(within(banner).getByRole('button', { name: '恢复通道' })).toBeInTheDocument();
    expect(within(banner).queryByRole('button', { name: '确认恢复' })).not.toBeInTheDocument();
    expect(requestsTo(api, 'POST', RESTORE_PATH)).toHaveLength(0);
    // 横幅仍在：取消不改变熔断状态
    expect(screen.getByTestId('breaker-banner')).toBeInTheDocument();
    expect(await screen.findByText(/共 3 条/)).toBeInTheDocument();
  });
});

describe('缺口占位与常量表：不伪造数据', () => {
  it('规则与 SLO 显示数据源未提供占位，mock 规则名与 mock 指标不出现', async () => {
    open();
    const missing = await screen.findAllByTestId('missing-data');
    expect(missing).toHaveLength(2);
    expect(missing[0]).toHaveTextContent('告警规则与通知 · 数据源未提供');
    expect(missing[0]).toHaveTextContent('Alertmanager/Prometheus（add-observability-stack）');
    expect(missing[1]).toHaveTextContent('可观测 SLO 指标 · 数据源未提供');
    // mock fixtures 的规则名与 SLO 数值不得进入 live 视图
    expect(screen.queryByText('条款类 403')).not.toBeInTheDocument();
    expect(screen.queryByText('99.7%')).not.toBeInTheDocument();
    expect(screen.queryByText('影子运行')).not.toBeInTheDocument();
    // 等横幅与事件流就绪，避免测试结束后仍有数据集更新
    expect(await screen.findByTestId('breaker-banner')).toBeInTheDocument();
    expect(await screen.findByText(/共 3 条/)).toBeInTheDocument();
  });

  it('403 四分类常量表保留，本周次数列 live 显示「—」', async () => {
    open();
    expect(await screen.findByText('条款类')).toBeInTheDocument();
    expect(screen.getByText('人机验证')).toBeInTheDocument();
    // 四行的周计数都是「—」，fixtures 演示值不出现
    for (const type of ['条款类', '认证类', '模型白名单拒绝', '人机验证']) {
      expect(within(rowOf(type)).getAllByText('—')).toHaveLength(1);
    }
    expect(screen.queryByText('1（演练）')).not.toBeInTheDocument();
    expect(screen.queryByText('17')).not.toBeInTheDocument();
    expect(await screen.findByTestId('breaker-banner')).toBeInTheDocument();
    expect(await screen.findByText(/共 3 条/)).toBeInTheDocument();
  });
});

describe('凭证与角色', () => {
  it('事件查询被 401 拒绝时清凭证整页回到 token 输入', async () => {
    api.failures.set('GET /admin/v1/scheduling/events', () =>
      jsonResponse(401, errorBody('admin_unauthorized', 'admin authentication required', 'req_alerts401')),
    );
    open();
    const prompt = await screen.findByTestId('admin-token-prompt');
    expect(prompt).toHaveTextContent('admin_unauthorized');
    expect(prompt).toHaveTextContent('重新输入');
    // 401 后传输层已清凭证，不残留半截数据
    expect(screen.queryByTestId('breaker-banner')).not.toBeInTheDocument();
    expect(screen.queryByTestId('no-breaker')).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-session')).toHaveTextContent('未输入');
  });

  it('ops 只读角色：恢复按钮禁用，全程无 restore 请求', async () => {
    // ops 角色来自此前某次 403 的会话降级（告警页无 admin-only 读，直接置入降级态）
    setAdminToken(OPS_TOKEN);
    demoteToReadOnly();
    open();
    const banner = await screen.findByTestId('breaker-banner');
    expect(within(banner).getByRole('button', { name: '恢复通道' })).toBeDisabled();
    // 只读会话全程没有写请求（读请求都是 reader 可用的 events 查询）
    expect(api.requests.every((r) => r.method !== 'POST')).toBe(true);
    expect(screen.getByTestId('admin-session')).toHaveTextContent('角色 ops');
    expect(await screen.findByText(/共 3 条/)).toBeInTheDocument();
  });
});

describe('mock 模式回归：fixtures 经同一投影渲染', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_MODE', 'mock');
  });

  it('告警页照旧渲染 fixtures：横幅、规则、SLO 与 403 周计数', async () => {
    open();
    // 横幅来自 alerts:breaker 模拟器（语义对齐 fixture：通道二、tos_violation、seat-0031）
    const banner = await screen.findByTestId('breaker-banner');
    expect(banner).toHaveTextContent('通道二熔断中');
    expect(banner).toHaveTextContent('tos_violation');
    expect(banner).toHaveTextContent('seat-0031');
    expect(banner).toHaveTextContent('昨日 22:31（演练注入）');
    // 规则表与 SLO 卡走 fixtures，不出现占位
    expect(await screen.findByText('条款类 403')).toBeInTheDocument();
    expect(screen.getByText('99.7%')).toBeInTheDocument();
    expect(screen.queryByTestId('missing-data')).not.toBeInTheDocument();
    // 403 周计数保留 fixtures 文案
    expect(screen.getByText('1（演练）')).toBeInTheDocument();
    // 事件流经模拟器：fixtures 事件映射成调度事件行后渲染
    expect(await screen.findByText(/共 7 条/)).toBeInTheDocument();
  });
});
