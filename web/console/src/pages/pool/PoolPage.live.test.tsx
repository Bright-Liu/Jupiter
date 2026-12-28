import { IDENTITY_STATE_LABELS } from '@jupiter/contracts';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';
import { resetAdminSession, setAdminToken } from '../../api/admin-session.js';
import { formatLocalDateTime } from '../../api/time-format.js';
import { ADMIN_TOKEN, OPS_TOKEN, installFakeAdminApi, requestsTo, type FakeAdminApi } from '../../testing/fakeAdminApi.js';

/**
 * 坐席池页 live 接线（complete-console-operations task 2.2）的浏览器级测试。
 *
 * 以 live 模式渲染整个应用，用假 seat-router 管理 API（fakeAdminApi）替换全局
 * fetch：在岗/冷却/冻结走 /admin/v1/scheduling/state 服务端分页，储备走
 * /admin/v1/identities，冻结关联走事件端点。重点验证「不伪造数据」：
 * chip→state 查询映射、服务端 total 分页、空态清除筛选、缺列「—」、
 * 前端过滤口径说明、禁用按钮不发写请求；mock fixtures 的演示值不进 live 视图。
 * 不发真实网络请求。
 */

let api: FakeAdminApi;
let user: UserEvent;

beforeEach(() => {
  vi.stubEnv('VITE_API_MODE', 'live');
  setAdminToken(ADMIN_TOKEN);
  api = installFakeAdminApi();
  user = userEvent.setup();
});

afterEach(() => {
  cleanup();
  api.uninstall();
  resetAdminSession();
  window.location.hash = '';
  vi.unstubAllEnvs();
});

/** 打开应用并落到指定 hash（缺省在岗子视图）。 */
function open(hash = '#tab=pool'): void {
  window.location.hash = hash;
  render(<App />);
}

/** /admin/v1/scheduling/state 的请求记录。 */
function stateRequests() {
  return requestsTo(api, 'GET', '/admin/v1/scheduling/state');
}

/** 取包含指定单元格文字的表格行。 */
function rowOf(cellText: string): HTMLElement {
  const row = screen.getByText(cellText).closest('tr');
  if (!row) throw new Error(`${cellText} 不在表格行内`);
  return row;
}

/** 写动作按钮断言：带「调度动作端点未提供」title 的按钮必须全部禁用（design 5.4 坐席池行）。 */
function disabledActionButtons(min: number): HTMLElement[] {
  const actionButtons = screen
    .getAllByRole('button')
    .filter((b) => b.getAttribute('title') === '调度动作端点未提供');
  expect(actionButtons.length).toBeGreaterThanOrEqual(min);
  for (const button of actionButtons) {
    expect(button).toBeDisabled();
  }
  return actionButtons;
}

describe('live：在岗子视图接 /admin/v1/scheduling/state', () => {
  it('首屏不带 state 参数，渲染服务端行与 total；fixtures 演示值不出现', async () => {
    open();
    // 假服务 9 行调度状态（七态除 reserve），默认页长 5，首页按 identity_id 升序
    expect(await screen.findByText('seat-0031')).toBeInTheDocument();
    expect(stateRequests()).toHaveLength(1);
    expect(stateRequests()[0]?.query.get('state')).toBeNull();
    expect(stateRequests()[0]?.query.get('limit')).toBe('5');
    expect(stateRequests()[0]?.query.get('offset')).toBe('0');
    // total 取服务端响应，渲染进分页器
    expect(screen.getByText(/共 9 条/)).toBeInTheDocument();
    // mock fixtures 的演示列值（判定、在岗时长）不进 live 视图
    expect(screen.queryByText('预警 B')).not.toBeInTheDocument();
    expect(screen.queryByText('2h 20m')).not.toBeInTheDocument();
  });

  it('chip→query 映射：点「忙」后请求带 state=busy，非忙行不渲染', async () => {
    open();
    await screen.findByText('seat-0031');
    await user.click(screen.getByRole('button', { name: '忙' }));
    // chip 切换触发新请求：state=busy、回到第一页
    await screen.findByText('seat-0203');
    const last = stateRequests().at(-1);
    expect(last?.query.get('state')).toBe('busy');
    expect(last?.query.get('offset')).toBe('0');
    // 暖空闲 / 冷却中行被服务端过滤掉
    expect(screen.queryByText('seat-0211')).not.toBeInTheDocument();
    expect(screen.queryByText('seat-0091')).not.toBeInTheDocument();
    expect(screen.getByText(/共 2 条/)).toBeInTheDocument();
  });

  it('服务端分页：翻页与改页长都发新请求，total 不变', async () => {
    open();
    await screen.findByText('seat-0031');
    // 翻到第 2 页：offset=5，出现第二页行
    await user.click(screen.getByRole('button', { name: '第 2 页' }));
    await waitFor(() => expect(stateRequests().at(-1)?.query.get('offset')).toBe('5'));
    expect(await screen.findByText('seat-0240')).toBeInTheDocument();
    expect(screen.queryByText('seat-0031')).not.toBeInTheDocument();
    // 改页长 10：新请求 limit=10 并回到第一页
    await user.selectOptions(screen.getByLabelText('每页条数'), '10');
    await waitFor(() => expect(stateRequests().at(-1)?.query.get('limit')).toBe('10'));
    expect(stateRequests().at(-1)?.query.get('offset')).toBe('0');
    expect(await screen.findByText('seat-0031')).toBeInTheDocument();
    expect(screen.getByText(/共 9 条/)).toBeInTheDocument();
  });

  it('空过滤结果显示空态与清除筛选入口，清除后恢复拉取', async () => {
    open();
    await screen.findByText('seat-0031');
    // 通道精确过滤 channel3 无任何行（假服务只有 channel1/channel2）
    await user.type(screen.getByLabelText('通道精确过滤'), 'channel3{Enter}');
    expect((await screen.findAllByText('当前筛选下无身份')).length).toBeGreaterThanOrEqual(1);
    expect(stateRequests().at(-1)?.query.get('channel')).toBe('channel3');
    expect(screen.getByText(/共 0 条/)).toBeInTheDocument();
    // 清除筛选：channel 参数消失，行恢复
    await user.click(screen.getByRole('button', { name: '清除筛选' }));
    await waitFor(() => expect(stateRequests().at(-1)?.query.get('channel')).toBeNull());
    expect(await screen.findByText('seat-0031')).toBeInTheDocument();
  });

  it('卸载 abort：在途请求被取消，卸载后无 setState/abort 报错输出', async () => {
    const errors: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    try {
      open();
      await screen.findByText('seat-0031');
      // 产生一次新的在途请求后立刻卸载（cleanup abort）
      await user.click(screen.getByRole('button', { name: '第 2 页' }));
      cleanup();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        errors.filter((e) => e.includes('update state') || e.includes('unmounted') || e.includes('abort')),
      ).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('状态徽标取 IDENTITY_STATE_LABELS；DTO 缺失列显示「—」', async () => {
    window.location.hash = '#tab=pool&view=cooldown';
    render(<App />);
    // 冷却行：徽标是 contracts 展示名「冷却中」，冷却截止有值
    expect(await screen.findByText('seat-0091')).toBeInTheDocument();
    const row = rowOf('seat-0091');
    expect(within(row).getByText(IDENTITY_STATE_LABELS.cooldown)).toBeInTheDocument();
    expect(within(row).getByTitle('2026-12-29T09:14:00.000Z')).toBeInTheDocument();
    // 末次错误分类 + 退出时间/退出原因/本周期消耗/CD 来源无来源 → 「—」
    expect(within(row).getAllByText('—').length).toBeGreaterThanOrEqual(4);
    // mock fixtures 的剩余/CD 来源演示值不进 live 视图
    expect(screen.queryByText('6d 19h')).not.toBeInTheDocument();
    expect(screen.queryByText('兜底 +7d')).not.toBeInTheDocument();
  });
});

describe('live：储备子视图接 /admin/v1/identities（前端过滤口径）', () => {
  it('全量返回过滤出储备态；搜索框只过滤已加载行并显示口径说明', async () => {
    window.location.hash = '#tab=pool&view=reserve';
    render(<App />);
    // 假服务 12 个身份中 3 个 reserve：0301/0302/0303
    expect(await screen.findByText('seat-0301')).toBeInTheDocument();
    expect(screen.getByText('seat-0302')).toBeInTheDocument();
    expect(screen.getByText('seat-0303')).toBeInTheDocument();
    // 非 reserve 身份不进储备子视图
    expect(screen.queryByText('seat-0187')).not.toBeInTheDocument();
    expect(screen.queryByText('seat-0031')).not.toBeInTheDocument();
    // 搜索为前端过滤：显示「仅过滤已加载 N 条」，不发新请求
    const identityRequests = requestsTo(api, 'GET', '/admin/v1/identities').length;
    await user.type(screen.getByLabelText('储备筛选'), '0301');
    expect(screen.getByText('仅过滤已加载 3 条（/identities 无服务端搜索，口径为全量返回后的前端过滤）')).toBeInTheDocument();
    expect(screen.getByText('seat-0301')).toBeInTheDocument();
    expect(screen.queryByText('seat-0302')).not.toBeInTheDocument();
    expect(requestsTo(api, 'GET', '/admin/v1/identities')).toHaveLength(identityRequests);
    // 无匹配 → 空态 + 清除筛选入口
    await user.type(screen.getByLabelText('储备筛选'), '-none');
    expect((await screen.findAllByText('当前筛选下无储备身份')).length).toBeGreaterThanOrEqual(1);
    await user.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(await screen.findByText('seat-0302')).toBeInTheDocument();
  });

  it('储备行无 DTO 来源的列显示「—」，登记时间本地化', async () => {
    window.location.hash = '#tab=pool&view=reserve';
    render(<App />);
    await screen.findByText('seat-0301');
    const row = rowOf('seat-0301');
    // 类型/部门/许可到期/历史用满次数/预热验证/标签 六列无来源
    expect(within(row).getAllByText('—').length).toBeGreaterThanOrEqual(6);
    expect(within(row).getByTitle('2026-12-20T01:00:00.000Z')).toBeInTheDocument();
  });
});

describe('live：冻结子视图关联 tos_frozen 与调度事件', () => {
  it('TOS 行取事件触发时间/原因，凭据卷与 Google 会话恒「—」', async () => {
    window.location.hash = '#tab=pool&view=frozen';
    render(<App />);
    await screen.findByText('seat-0031');
    const row = rowOf('seat-0031');
    // tos_frozen=true → 条款 403（TOS）；触发时间/原因来自该身份最近的冻结类事件
    expect(await within(row).findByText('条款 403（TOS）')).toBeInTheDocument();
    expect(await within(row).findByText(formatLocalDateTime('2026-12-27T22:31:00.000Z'))).toBeInTheDocument();
    expect(within(row).getByText('tos_violation')).toBeInTheDocument();
    // 凭据卷 / Google 会话两列后端不暴露，恒「—」；TOS 动作按钮禁用
    expect(within(row).getAllByText('—')).toHaveLength(2);
    expect(within(row).getByText('恢复通道（身份不恢复）')).toBeInTheDocument();
    // 熔断 critbox 出现并给出承接指引
    expect(screen.getByText(/整条通道处于熔断状态/)).toBeInTheDocument();
  });

  it('无事件的冻结行按管理员锁定渲染，不借用其他身份的事件', async () => {
    // 假服务加一个无事件的冻结身份（tos_frozen=false → 管理员锁定）
    api.stateRows.push({
      identity_id: 'seat-0044',
      channel: 'channel2',
      state: 'frozen',
      pod: null,
      inflight: null,
      max_concurrency: 2,
      allowed_models: ['agy-gemini-5-flash'],
      cooldown_until: null,
      quota_exhausted: null,
      last_error_class: null,
    });
    api.identities.push({
      identity_id: 'seat-0044',
      channel: 'channel2',
      project_ref: 'projects/jupiter-seat',
      credential_ref: 'kms://seats/seat-0044',
      allowed_models: ['agy-gemini-5-flash'],
      max_concurrency: 2,
      enabled: false,
      tos_frozen: false,
      cooldown_until: null,
      quota_exhausted: false,
      notes: '人工停用：许可转移',
      created_at: '2026-12-20T01:00:00.000Z',
      updated_at: '2026-12-26T06:00:00.000Z',
      state: 'frozen',
      pod: null,
      inflight: null,
    });
    window.location.hash = '#tab=pool&view=frozen';
    render(<App />);
    await screen.findByText('seat-0044');
    const row = rowOf('seat-0044');
    expect(await within(row).findByText('管理员锁定')).toBeInTheDocument();
    // 该身份无冻结事件：触发时间/原因「—」，事件关联只认本身份
    expect(await within(row).findByText('解锁')).toBeInTheDocument();
    expect(within(row).getAllByText('—')).toHaveLength(4);
    expect(within(row).queryByText('tos_violation')).not.toBeInTheDocument();
  });
});

describe('live：生命周期子视图', () => {
  it('周期事件按身份过滤分页；CD 分布与按项目信号是 MissingDataSource，不渲染 mock 结论', async () => {
    window.location.hash = '#tab=pool&view=lifecycle';
    render(<App />);
    // 事件表：假服务 3 条事件（无身份过滤时全量）
    expect(await screen.findByText('quota_exhausted')).toBeInTheDocument();
    expect(screen.getByText('dispatch_finished')).toBeInTheDocument();
    // 事件时间本地化（title 保留原始 ISO）
    expect(screen.getByTitle('2026-12-27T13:55:29.000Z')).toBeInTheDocument();
    // 按身份过滤发新请求，且其他身份的事件消失
    await user.type(screen.getByLabelText('身份 ID 精确过滤'), 'seat-0203{Enter}');
    await waitFor(() => {
      const events = requestsTo(api, 'GET', '/admin/v1/scheduling/events');
      expect(events.at(-1)?.query.get('identity_id')).toBe('seat-0203');
    });
    await waitFor(() => expect(screen.queryByText('channel_frozen')).not.toBeInTheDocument());
    expect(screen.getByText('quota_exhausted')).toBeInTheDocument();
    // 全量 CD 截止分布聚合端点缺失：块级占位，mock 的 118 / 周二 09:14 结论不出现
    expect(screen.getByTestId('missing-data')).toHaveTextContent('冷却截止时刻分布');
    expect(screen.queryByText('118')).not.toBeInTheDocument();
    expect(screen.queryByText('周二 09:14')).not.toBeInTheDocument();
    expect(screen.queryByText(/按项目算的信号/)).not.toBeInTheDocument();
  });
});

describe('live：写动作端点缺失期间的禁用矩阵（design 5.4）', () => {
  it('ops 凭证可读：页面照常渲染，且无任何写请求发出', async () => {
    resetAdminSession();
    setAdminToken(OPS_TOKEN);
    open();
    expect(await screen.findByText('seat-0031')).toBeInTheDocument();
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  it('admin 下在岗与冻结视图写按钮全部禁用，点击不产生任何请求', async () => {
    open();
    await screen.findByText('seat-0031');
    // 在岗视图：工具栏 3 个批量按钮 + 每行动作按钮
    const disabled = disabledActionButtons(8);
    const writesBefore = api.requests.filter((r) => r.method !== 'GET').length;
    for (const button of disabled) {
      await user.click(button).catch(() => undefined);
    }
    // 禁用按钮点击不产生任何写请求
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(writesBefore);

    // 冻结视图：恢复通道 / 解锁 / 回收站同样禁用
    await user.click(screen.getByRole('button', { name: '冻结' }));
    await screen.findByText('seat-0031');
    expect(await within(rowOf('seat-0031')).findByText('恢复通道（身份不恢复）')).toBeInTheDocument();
    const frozenDisabled = disabledActionButtons(1);
    for (const button of frozenDisabled) {
      await user.click(button).catch(() => undefined);
    }
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(writesBefore);
  });
});

describe('mock 模式回归：六子视图走 fixtures 模拟器，渲染不回归', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    user = userEvent.setup();
  });

  it('六子视图照常渲染 POOL 派生行，CD 分布等 mock 块级数据不丢', async () => {
    window.location.hash = '#tab=pool';
    render(<App />);
    // 在岗：POOL.active 派生状态行，全部=26 行（12 在岗 + 12 冷却 + 2 冻结），升序首页是冷却补充行
    expect(await screen.findByText('seat-0031')).toBeInTheDocument();
    expect(screen.getByText(/共 26 条/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '忙' }));
    expect(await screen.findByText('seat-0187')).toBeInTheDocument();
    expect(screen.getByText(/共 4 条/)).toBeInTheDocument();

    // 日池：次数/会话/429 取聚合 fixtures，cap 取 POOL.dailyPool
    await user.click(screen.getByRole('button', { name: '通道一日池' }));
    expect(await screen.findByText('87 / 120')).toBeInTheDocument();

    // 储备：前端过滤口径说明（储备身份 12 行）
    await user.click(screen.getByRole('button', { name: '储备' }));
    expect(await screen.findByText('seat-0301')).toBeInTheDocument();
    await user.type(screen.getByLabelText('储备筛选'), '0301');
    expect(screen.getByText(/仅过滤已加载 12 条/)).toBeInTheDocument();

    // 冷却中：state=cooldown 行（fixtures 派生 12 行）
    await user.click(screen.getByRole('button', { name: '冷却中' }));
    expect(await screen.findByText('seat-0055')).toBeInTheDocument();
    expect(screen.getByText(/共 12 条/)).toBeInTheDocument();

    // 冻结：tos 关联 + 熔断 critbox（mock 事件供触发时间/原因）
    await user.click(screen.getByRole('button', { name: '冻结' }));
    expect(await screen.findByText('seat-0031')).toBeInTheDocument();
    expect(await within(rowOf('seat-0031')).findByText('条款 403（TOS）')).toBeInTheDocument();
    expect(screen.getByText(/整条通道处于熔断状态/)).toBeInTheDocument();

    // 生命周期：事件表 + CD 分布 mock 结论保留（live 才是 MissingDataSource）
    await user.click(screen.getByRole('button', { name: '生命周期' }));
    expect(await screen.findByText('tos_403')).toBeInTheDocument();
    expect(screen.getByText('周二 09:14')).toBeInTheDocument();
    expect(screen.getByText('118')).toBeInTheDocument();
    expect(screen.getByText(/按项目算的信号/)).toBeInTheDocument();
    expect(screen.queryByTestId('missing-data')).not.toBeInTheDocument();
  });
});
