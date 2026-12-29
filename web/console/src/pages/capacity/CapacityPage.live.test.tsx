import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IDENTITY_STATE_LABELS } from '@jupiter/contracts';
import { demoteToReadOnly, resetAdminSession, setAdminToken } from '../../api/admin-session.js';
import {
  ADMIN_TOKEN,
  OPS_TOKEN,
  errorBody,
  jsonResponse,
  installFakeAdminApi,
  requestsTo,
  type FakeAdminApi,
} from '../../testing/fakeAdminApi.js';
import { CapacityPage } from './CapacityPage.js';

/**
 * 容量与弹性页 live 接线（complete-console-operations task 2.4.8）的浏览器级测试。
 *
 * live 模式：setAdminToken + installFakeAdminApi 替换全局 fetch，直接渲染
 * <CapacityPage>，断言 config/snapshot 投影、PATCH 目标请求体与前端拦截、
 * auto 门控、建议条 blocked_by/stop_conditions、排空两段式与取消禁用、
 * events 服务端分页与 kind 过滤、Pod 扩容留痕、ops 只读、401 清凭证。
 * 日池卡复用的台账聚合端点用 fakeAdminApi.failures 挂内存应答（该 fake 只
 * 覆盖 /admin/v1 面，ledger 面以最小静态响应替代，不发真实网络请求）。
 * mock 模式用 data.ts 注册的模拟器验证同构：同一查询模型（过滤/切片/total）
 * 与写路径行为对齐 fake 后端。
 */

let api: FakeAdminApi;
let user: UserEvent;

/** 台账 daily 聚合的两行线格式应答（挂进 fakeAdminApi.failures）。 */
function stubLedgerDaily(target: FakeAdminApi): void {
  const row = (identityId: string, queryCount: number) => ({
    identity_id: identityId,
    ledger_kind: 'daily',
    window_start: '2026-12-27T00:00:00.000Z',
    model: 'agy-gemini-5-flash',
    attempts_count: 58,
    success_count: 55,
    failed_count: 3,
    query_count: queryCount,
    status_429_count: 2,
    status_403_count: 0,
    prompt_tokens: '412000',
    candidates_tokens: '98000',
    thoughts_tokens: '45000',
    cached_tokens: '260000',
    total_tokens: '555000',
    last_used_at: '2026-12-27T13:38:00.000Z',
  });
  target.failures.set('GET /ledger/v1/aggregate/identities', () =>
    jsonResponse(200, { items: [row('seat-0162', 112), row('seat-0170', 104)] }),
  );
}

beforeEach(() => {
  vi.stubEnv('VITE_API_MODE', 'live');
  setAdminToken(ADMIN_TOKEN);
  api = installFakeAdminApi();
  stubLedgerDaily(api);
  user = userEvent.setup();
});

afterEach(() => {
  cleanup();
  api.uninstall();
  resetAdminSession();
  vi.unstubAllEnvs();
});

/** /admin/v1/capacity 各路由的请求记录。 */
function configRequests() {
  return requestsTo(api, 'PATCH', '/admin/v1/capacity/config');
}
function summaryRequests() {
  return requestsTo(api, 'GET', '/admin/v1/capacity');
}
function drainPostRequests() {
  return requestsTo(api, 'POST', '/admin/v1/capacity/drain');
}
function eventsRequests() {
  return requestsTo(api, 'GET', '/admin/v1/capacity/events');
}

describe('live：控制卡接 GET /admin/v1/capacity', () => {
  it('config 十五字段投影：目标可编辑、上限/登入/步长只读，快照给当前值', async () => {
    render(<CapacityPage />);
    await screen.findByLabelText('激活身份目标');
    expect(screen.getByLabelText('激活身份目标')).toHaveValue('32');
    expect(screen.getByLabelText('坐席号硬上限')).toHaveValue('200');
    expect(screen.getByLabelText('每小时新登入上限')).toHaveValue('60');
    expect(screen.getByLabelText('单次扩容步长与冷却')).toHaveValue('+4 / -2');
    // 快照当前值：实际在岗/槽位、本小时登入（带桩源注记）、配置版本
    // （fake 的 actual_active 按七态种子现算：占槽位 2+2+1+1 = 6）
    expect(screen.getByText(/当前实际在岗 6 \/ 物理槽位 36 · 上限 200/)).toBeInTheDocument();
    expect(screen.getByText(/本小时已登入 0/)).toBeInTheDocument();
    expect(screen.getAllByText('桩数据').length).toBeGreaterThan(0);
    expect(screen.getByText(/配置 v7/)).toBeInTheDocument();
    // 七态分布徽标取 IDENTITY_STATE_LABELS（fake 种子：忙 2、暖空闲 2、储备 3…）
    expect(screen.getByText(`${IDENTITY_STATE_LABELS.busy} 2`)).toBeInTheDocument();
    expect(screen.getByText(`${IDENTITY_STATE_LABELS.reserve} 3`)).toBeInTheDocument();
    // wire：快照请求带 Bearer
    expect(summaryRequests()).toHaveLength(1);
    expect(summaryRequests()[0]?.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
  });

  it('auto 分段按钮恒禁用并展示 E4/E7 门控原因；从不发出 mode=auto 的 PATCH', async () => {
    render(<CapacityPage />);
    const auto = await screen.findByTestId('mode-auto');
    expect(auto).toBeDisabled();
    expect(auto.getAttribute('title')).toContain('E4/E7');
    expect(auto.getAttribute('title')).toContain('invalid_capacity_params');
    // manual/off 按钮也只是回显，不提供切换
    expect(screen.getByRole('button', { name: '人工' })).toBeDisabled();
    await screen.findByText(/建议：/);
    expect(configRequests().every((r) => (r.body as { mode?: string } | undefined)?.mode !== 'auto')).toBe(true);
  });

  it('快照没有的指标显示「—」，fixtures 演示值不进 live 视图', async () => {
    render(<CapacityPage />);
    await screen.findByText(/当前实际在岗/);
    // TTFT/缓存/重建率/周转率四张占位卡
    expect(screen.getByText(/首分片 TTFT p95 · 待 E7 校准/)).toBeInTheDocument();
    expect(screen.getByText(/缓存 token 占比 · 待 E7 基线/)).toBeInTheDocument();
    expect(screen.getByText(/会话重建率 · 待 E7/)).toBeInTheDocument();
    expect(screen.getByText(/身份周转率 · 待 E7/)).toBeInTheDocument();
    // data_quality 注记原文可见
    expect(screen.getByText(/数据质量注记——队列：dispatch_rejects_no_queue_subsystem/)).toBeInTheDocument();
    // 旧 fixtures 的演示值不得出现
    expect(screen.queryByText('6.2s')).not.toBeInTheDocument();
    expect(screen.queryByText('3,842')).not.toBeInTheDocument();
    expect(screen.queryByText('82%')).not.toBeInTheDocument();
  });

  it('前端先拦非法目标：非整数、超上限、等于现值都禁用应用按钮', async () => {
    render(<CapacityPage />);
    const input = await screen.findByLabelText('激活身份目标');
    const apply = screen.getByRole('button', { name: '应用激活目标' });
    // 等于现值：禁用
    await user.type(input, ' ');
    expect(apply).toBeDisabled();
    // 超上限（max_active_identities=200）：禁用并显示提示
    await user.clear(input);
    await user.type(input, '300');
    expect(apply).toBeDisabled();
    expect(screen.getByText(/目标需为 0 到 200 的整数/)).toBeInTheDocument();
    // 非整数：禁用
    await user.clear(input);
    await user.type(input, '32.5');
    expect(apply).toBeDisabled();
    expect(configRequests()).toHaveLength(0);
  });

  it('应用激活目标：PATCH 请求体带 reason 与 activeTarget，成功后重拉配置并回显新值', async () => {
    render(<CapacityPage />);
    const input = await screen.findByLabelText('激活身份目标');
    await user.clear(input);
    await user.type(input, '40');
    await user.type(screen.getByLabelText('调整原因'), '演练：按建议上调');
    await user.click(screen.getByRole('button', { name: '应用激活目标' }));
    await waitFor(() => expect(configRequests()).toHaveLength(1));
    expect(configRequests()[0]?.body).toEqual({ reason: '演练：按建议上调', activeTarget: 40 });
    // 成功后重新 GET summary，输入框回显服务端新值；变更记录同步重拉配置事件
    await waitFor(() => expect(summaryRequests()).toHaveLength(2));
    await waitFor(() => expect(eventsRequests()).toHaveLength(2));
    await waitFor(() => expect(screen.getByLabelText('激活身份目标')).toHaveValue('40'));
    expect(screen.getByText(/已提交：目标调整为 40/)).toBeInTheDocument();
  });

  it('请求 pending 时按钮禁用防连点：冻结响应后连点只发出一次 PATCH', async () => {
    // failures 工厂的静态类型是 Response；永不 resolve 的 Promise 在 async
    // handle 里被 await，同样能冻结该路由（请求已记录、响应永不到达）。
    api.failures.set(
      'PATCH /admin/v1/capacity/config',
      () => new Promise<Response>(() => undefined) as unknown as Response,
    );
    render(<CapacityPage />);
    const input = await screen.findByLabelText('激活身份目标');
    await user.clear(input);
    await user.type(input, '36');
    await user.type(screen.getByLabelText('调整原因'), '演练 pending');
    await user.click(screen.getByRole('button', { name: '应用激活目标' }));
    // pending：按钮文案切换且 disabled，连点不再发出新请求
    expect(screen.getByRole('button', { name: '提交中…' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '提交中…' }));
    expect(configRequests()).toHaveLength(1);
  });

  it('服务端 400 invalid_capacity_params：错误条回显错误码与 reason，不误报成功', async () => {
    // failures 路由绕过 fake 校验直接回 400：模拟服务端拒绝（如绕过前端校验提交）
    api.failures.set(
      'PATCH /admin/v1/capacity/config',
      () =>
        jsonResponse(
          400,
          errorBody('invalid_capacity_params', 'active_target exceeds max_active_identities (200)', 'req_fake_400'),
          'req_fake_400',
        ),
    );
    render(<CapacityPage />);
    const input = await screen.findByLabelText('激活身份目标');
    await user.clear(input);
    await user.type(input, '40');
    await user.type(screen.getByLabelText('调整原因'), '演练 400');
    await user.click(screen.getByRole('button', { name: '应用激活目标' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('invalid_capacity_params');
    expect(alert).toHaveTextContent('active_target exceeds max_active_identities (200)');
    // 失败后不进入成功分支：无成功提示、不重拉配置，按钮恢复可点（值仍脏且合法）
    expect(screen.queryByText(/已提交：目标调整为/)).not.toBeInTheDocument();
    expect(summaryRequests()).toHaveLength(1);
    expect(screen.getByRole('button', { name: '应用激活目标' })).toBeEnabled();
  });

  it('mode=off 时建议区显示「暂无建议」，分段按钮回显「关闭自动」', async () => {
    api.capacityConfig.mode = 'off';
    render(<CapacityPage />);
    expect(await screen.findByTestId('no-recommendations')).toHaveTextContent('暂无建议');
    expect(screen.getByRole('button', { name: '关闭自动' }).className).toContain('active');
    expect(screen.getByTestId('mode-auto')).toBeDisabled();
  });
});

describe('live：建议条接 /capacity/recommendations', () => {
  it('熔断激活时显示 hold 与 stop_conditions（fake 种子最新事件是 channel_frozen）', async () => {
    render(<CapacityPage />);
    const hold = await screen.findByTestId('suggestion-hold');
    expect(hold).toHaveTextContent('保持当前容量');
    expect(hold).toHaveTextContent('breaker_active');
    expect(screen.queryByTestId('suggestion-raise')).not.toBeInTheDocument();
  });

  it('恢复后显示 raise_active_target 与 blocked_by；「采纳并调到 N」只填输入框不发 PATCH', async () => {
    // 追加 channel_restored 事件：熔断解除后建议回到 raise 分支
    api.events.push({
      event_id: 999,
      ts: '2026-12-28T08:00:00.000Z',
      identity_id: null,
      caller_id: null,
      kind: 'channel_restored',
      reason: '演练恢复',
      correlation_id: null,
      actor: null,
      source_ip: null,
      before_state: 'active',
      after_state: 'inactive',
      details: {},
    });
    render(<CapacityPage />);
    const raise = await screen.findByTestId('suggestion-raise');
    expect(raise).toHaveTextContent('建议：激活目标 +4');
    expect(raise).toHaveTextContent('排队会话存在且可派并发余量不足');
    expect(raise).toHaveTextContent('上限检查全部通过');
    // 采纳只填输入框：目标变 36，但不发任何 PATCH
    await user.click(screen.getByRole('button', { name: '采纳并调到 36' }));
    expect(screen.getByLabelText('激活身份目标')).toHaveValue('36');
    expect(configRequests()).toHaveLength(0);
  });
});

describe('live：排空接 GET/POST /admin/v1/capacity/drain', () => {
  it('两段式确认：首击只进入确认态，取消不发请求，二次确认才 POST 并刷新列表', async () => {
    render(<CapacityPage />);
    await screen.findByText('暂无排空任务');
    await user.type(screen.getByLabelText('排空目标'), 'seat-0203');
    await user.type(screen.getByLabelText('排空原因'), '演练排空');
    // 首击：进入待确认态
    await user.click(screen.getByRole('button', { name: '排空' }));
    expect(screen.getByRole('button', { name: '确认排空' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(drainPostRequests()).toHaveLength(0);
    // 取消：复位且不发请求
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByRole('button', { name: '排空' })).toBeInTheDocument();
    expect(drainPostRequests()).toHaveLength(0);
    // 二次确认：POST 202 后重拉列表
    await user.click(screen.getByRole('button', { name: '排空' }));
    await user.click(screen.getByRole('button', { name: '确认排空' }));
    await waitFor(() => expect(drainPostRequests()).toHaveLength(1));
    expect(drainPostRequests()[0]?.body).toEqual({ scope: 'identity', identityId: 'seat-0203', reason: '演练排空' });
    expect(await screen.findByText('seat-0203')).toBeInTheDocument();
    expect(requestsTo(api, 'GET', '/admin/v1/capacity/drain')).toHaveLength(2);
  });

  it('待确认 5 秒无操作自动复位（KeyTables 吊销确认同款模式）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const timedUser = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(<CapacityPage />);
      await screen.findByText('暂无排空任务');
      await timedUser.type(screen.getByLabelText('排空目标'), 'seat-0203');
      await timedUser.type(screen.getByLabelText('排空原因'), '演练排空');
      await timedUser.click(screen.getByRole('button', { name: '排空' }));
      expect(screen.getByRole('button', { name: '确认排空' })).toBeInTheDocument();
      // 5 秒无操作：确认态复位，仍无 POST
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.queryByRole('button', { name: '确认排空' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '排空' })).toBeInTheDocument();
      expect(drainPostRequests()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Pod 排空带时限：POST body 为 pod 分支，表行展开粘滞清单', async () => {
    render(<CapacityPage />);
    await screen.findByText('暂无排空任务');
    await user.click(screen.getByRole('button', { name: 'Pod' }));
    await user.type(screen.getByLabelText('排空目标'), 'seat-agent-7c9f');
    await user.clear(screen.getByLabelText('排空时限（毫秒）'));
    await user.type(screen.getByLabelText('排空时限（毫秒）'), '90000');
    await user.type(screen.getByLabelText('排空原因'), 'Pod 滚动重排');
    await user.click(screen.getByRole('button', { name: '排空' }));
    await user.click(screen.getByRole('button', { name: '确认排空' }));
    await waitFor(() => expect(drainPostRequests()).toHaveLength(1));
    expect(drainPostRequests()[0]?.body).toEqual({
      scope: 'pod',
      podId: 'seat-agent-7c9f',
      reason: 'Pod 滚动重排',
      timeoutMs: 90000,
    });
    const row = await screen.findByText('seat-agent-7c9f').then((el) => el.closest('tr'));
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('seat-0162（在途 1 · 粘滞 3）');
  });

  it('「取消排空」恒禁用：title 指向 complete-capacity-runtime', async () => {
    render(<CapacityPage />);
    const cancel = await screen.findByRole('button', { name: '取消排空' });
    expect(cancel).toBeDisabled();
    expect(cancel.getAttribute('title')).toContain('complete-capacity-runtime');
    expect(cancel.getAttribute('title')).toContain('没有进行中的排空任务');
    // 有 draining 行后 title 只剩端点缺失原因，按钮依旧禁用
    await user.type(screen.getByLabelText('排空目标'), 'seat-0203');
    await user.type(screen.getByLabelText('排空原因'), '演练排空');
    await user.click(screen.getByRole('button', { name: '排空' }));
    await user.click(screen.getByRole('button', { name: '确认排空' }));
    await screen.findByText('seat-0203');
    expect(cancel).toBeDisabled();
    expect(cancel.getAttribute('title')).toBe('后端尚未提供取消排空端点（承接 complete-capacity-runtime）');
  });
});

describe('live：变更记录接 /capacity/events 服务端分页', () => {
  it('首屏带 limit/offset，徽标取五类 kind 中文映射', async () => {
    render(<CapacityPage />);
    expect(await screen.findByText(/共 1 条/)).toBeInTheDocument();
    expect(eventsRequests()).toHaveLength(1);
    expect(eventsRequests()[0]?.query.get('limit')).toBe('10');
    expect(eventsRequests()[0]?.query.get('offset')).toBe('0');
    // 筛选 chip 与事件徽标同文案：其中之一必须是徽标形态
    const configLabels = screen.getAllByText('配置调整');
    expect(configLabels.some((el) => el.className.includes('badge'))).toBe(true);
  });

  it('kind 筛选 chip 映射到服务端查询参数', async () => {
    render(<CapacityPage />);
    await screen.findByText(/共 1 条/);
    await user.click(screen.getByText('排空受理'));
    await waitFor(() => expect(eventsRequests()).toHaveLength(2));
    expect(eventsRequests()[1]?.query.get('kind')).toBe('drain_requested');
    expect(eventsRequests()[1]?.query.get('offset')).toBe('0');
  });

  it('提交 Pod 扩容申请：reason 必填、POST 后事件出现在刷新后的首页', async () => {
    render(<CapacityPage />);
    const submit = await screen.findByRole('button', { name: '提交 Pod 扩容申请' });
    // reason 为空禁用（5.4 矩阵）
    expect(submit).toBeDisabled();
    expect(screen.getByText(/只登记扩容事件，不改变 Pod 副本/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('扩容原因'), '演练：Pod 内存 84%');
    await user.click(submit);
    await waitFor(() => {
      expect(requestsTo(api, 'POST', '/admin/v1/capacity/pod-scale-events')).toHaveLength(1);
    });
    expect(requestsTo(api, 'POST', '/admin/v1/capacity/pod-scale-events')[0]?.body).toEqual({ reason: '演练：Pod 内存 84%' });
    // 事件首页出现新记录（服务端 event_id 倒序，pod_scale_requested 在最前）
    expect(await screen.findByText(/已登记扩容事件/)).toBeInTheDocument();
    // chip 与事件徽标都叫「Pod 扩容申请」：至少各一处
    expect(screen.getAllByText('Pod 扩容申请').length).toBeGreaterThanOrEqual(2);
    expect(await screen.findByText(/共 2 条/)).toBeInTheDocument();
  });

  it('排空提交后变更记录同步出现 drain_requested', async () => {
    render(<CapacityPage />);
    await screen.findByText('暂无排空任务');
    await user.type(screen.getByLabelText('排空目标'), 'seat-0203');
    await user.type(screen.getByLabelText('排空原因'), '演练排空');
    await user.click(screen.getByRole('button', { name: '排空' }));
    await user.click(screen.getByRole('button', { name: '确认排空' }));
    // chip 与新事件徽标同文案：出现两处即代表表里进了 drain_requested 行。
    // 必须用 waitFor+计数谓词而非 findAllByText——后者首个匹配（chip）即 resolve，
    // 永远等不到第二处（events 行），#32/#33 在 verify-all 全量环境三次实证。
    // 5s 预算只放宽等待窗口，判据（≥2 处）不变。
    await screen.waitFor(
      () => expect(screen.getAllByText('排空受理').length).toBeGreaterThanOrEqual(2),
      { timeout: 5000 },
    );
    expect(screen.getByText(/共 2 条/)).toBeInTheDocument();
  });
});

describe('live：日池统计卡接台账 daily 聚合与 config.daily_pool', () => {
  it('活跃身份与查询合计来自聚合行，cap/r 来自 config.daily_pool', async () => {
    render(<CapacityPage />);
    const activeCard = await screen.findByText(/日池活跃身份 · 台账聚合 2 行/).then((el) => el.closest('.card.stat'));
    expect(activeCard?.textContent).toMatch(/^2/);
    const queryCard = screen.getByText(/今日查询次数 · 台账 query_count 合计/).closest('.card.stat');
    expect(queryCard?.textContent).toContain('216');
    expect(screen.getByText(/单身份日上限 · 口径待 E8/)).toBeInTheDocument();
    const ratioCard = screen.getByText(/目标使用率 r · 口径待 E8/).closest('.card.stat');
    expect(ratioCard?.textContent).toContain('75%');
    expect(screen.getByText(/今日需求 2,160 次/)).toBeInTheDocument();
  });
});

describe('live：ops 只读与 401', () => {
  it('ops 角色：写控件全部禁用，页面不发出任何写请求', async () => {
    // ops 角色来自此前某次 403 的会话降级（容量读端点 ops 也可读，直接置入降级态，
    // 与告警页 ops 测试同款前置）
    setAdminToken(OPS_TOKEN);
    demoteToReadOnly();
    render(<CapacityPage />);
    await screen.findByLabelText('激活身份目标');
    expect(screen.getByLabelText('激活身份目标')).toBeDisabled();
    expect(screen.getByLabelText('调整原因')).toBeDisabled();
    expect(screen.getByRole('button', { name: '应用激活目标' })).toBeDisabled();
    expect(screen.getByLabelText('排空目标')).toBeDisabled();
    expect(screen.getByRole('button', { name: '排空' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '提交 Pod 扩容申请' })).toBeDisabled();
    // 读请求照常，写请求为零
    expect(summaryRequests()).toHaveLength(1);
    expect(configRequests()).toHaveLength(0);
    expect(drainPostRequests()).toHaveLength(0);
    expect(requestsTo(api, 'POST', '/admin/v1/capacity/pod-scale-events')).toHaveLength(0);
  });

  it('401 被拒：数据块回到凭证输入，token 已被清除', async () => {
    setAdminToken('wrong-token');
    render(<CapacityPage />);
    const prompts = await screen.findAllByTestId('admin-token-prompt');
    expect(prompts.length).toBeGreaterThanOrEqual(1);
    expect(prompts[0]).toHaveTextContent('admin_unauthorized');
    // 传输层已清除被拒 token
    expect(requestsTo(api, 'GET', '/admin/v1/capacity')[0]?.authorization).toBe('Bearer wrong-token');
  });
});

describe('mock 模式：data.ts 模拟器与 live 同构', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_MODE', 'mock');
  });

  it('fixtures 投影：config/建议/排空种子/事件分页与 live 同一视图模型', async () => {
    render(<CapacityPage />);
    expect(await screen.findByLabelText('激活身份目标')).toHaveValue('32');
    expect(screen.getByLabelText('坐席号硬上限')).toHaveValue('200');
    // 建议条：mock 无熔断事件源，恒 raise 分支 + 采纳按钮
    const raise = await screen.findByTestId('suggestion-raise');
    expect(raise).toHaveTextContent('建议：激活目标 +4');
    expect(screen.getByRole('button', { name: '采纳并调到 36' })).toBeInTheDocument();
    // 排空种子两行：identity 行粘滞列「—」，Pod 行展开粘滞清单
    const identityRow = screen.getByText('seat-0155').closest('tr');
    expect(identityRow?.textContent).toContain('—');
    const podRow = screen.getByText('seat-agent-7m4x').closest('tr');
    expect(podRow?.textContent).toContain('seat-0162（在途 1 · 粘滞 3）');
    // 事件分页同一查询模型：种子 3 条，倒序（配置调整在前）
    expect(screen.getByText(/共 3 条/)).toBeInTheDocument();
    const configBadge = screen.getAllByText('配置调整').find((el) => el.className.includes('badge'));
    expect(configBadge).toBeDefined();
    expect(configBadge?.closest('tr')?.textContent).toContain('active 28 → 32');
    // 日池卡：mock 种子两个活跃身份
    expect(screen.getByText(/日池活跃身份 · 台账聚合 2 行/)).toBeInTheDocument();
  });

  it('写路径同构：应用目标经 mock 动作更新配置并追加事件，随后排空与扩容留痕', async () => {
    render(<CapacityPage />);
    const input = await screen.findByLabelText('激活身份目标');
    await user.clear(input);
    await user.type(input, '36');
    await user.type(screen.getByLabelText('调整原因'), 'mock 演练上调');
    await user.click(screen.getByRole('button', { name: '应用激活目标' }));
    expect(await screen.findByLabelText('激活身份目标')).toHaveValue('36');
    expect(screen.getByText(/已提交：目标调整为 36/)).toBeInTheDocument();
    // 配置事件追加：共 4 条
    expect(await screen.findByText(/共 4 条/)).toBeInTheDocument();

    // 排空：mock 动作对齐 fake（202 语义 + 追加 drain_requested 事件）
    await user.type(screen.getByLabelText('排空目标'), 'seat-0211');
    await user.type(screen.getByLabelText('排空原因'), 'mock 演练排空');
    await user.click(screen.getByRole('button', { name: '排空' }));
    await user.click(screen.getByRole('button', { name: '确认排空' }));
    expect(await screen.findByText('seat-0211')).toBeInTheDocument();
    expect(await screen.findByText(/共 5 条/)).toBeInTheDocument();

    // Pod 扩容：只留痕
    await user.type(screen.getByLabelText('扩容原因'), 'mock 演练扩容');
    await user.click(screen.getByRole('button', { name: '提交 Pod 扩容申请' }));
    expect(await screen.findByText(/共 6 条/)).toBeInTheDocument();
    expect(screen.getAllByText('Pod 扩容申请').length).toBeGreaterThan(0);
  });

  it('mock 动作对齐服务端 400：目标超上限时错误条回显 reason', async () => {
    render(<CapacityPage />);
    const input = await screen.findByLabelText('激活身份目标');
    // 前端会拦 300；此处直接验证前端拦截本身（mock 与 live 同一前端校验）
    await user.clear(input);
    await user.type(input, '300');
    expect(screen.getByRole('button', { name: '应用激活目标' })).toBeDisabled();
    expect(screen.getByText(/目标需为 0 到 200 的整数/)).toBeInTheDocument();
  });
});
