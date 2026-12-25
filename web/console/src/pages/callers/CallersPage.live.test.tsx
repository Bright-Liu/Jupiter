import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';
import { resetAdminSession } from '../../api/admin-session.js';
import {
  ADMIN_TOKEN,
  OPS_TOKEN,
  errorBody,
  installFakeAdminApi,
  jsonResponse,
  requestsTo,
  type FakeAdminApi,
} from '../../testing/fakeAdminApi.js';

/**
 * 接入方页 live 接线（task 2.2）的浏览器级测试。
 *
 * 以 live 模式渲染整个应用，用假管理 API 替换全局 fetch。假 API 按
 * shared/contracts/openapi/admin-api.yaml 的行为应答：请求体字段不是 camelCase、
 * 响应没按 snake_case 解析、ops 凭证做写操作等接线错误都会在这里直接暴露。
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

/** 打开应用并切到指定 hash。 */
function open(hash: string): ReturnType<typeof render> {
  window.location.hash = hash;
  return render(<App />);
}

/** 在凭证输入框填入 token 并连接。 */
async function connect(token: string = ADMIN_TOKEN): Promise<void> {
  await user.type(await screen.findByLabelText('管理 token'), token);
  await user.click(screen.getByRole('button', { name: '连接' }));
}

/** 取包含指定单元格文字的表格行。 */
function rowOf(cellText: string): HTMLElement {
  const row = screen.getByText(cellText).closest('tr');
  if (!row) throw new Error(`${cellText} 不在表格行内`);
  return row;
}

/** 填好创建表单的接入方字段。 */
async function fillCreateForm(callerId: string): Promise<void> {
  await user.type(await screen.findByLabelText('caller_id'), callerId);
  await user.type(screen.getByLabelText('显示名称'), '灰度实例');
  await user.type(screen.getByLabelText('负责人'), '平台组');
}

describe('凭证：只存内存，刷新后重新输入', () => {
  it('未输入 token 时要求输入，且不向管理 API 发任何请求', async () => {
    open('#tab=callers');
    expect(await screen.findByTestId('admin-token-prompt')).toBeInTheDocument();
    expect(screen.getByText('需要管理员 token')).toBeInTheDocument();
    expect(api.requests).toHaveLength(0);
    // 缺少凭证不是「后端未接线」，不显示未就绪占位
    expect(screen.queryByTestId('not-ready')).not.toBeInTheDocument();
  });

  it('输入 token 后刷新页面需要重新输入，存储中没有 token 残留', async () => {
    const first = open('#tab=callers');
    await connect(ADMIN_TOKEN);
    expect(await screen.findByText('生产实例')).toBeInTheDocument();

    // spec：存储中无 token 残留，token 也不出现在页面文字里
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
    expect(document.body.textContent).not.toContain(ADMIN_TOKEN);
    // 提交后输入框清空并随提示一起卸载
    expect(screen.queryByLabelText('管理 token')).not.toBeInTheDocument();

    // 模拟刷新：模块重新加载，内存里的 token 随之消失
    first.unmount();
    const requestsBefore = api.requests.length;
    vi.resetModules();
    const fresh = await import('../../App.js');
    render(<fresh.App />);
    expect(await screen.findByTestId('admin-token-prompt')).toBeInTheDocument();
    expect(screen.queryByText('生产实例')).not.toBeInTheDocument();
    // 没有 token 就不该再发请求
    expect(api.requests.length).toBe(requestsBefore);
  });

  it('token 被管理 API 拒绝时提示重新输入，并带上拒绝原因与关联 ID', async () => {
    open('#tab=callers');
    await connect('wrong-token');
    const prompt = await screen.findByTestId('admin-token-prompt');
    expect(prompt).toHaveTextContent('重新输入');
    expect(prompt).toHaveTextContent('admin_unauthorized');
    expect(prompt).toHaveTextContent(/关联 ID req_\w+/);
    expect(screen.getByLabelText('管理 token')).toHaveValue('');
    expect(requestsTo(api, 'GET', '/admin/v1/callers')).toHaveLength(1);
  });

  it('空白或含空格的 token 被输入界面拦下，不发请求', async () => {
    open('#tab=callers');
    await screen.findByTestId('admin-token-prompt');
    await user.type(screen.getByLabelText('管理 token'), 'abc def');
    await user.click(screen.getByRole('button', { name: '连接' }));
    expect(screen.getByRole('alert')).toHaveTextContent('不能包含空白字符');
    expect(api.requests).toHaveLength(0);
  });

  it('「清除凭证」丢掉内存里的 token，页面回到重新输入', async () => {
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    await screen.findByText('生产实例');
    expect(screen.getByTestId('admin-session')).toHaveTextContent('已输入，仅存内存');
    await user.click(screen.getByRole('button', { name: '清除凭证' }));
    expect(await screen.findByTestId('admin-token-prompt')).toBeInTheDocument();
    expect(screen.getByTestId('admin-session')).toHaveTextContent('未输入');
  });

  it('New API 接入说明是静态文档，没有 token 也能查看', async () => {
    open('#tab=callers&view=onboard');
    expect(screen.getByRole('heading', { level: 2, name: /New API 接入说明/ })).toBeInTheDocument();
    expect(screen.queryByTestId('admin-token-prompt')).not.toBeInTheDocument();
    expect(api.requests).toHaveLength(0);
  });
});

describe('接入方列表查询', () => {
  it('用 token 取列表、详情、key 与审计，凭证只走 Bearer 头', async () => {
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    expect(await screen.findByText('生产实例')).toBeInTheDocument();
    expect(screen.getByText('平台组')).toBeInTheDocument();
    expect(screen.getByText('研发测试')).toBeInTheDocument();
    expect(screen.getByText('600 / 40')).toBeInTheDocument();
    expect(screen.getByText('agy-gemini-*')).toBeInTheDocument();
    expect(screen.getByText('sk-seat-Alpha001')).toBeInTheDocument();
    expect(screen.getByText('sk-seat-Alpha002')).toBeInTheDocument();
    // 状态由 status 推导：alpha 启用，beta 停用
    expect(within(rowOf('caller-alpha')).getByText('启用')).toBeInTheDocument();
    expect(within(rowOf('caller-beta')).getByText('已停用')).toBeInTheDocument();
    // 已吊销的 key 不进列表的 APIKey 列
    expect(screen.queryByText('sk-seat-Beta0001')).not.toBeInTheDocument();

    // 列表接口不带模型授权，所以逐个取了详情；审计一次取满契约上限
    expect(requestsTo(api, 'GET', '/admin/v1/callers')).toHaveLength(1);
    expect(requestsTo(api, 'GET', '/admin/v1/callers/caller-alpha')).toHaveLength(1);
    expect(requestsTo(api, 'GET', '/admin/v1/callers/caller-beta')).toHaveLength(1);
    expect(requestsTo(api, 'GET', '/admin/v1/callers/caller-alpha/keys')).toHaveLength(1);
    expect(requestsTo(api, 'GET', '/admin/v1/audit')[0]?.query.get('limit')).toBe('200');
    expect(api.requests.every((r) => r.authorization === `Bearer ${ADMIN_TOKEN}`)).toBe(true);
  });

  it('管理 API 不提供的流量指标显示占位，不伪造数字', async () => {
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    await screen.findByText('生产实例');
    // 统计卡：实例数与有效 key 数是真实计数，两个流量指标占位
    expect(screen.getByText('已接入 New API 实例').previousElementSibling).toHaveTextContent('2');
    expect(screen.getByText(/有效 APIKey/).previousElementSibling).toHaveTextContent('2');
    expect(screen.getByText('今日上游请求').previousElementSibling).toHaveTextContent('—');
    expect(screen.getByText('因接入方限流或鉴权被拒的请求').previousElementSibling).toHaveTextContent('—');
    // 列表里的「今日请求」与「429 / 401」两列同样占位
    expect(within(rowOf('caller-alpha')).getAllByText('—')).toHaveLength(2);
  });

  it('审计表展示管理操作审计', async () => {
    open('#tab=callers&view=request');
    await connect(ADMIN_TOKEN);
    expect(await screen.findByText('caller.create')).toBeInTheDocument();
    expect(screen.getByText('admin:0a1b2c3d')).toBeInTheDocument();
  });

  it('管理 API 报 500 时按错误码目录翻译提示，并可重试', async () => {
    api.failures.set('GET /admin/v1/callers', () =>
      jsonResponse(500, errorBody('internal_error', 'internal server error', 'req_boom00001')),
    );
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    const alert = await screen.findByRole('alert');
    // internal_error 在 contracts 错误码目录内，提示用目录的 description
    expect(alert).toHaveTextContent('未分类服务端错误');
    expect(alert).toHaveTextContent('internal_error');
    expect(alert).toHaveTextContent('req_boom00001');
    expect(screen.queryByTestId('not-ready')).not.toBeInTheDocument();

    api.failures.clear();
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('生产实例')).toBeInTheDocument();
  });

  it('网络不通时提示无法连接管理 API', async () => {
    api.fetchMock.mockImplementation(async () => {
      throw new TypeError('Failed to fetch');
    });
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法连接管理 API');
    // 凭证还在：这是网络问题，不是被拒
    expect(screen.getByTestId('admin-session')).toHaveTextContent('已输入');
  });

  it('响应形态不符契约时明确提示，不渲染半截数据', async () => {
    api.failures.set('GET /admin/v1/callers', () => jsonResponse(200, { callers: 'not-an-array' }));
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    expect(await screen.findByRole('alert')).toHaveTextContent('契约');
    expect(screen.queryByText('生产实例')).not.toBeInTheDocument();
  });
});

describe('创建接入方并生成 key（spec 场景「创建接入方主流程」）', () => {
  it('创建成功：一次性区域展示完整 key，列表出现新接入方', async () => {
    open('#tab=callers&view=request');
    await connect(ADMIN_TOKEN);
    await fillCreateForm('caller-gamma');
    await user.clear(screen.getByLabelText('RPM 上限'));
    await user.type(screen.getByLabelText('RPM 上限'), '60');
    await user.type(screen.getByLabelText('来源 IP / 网段（可选）'), '10.0.0.0/8, 192.0.2.1');
    await user.type(screen.getByLabelText('其他模型授权（每行一个）'), 'agy-gemini-hydrogen');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));

    const area = await screen.findByTestId('one-time-key');
    const secret = area.querySelector('.keyval')?.textContent ?? '';
    // 明文形态与服务端一致：sk-seat-<key_id 去连字符>.<43 位随机串>
    expect(secret).toMatch(/^sk-seat-[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
    expect(api.issuedSecrets).toEqual([secret]);

    // 请求形态严格按契约：请求体 camelCase，先建接入方再签发 key，全程没有 DELETE
    expect(requestsTo(api, 'POST', '/admin/v1/callers')[0]?.body).toEqual({
      callerId: 'caller-gamma',
      displayName: '灰度实例',
      owner: '平台组',
      modelPatterns: ['agy-gemini-*', 'ge-assistant-*', 'agy-gemini-hydrogen'],
      rpmLimit: 60,
      maxConcurrency: 8,
      allowedCidrs: ['10.0.0.0/8', '192.0.2.1'],
    });
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-gamma/keys')[0]?.body).toEqual({});
    expect(api.requests.some((r) => r.method === 'DELETE')).toBe(false);

    // 同子视图的密钥表出现新接入方的 key；明文只出现在一次性区域这一处
    await waitFor(() => expect(screen.getAllByText('caller-gamma').length).toBeGreaterThan(0));
    expect(document.querySelectorAll('.keyval')).toHaveLength(1);

    // 关闭后明文不可再查看（spec 场景「一次性 key」）
    await user.click(screen.getByRole('button', { name: '我已保存，关闭' }));
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(secret);

    // 列表出现新接入方
    await user.click(screen.getByRole('button', { name: '接入方列表' }));
    expect(await screen.findByText('灰度实例')).toBeInTheDocument();
    expect(within(rowOf('caller-gamma')).getByText('启用')).toBeInTheDocument();
    expect(within(rowOf('caller-gamma')).getByText('60 / 8')).toBeInTheDocument();
  });

  it('接入方建好但 key 签发失败：提示补发路径，列表仍反映已创建的接入方', async () => {
    api.failures.set('POST /admin/v1/callers/caller-gamma/keys', () =>
      jsonResponse(500, errorBody('internal_error', 'internal server error', 'req_keyfail1')),
    );
    open('#tab=callers&view=request');
    await connect(ADMIN_TOKEN);
    await fillCreateForm('caller-gamma');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('未分类服务端错误');
    expect(alert).toHaveTextContent('caller-gamma 已创建');
    expect(alert).toHaveTextContent('轮换');
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    expect(api.issuedSecrets).toHaveLength(0);

    // 服务端状态：接入方在，key 不在
    await user.click(screen.getByRole('button', { name: '接入方列表' }));
    await waitFor(() => expect(screen.getByText('灰度实例')).toBeInTheDocument());
    // APIKey 列与两个流量指标列都是占位
    expect(within(rowOf('caller-gamma')).getAllByText('—')).toHaveLength(3);
  });

  it('caller_id 重复：按 caller_conflict 语义提示，不继续签发 key', async () => {
    open('#tab=callers&view=request');
    await connect(ADMIN_TOKEN);
    await fillCreateForm('caller-alpha');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('caller_id 已存在');
    expect(alert).toHaveTextContent('caller_conflict');
    expect(requestsTo(api, 'POST', '/admin/v1/callers')).toHaveLength(1);
    expect(api.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/keys'))).toHaveLength(0);
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
  });

  it('服务端校验拒绝时按 invalid_caller_input 语义提示，并带上具体原因', async () => {
    open('#tab=callers&view=request');
    await connect(ADMIN_TOKEN);
    await fillCreateForm('caller-gamma');
    // 999.1.1.1 能过客户端的轻量形态检查，由服务端按 CIDR 规则拒绝
    await user.type(screen.getByLabelText('来源 IP / 网段（可选）'), '999.1.1.1');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('取值非法');
    expect(alert).toHaveTextContent('allowedCidrs entry must be a valid IP or CIDR');
    expect(requestsTo(api, 'POST', '/admin/v1/callers')).toHaveLength(1);
  });

  it('签发期间重复点击提交不会签出两把 key', async () => {
    const original = api.fetchMock.getMockImplementation();
    if (!original) throw new Error('假管理 API 未安装');
    api.fetchMock.mockImplementation(async (input, init) => {
      const response = await original(input, init);
      if (String(input).endsWith('/keys')) await new Promise((resolve) => setTimeout(resolve, 40));
      return response;
    });
    open('#tab=callers&view=request');
    await connect(ADMIN_TOKEN);
    await fillCreateForm('caller-gamma');
    const submit = screen.getByRole('button', { name: '创建并生成 APIKey' });
    await user.dblClick(submit);
    expect(await screen.findByTestId('one-time-key')).toBeInTheDocument();
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-gamma/keys')).toHaveLength(1);
    expect(api.keys.filter((k) => k.caller_id === 'caller-gamma')).toHaveLength(1);
  });
});

describe('编辑、启停、轮换与吊销', () => {
  beforeEach(async () => {
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    await screen.findByText('生产实例');
  });

  it('停用立即生效（页面侧）：PATCH status=disabled，列表反映停用状态', async () => {
    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '停用' }));
    await waitFor(() => expect(within(rowOf('caller-alpha')).getByText('已停用')).toBeInTheDocument());
    expect(requestsTo(api, 'PATCH', '/admin/v1/callers/caller-alpha')[0]?.body).toEqual({ status: 'disabled' });
    // 服务端已停用：此后该接入方的请求会在准入层被拒
    expect(api.callers.get('caller-alpha')?.status).toBe('disabled');

    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '启用' }));
    await waitFor(() => expect(within(rowOf('caller-alpha')).getByText('启用')).toBeInTheDocument());
    expect(requestsTo(api, 'PATCH', '/admin/v1/callers/caller-alpha')[1]?.body).toEqual({ status: 'enabled' });
  });

  it('编辑接入方：PATCH 只带可改字段（camelCase），列表反映新限额', async () => {
    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('显示名称')).toHaveValue('生产实例');
    expect(screen.getByLabelText('来源 IP / 网段（可选）')).toHaveValue('10.0.0.0/8');
    expect(screen.getByLabelText('caller_id')).toBeDisabled();
    await user.clear(screen.getByLabelText('RPM 上限'));
    await user.type(screen.getByLabelText('RPM 上限'), '300');
    await user.click(screen.getByRole('button', { name: '通道二 agy-gemini-*' }));
    await user.click(screen.getByRole('button', { name: '保存编辑' }));

    await waitFor(() =>
      expect(requestsTo(api, 'PATCH', '/admin/v1/callers/caller-alpha')[0]?.body).toEqual({
        displayName: '生产实例',
        owner: '平台组',
        modelPatterns: ['ge-assistant-*'],
        rpmLimit: 300,
        maxConcurrency: 40,
        allowedCidrs: ['10.0.0.0/8'],
      }),
    );
    await user.click(screen.getByRole('button', { name: '接入方列表' }));
    expect(await screen.findByText('300 / 40')).toBeInTheDocument();
    // 通道二前缀已从授权里移除
    await waitFor(() => expect(screen.queryByText('agy-gemini-*')).not.toBeInTheDocument());
  });

  it('轮换：先选目标，确认后签发新 key 并一次性展示明文', async () => {
    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '轮换' }));
    expect(screen.getByRole('heading', { name: /为 caller-alpha 生成新 key/ })).toBeInTheDocument();
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: '生成新 key' }));
    const area = await screen.findByTestId('one-time-key');
    const secret = area.querySelector('.keyval')?.textContent ?? '';
    expect(secret).toMatch(/^sk-seat-/);
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys')[0]?.body).toEqual({});
    // 新旧 key 短期同时有效：alpha 名下三把 key 都有效
    expect(api.keys.filter((k) => k.caller_id === 'caller-alpha' && k.status === 'active')).toHaveLength(3);

    await user.click(screen.getByRole('button', { name: '我已保存，关闭' }));
    expect(document.body.textContent).not.toContain(secret);
  });

  it('带过期时刻签发 key：请求体带带时区的 expiresAt', async () => {
    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '轮换' }));
    await user.type(screen.getByLabelText('过期时刻（可选）'), '2031-06-01T12:30');
    await user.click(screen.getByRole('button', { name: '生成新 key' }));
    await screen.findByTestId('one-time-key');
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys')[0]?.body).toEqual({
      expiresAt: new Date('2031-06-01T12:30').toISOString(),
    });
  });

  it('过期时刻早于现在被本地拦截，不发请求', async () => {
    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '轮换' }));
    await user.type(screen.getByLabelText('过期时刻（可选）'), '2020-01-01T00:00');
    await user.click(screen.getByRole('button', { name: '生成新 key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('过期时刻必须晚于现在');
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys')).toHaveLength(0);
  });

  it('服务端拒绝过期时刻时按 invalid_key_input 语义提示', async () => {
    api.failures.set('POST /admin/v1/callers/caller-alpha/keys', () =>
      jsonResponse(400, errorBody('invalid_key_input', 'expiresAt must be in the future', 'req_expiry1')),
    );
    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '轮换' }));
    await user.click(screen.getByRole('button', { name: '生成新 key' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('过期时刻非法或不在未来');
    expect(alert).toHaveTextContent('invalid_key_input');
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
  });

  it('吊销 key：两段式确认后才 POST revoke，密钥表状态变为已吊销', async () => {
    await user.click(screen.getByRole('button', { name: '创建与轮换 APIKey' }));
    await screen.findByText('sk-seat-Alpha001');
    // 两段式确认：第一次点击只进入待确认态，不发请求
    await user.click(within(rowOf('sk-seat-Alpha001')).getByRole('button', { name: /^吊销/ }));
    expect(
      requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys/11111111-1111-4111-8111-111111111111/revoke'),
    ).toHaveLength(0);
    expect(within(rowOf('sk-seat-Alpha001')).getByRole('button', { name: /^确认吊销/ })).toBeInTheDocument();
    // 第二次点击才发起吊销
    await user.click(within(rowOf('sk-seat-Alpha001')).getByRole('button', { name: /^确认吊销/ }));
    await waitFor(() => expect(within(rowOf('sk-seat-Alpha001')).getByText('已吊销')).toBeInTheDocument());
    expect(
      requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys/11111111-1111-4111-8111-111111111111/revoke'),
    ).toHaveLength(1);
    // 已吊销的行不再提供吊销入口（可访问名含 key 标识，统一按 /吊销/ 断言）
    expect(within(rowOf('sk-seat-Alpha001')).queryByRole('button', { name: /吊销/ })).not.toBeInTheDocument();
    // 密钥表已反映重取后的数据，切到列表后已吊销的 key 不再出现在 APIKey 列
    await user.click(screen.getByRole('button', { name: '接入方列表' }));
    expect(screen.getByText('sk-seat-Alpha002')).toBeInTheDocument();
    expect(screen.queryByText('sk-seat-Alpha001')).not.toBeInTheDocument();
  });
});

describe('ops 只读（spec 场景「ops 只读」）', () => {
  it('ops 凭证打开接入方页：写操作全部隐藏，审计表说明仅 admin 可查', async () => {
    open('#tab=callers');
    await connect(OPS_TOKEN);
    expect(await screen.findByText('生产实例')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ 登记 New API 实例' })).not.toBeInTheDocument();
    // 行内动作按钮都在接入方表里；工具条的「启用/已停用」chip 是过滤器，不是写操作
    const table = document.querySelector('table');
    expect(table).not.toBeNull();
    for (const name of ['编辑', '轮换', '停用', '启用', '吊销']) {
      expect(within(table!).queryByRole('button', { name }), `ops 不应看到「${name}」`).not.toBeInTheDocument();
    }
    expect(screen.getAllByText('只读').length).toBeGreaterThan(0);
    expect(screen.getByTestId('admin-session')).toHaveTextContent('角色 ops');
    // 审计查询被服务端拒绝是预期行为：只查了一次，页面不报错
    expect(requestsTo(api, 'GET', '/admin/v1/audit')).toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '创建与轮换 APIKey' }));
    expect(screen.getByText(/审计查询仅 admin 角色可用/)).toBeInTheDocument();
    expect(screen.queryByText('caller.create')).not.toBeInTheDocument();
  });

  it('写操作收到 403 admin_forbidden 时降级为只读视图', async () => {
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    await screen.findByText('生产实例');
    // 加载完成后，该凭证在服务端被降为 ops
    api.tokens.set(ADMIN_TOKEN, 'ops');

    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '停用' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('ops 只读角色');
    expect(alert).toHaveTextContent('admin_forbidden');
    // 写操作入口全部消失
    for (const name of ['+ 登记 New API 实例', '编辑', '轮换', '停用']) {
      expect(screen.queryByRole('button', { name }), `降级后不应看到「${name}」`).not.toBeInTheDocument();
    }
    expect(screen.getAllByText('只读').length).toBeGreaterThan(0);
    expect(screen.getByTestId('admin-session')).toHaveTextContent('只读');
    // 服务端状态未变
    expect(api.callers.get('caller-alpha')?.status).toBe('enabled');
  });

  it('token 中途失效：写操作收到 401 后清除凭证，回到重新输入', async () => {
    open('#tab=callers');
    await connect(ADMIN_TOKEN);
    await screen.findByText('生产实例');
    api.tokens.delete(ADMIN_TOKEN);

    await user.click(within(rowOf('caller-alpha')).getByRole('button', { name: '停用' }));
    const prompt = await screen.findByTestId('admin-token-prompt');
    expect(prompt).toHaveTextContent('重新输入');
    expect(screen.getByTestId('admin-session')).toHaveTextContent('未输入');
    expect(screen.getByLabelText('管理 token')).toHaveValue('');
    expect(screen.queryByText('生产实例')).not.toBeInTheDocument();
  });
});
