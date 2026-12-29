import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';
import { demoteToReadOnly, resetAdminSession, setAdminToken } from '../../api/admin-session.js';
import { formatLocalDateTime } from '../../api/index.js';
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
 * 调度策略页 live 接线（task 2.3.5）的浏览器级测试。
 *
 * 以 live 模式渲染整个应用，用假管理 API 替换全局 fetch：策略读初始为 null、
 * PATCH 后 version 自增，事件查询 strict 校验。重点验证「不伪造数据」：
 * policy=null 显示空态而非 mock 策略，派单理由只渲染 dispatch_finished 事件
 * 投影（不回退 fixtures 的 7 行假派单），参照表为页内常量在 live 照常渲染。
 * 不发真实网络请求。
 */
let api: FakeAdminApi;
let user: UserEvent;

beforeEach(() => {
  vi.stubEnv('VITE_API_MODE', 'live');
  api = installFakeAdminApi();
  user = userEvent.setup();
});

afterEach(() => {
  api.uninstall();
  resetAdminSession();
  window.location.hash = '';
  vi.unstubAllEnvs();
});

/** 打开应用并切到调度策略页（token 由用例自行设置）。 */
function open(): ReturnType<typeof render> {
  window.location.hash = '#tab=policy';
  return render(<App />);
}

/** 预写一条服务端策略（模拟策略已存在；fake 的 PATCH 与真实服务同语义）。 */
async function seedPolicy(policyData: Record<string, unknown>): Promise<{ updatedAt: string }> {
  const res = await fetch('/admin/v1/scheduling/policy', {
    method: 'PATCH',
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ policyData }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { policy: { updated_at: string } };
  return { updatedAt: body.policy.updated_at };
}

/** 追加一条 dispatch_finished 派单事件种子（details 形状与 fake 种子事件 2 一致）。 */
function pushDispatchEvent(eventId: number, session: string): void {
  const event: FakeSchedulingEvent = {
    event_id: eventId,
    ts: `2026-12-27T15:00:${String(eventId).padStart(2, '0')}.000Z`,
    identity_id: `seat-03${String(eventId).padStart(2, '0')}`,
    caller_id: 'caller-alpha',
    kind: 'dispatch_finished',
    reason: `会话 ${session} 派单完成`,
    correlation_id: `req_seed_disp_${eventId}`,
    actor: null,
    source_ip: null,
    before_state: 'warm_idle',
    after_state: 'busy',
    details: {
      session,
      score: { alreadyActive: 50, headroom: 10, concurrency: 2 },
      rejected: [{ identityId: 'seat-0187', reason: '并发满' }],
    },
  };
  api.events.push(event);
}

/** 打开 policyData 编辑器（等待记录加载后的「编辑 policyData」入口出现）。 */
async function openEditor(): Promise<HTMLTextAreaElement> {
  await user.click(await screen.findByRole('button', { name: '编辑 policyData' }));
  const editor = await screen.findByLabelText(/policyData（JSON 对象/);
  return editor as HTMLTextAreaElement;
}

/** 往 policyData 编辑器写入草稿：JSON 串含 {} 花括号，userEvent.type 会当作按键语法解析，改用 fireEvent 直接设值。 */
function setDraft(editor: HTMLTextAreaElement, value: string): void {
  fireEvent.change(editor, { target: { value } });
}

describe('live：当前策略卡', () => {
  it('policy=null 显示空态而非报错，参照表（页内常量）照常渲染', async () => {
    setAdminToken(ADMIN_TOKEN);
    open();

    expect(await screen.findByTestId('policy-empty')).toHaveTextContent('服务端尚未写入策略（policy=null）');
    // 方法论文案参照表 mock/live 一致：live 下完整可见
    expect(screen.getByText('三叠加判据')).toBeInTheDocument();
    expect(screen.getByText('轮换策略 · 填充优先')).toBeInTheDocument();
    expect(screen.getByText('信号 A · 官方余量')).toBeInTheDocument();
    expect(screen.getByText('两类 429 要分开')).toBeInTheDocument();
    expect(screen.getByText('冷却截止时间')).toBeInTheDocument();
    expect(screen.getByText('试点结论决定推广策略')).toBeInTheDocument();

    // 页面只发策略/事件两类请求：参照表没有对应的「参照表请求」
    const paths = new Set(api.requests.map((r) => r.path));
    expect(paths.size).toBe(2);
    expect(paths.has('/admin/v1/scheduling/policy')).toBe(true);
    expect(paths.has('/admin/v1/scheduling/events')).toBe(true);
    // mock fixtures 的策略值与假派单不进 live 视图
    expect(screen.queryByText('sess-8f3a…')).not.toBeInTheDocument();
    expect(screen.queryByText('13:49:33')).not.toBeInTheDocument();
  });

  it('有策略时展示 version、updated_by、updated_at 与已知键结构化视图，其余键进只读 JSON', async () => {
    const seeded = await seedPolicy({
      classification: { strategy: 'rotation', windowReset: 'weekly' },
      dispatch: { scoreWeights: { alreadyActive: 50, concurrency: 5 } },
      extensionKey: { note: '未消费键示例' },
    });
    setAdminToken(ADMIN_TOKEN);
    open();

    expect(await screen.findByText('version 1')).toBeInTheDocument();
    expect(screen.getByText('admin:0a1b2c3d')).toBeInTheDocument();
    // updated_at 本地时区格式化，悬停 title 保留原始 ISO
    const time = screen.getByText(formatLocalDateTime(seeded.updatedAt));
    expect(time).toHaveAttribute('title', seeded.updatedAt);
    expect(screen.getByText('classification（已消费键）')).toBeInTheDocument();
    expect(screen.getByText('dispatch（已消费键）')).toBeInTheDocument();
    expect(screen.getByText('rotation')).toBeInTheDocument();
    expect(screen.getByText('其余键（只读 JSON）')).toBeInTheDocument();
    expect(screen.getByText(/extensionKey/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑 policyData' })).toBeInTheDocument();
  });

  it('admin 保存：PATCH 请求体恰为 {policyData: 对象}，成功后以响应 version 刷新并退出编辑', async () => {
    await seedPolicy({ classification: { strategy: 'rotation' }, dispatch: { minHeadroom: 10 } });
    setAdminToken(ADMIN_TOKEN);
    open();

    const editor = await openEditor();
    // PATCH 计数含 seedPolicy 的预写请求，页面保存只增加一条
    const patchesBefore = requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy').length;
    expect(JSON.parse(editor.value)).toEqual({
      classification: { strategy: 'rotation' },
      dispatch: { minHeadroom: 10 },
    });
    setDraft(editor, '{"classification":{"strategy":"resident"},"dispatch":{"minHeadroom":12}}');
    await user.click(screen.getByRole('button', { name: '保存' }));

    const patches = requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy');
    await waitFor(() => expect(patches).toHaveLength(patchesBefore + 1));
    expect(patches[patchesBefore]?.body).toEqual({
      policyData: { classification: { strategy: 'resident' }, dispatch: { minHeadroom: 12 } },
    });
    expect(patches[patchesBefore]?.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
    // 编辑态退出，version 来自 PATCH 响应（1 → 2）
    expect(await screen.findByText('version 2')).toBeInTheDocument();
    expect(screen.queryByLabelText(/policyData（JSON 对象/)).not.toBeInTheDocument();
  });

  it('非法 JSON 与空对象就地拦截，不发 PATCH；连点保存只发一次请求', async () => {
    await seedPolicy({ classification: { strategy: 'rotation' } });
    setAdminToken(ADMIN_TOKEN);
    open();

    const editor = await openEditor();
    const patchesBefore = requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy').length;
    setDraft(editor, '{ not json');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('不是合法 JSON');
    expect(requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy')).toHaveLength(patchesBefore);

    setDraft(editor, '{}');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('非空的 JSON 对象');
    expect(requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy')).toHaveLength(patchesBefore);

    // 合法后连点两次：请求中按钮 disabled，只发出一个 PATCH
    setDraft(editor, '{"classification":{"strategy":"rotation"}}');
    const save = screen.getByRole('button', { name: '保存' });
    await user.click(save);
    await user.click(save);
    await waitFor(() =>
      expect(requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy')).toHaveLength(patchesBefore + 1),
    );
    expect(await screen.findByText('version 2')).toBeInTheDocument();
  });

  it('服务端 400 invalid_policy_params 经 describeAdminError 展示，编辑态保留', async () => {
    await seedPolicy({ classification: { strategy: 'rotation' } });
    api.failures.set('PATCH /admin/v1/scheduling/policy', () =>
      jsonResponse(400, errorBody('invalid_policy_params', 'policy_data must be a non-empty JSON object', 'req_fake_400'), 'req_fake_400'),
    );
    setAdminToken(ADMIN_TOKEN);
    open();

    const editor = await openEditor();
    setDraft(editor, '{"classification":{"strategy":"rotation"}}');
    await user.click(screen.getByRole('button', { name: '保存' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('invalid_policy_params');
    expect(alert).toHaveTextContent('调度策略字段非法或取值不符');
    expect(alert).toHaveTextContent('关联 ID req_fake_400');
    // 编辑态保留，草稿不丢
    expect(screen.getByLabelText(/policyData（JSON 对象/)).toBeInTheDocument();
  });

  it('policy=null 时 admin 也能打开编辑器写初始策略（空对象草稿先被前端拦截）', async () => {
    setAdminToken(ADMIN_TOKEN);
    open();

    expect(await screen.findByTestId('policy-empty')).toBeInTheDocument();
    const editor = await openEditor();
    expect(editor.value).toBe('{}');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('非空的 JSON 对象');
    expect(requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy')).toHaveLength(0);

    setDraft(editor, '{"classification":{"strategy":"rotation"},"dispatch":{}}');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('version 1')).toBeInTheDocument();
    expect(requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy')).toHaveLength(1);
  });
});

describe('live：ops 只读', () => {
  it('ops 角色无编辑保存入口，页面不发出 PATCH', async () => {
    // 生产上 ops 角色来自写操作 403 后的会话降级；这里直接置会话状态验证 UI 门控
    setAdminToken(OPS_TOKEN);
    demoteToReadOnly();
    open();

    expect(await screen.findByTestId('policy-empty')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑 policyData' })).not.toBeInTheDocument();
    expect(requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy')).toHaveLength(0);
    expect(screen.getByTestId('admin-session')).toHaveTextContent('角色 ops');
  });

  it('admin 中途被降为 ops：保存收到 403 admin_forbidden，编辑入口随后消失', async () => {
    await seedPolicy({ classification: { strategy: 'rotation' } });
    setAdminToken(ADMIN_TOKEN);
    open();

    const editor = await openEditor();
    api.tokens.set(ADMIN_TOKEN, 'ops');
    setDraft(editor, '{"classification":{"strategy":"resident"}}');
    await user.click(screen.getByRole('button', { name: '保存' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('admin_forbidden');
    expect(alert).toHaveTextContent('ops 只读角色');
    // 降级后编辑入口消失，服务端策略未变（PATCH 计数含 seed 的预写请求）
    expect(await screen.findByText('version 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑 policyData' })).not.toBeInTheDocument();
    expect(requestsTo(api, 'PATCH', '/admin/v1/scheduling/policy')).toHaveLength(2);
  });
});

describe('live：派单理由表', () => {
  it('渲染 dispatch_finished 行的 details 投影，其余 kind 不进表', async () => {
    setAdminToken(ADMIN_TOKEN);
    open();

    // fake 种子事件 2：details={session, score, rejected}
    expect(await screen.findByText('sess-8f3a2c')).toBeInTheDocument();
    const row = screen.getByText('sess-8f3a2c').closest('tr');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain('seat-0211');
    // 打分键拼接：alreadyActive/headroom/concurrency → 已在岗/余量/并发
    expect(row?.textContent).toContain('已在岗 +50');
    expect(row?.textContent).toContain('余量 +8');
    expect(row?.textContent).toContain('并发 −5');
    // 落选清单从 details.rejected 投影
    expect(row?.textContent).toContain('seat-0187：预警 B 停派');
    expect(row?.textContent).toContain('seat-0203：用完 A');
    // 时间本地化：title 保留原始 ISO
    expect(row?.querySelector('span[title="2026-12-27T14:02:11.000Z"]')).not.toBeNull();
    // quota_exhausted / channel_frozen 行不进派单理由表
    expect(screen.queryByText('RESOURCE_EXHAUSTED')).not.toBeInTheDocument();
    expect(screen.queryByText('tos_violation')).not.toBeInTheDocument();
  });

  it('服务端分页：查询带 kind 精确过滤，翻页带 offset 重新请求，新窗口的行替换旧窗口', async () => {
    // kind 过滤后：种子 dispatch_finished 1 条 + 追加 7 条 = 8 条派单事件；页长 5 → 两页
    for (let id = 4; id <= 10; id += 1) {
      pushDispatchEvent(id, `sess-disp-${id}`);
    }
    setAdminToken(ADMIN_TOKEN);
    open();

    expect(await screen.findByText('sess-disp-4')).toBeInTheDocument();
    // event_id 升序首页装满派单行（2,4,5,6,7），第 2 页的 sess-disp-8 不在页内
    expect(screen.queryByText('sess-disp-8')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '第 2 页' }));
    expect(await screen.findByText('sess-disp-8')).toBeInTheDocument();
    expect(screen.queryByText('sess-disp-4')).not.toBeInTheDocument();
    expect(screen.queryByText('sess-8f3a2c')).not.toBeInTheDocument();

    const eventRequests = requestsTo(api, 'GET', '/admin/v1/scheduling/events');
    expect(eventRequests.length).toBeGreaterThanOrEqual(2);
    expect(eventRequests[0]?.query.get('limit')).toBe('5');
    expect(eventRequests[0]?.query.get('offset')).toBe('0');
    expect(eventRequests[eventRequests.length - 1]?.query.get('offset')).toBe('5');
    // 事件查询带 kind=dispatch_finished 精确过滤（服务端事件查询参数支持 kind）
    expect(eventRequests.every((r) => r.query.get('kind') === 'dispatch_finished')).toBe(true);
    // 分页计数为过滤后总数
    expect(screen.getByText(/共 8 条/)).toBeInTheDocument();
  });

  it('无 dispatch_finished 事件显示空态，不回退 fixtures 假派单', async () => {
    api.events.splice(0, api.events.length, ...api.events.filter((e) => e.kind !== 'dispatch_finished'));
    setAdminToken(ADMIN_TOKEN);
    open();

    expect(await screen.findByText('事件流中没有 dispatch_finished 派单事件')).toBeInTheDocument();
    expect(screen.queryByText('sess-8f3a…')).not.toBeInTheDocument();
    expect(screen.queryByText('13:49:33')).not.toBeInTheDocument();
    // kind 服务端过滤后 total=0：分页计数为过滤后总数，不再是事件流剩余的 2 条
    expect(screen.getByText(/共 0 条/)).toBeInTheDocument();
  });
});

describe('live：凭证与 401', () => {
  it('未输入 token 时渲染凭证输入，不发请求', async () => {
    open();
    // 策略卡与派单理由表两块各自回到凭证输入
    expect((await screen.findAllByTestId('admin-token-prompt')).length).toBe(2);
    expect(api.requests).toHaveLength(0);
  });

  it('token 中途失效（401）：清凭证回 token 输入，参照表仍可见', async () => {
    // 追加派单事件到 6 条（kind 过滤后超一页 5 条）让分页器出现「下一页」，用它触发一次带 401 的重取
    for (let id = 4; id <= 8; id += 1) {
      pushDispatchEvent(id, `sess-disp-${id}`);
    }
    setAdminToken(ADMIN_TOKEN);
    open();
    await screen.findByTestId('policy-empty');
    api.tokens.delete(ADMIN_TOKEN);

    await user.click(screen.getByRole('button', { name: '下一页' }));
    const prompts = await screen.findAllByTestId('admin-token-prompt');
    expect(prompts[0]).toHaveTextContent('admin_unauthorized');
    expect(screen.getByTestId('admin-session')).toHaveTextContent('未输入');
    expect(screen.queryByTestId('policy-empty')).not.toBeInTheDocument();
    // 方法论文案参照表不受凭证影响
    expect(screen.getByText('三叠加判据')).toBeInTheDocument();
  });
});
