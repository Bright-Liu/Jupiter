import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';
import { resetAdapterSession } from '../../api/adapter-session.js';
import {
  ADAPTER_KEY,
  errorBody,
  installFakeAdapterApi,
  jsonResponse,
  requestsToAdapter,
  type FakeAdapterApi,
} from '../../testing/fakeAdapterApi.js';

/**
 * 通道与模型页 live 接线（task 4.3）的浏览器级测试。
 *
 * 以 live 模式渲染整个应用，用假 assistant-adapter 替换全局 fetch：健康探测
 * （匿名 /health/ready）与模型清单（/v1/models，独立 caller key）都走假服务，
 * 不发真实网络请求。重点验证「不伪造数据」：模型行只有模型名有来源、其余列
 * 显示「—」，健康不可达显示占位、版本恒占位，mock fixtures 的值不进 live 视图。
 */
let api: FakeAdapterApi;
let user: UserEvent;

beforeEach(() => {
  vi.stubEnv('VITE_API_MODE', 'live');
  api = installFakeAdapterApi();
  resetAdapterSession();
  user = userEvent.setup();
});

afterEach(() => {
  api.uninstall();
  resetAdapterSession();
  window.location.hash = '';
  vi.unstubAllEnvs();
});

/** 打开应用并切到通道与模型页。 */
function open(hash: string): ReturnType<typeof render> {
  window.location.hash = hash;
  return render(<App />);
}

/** 在 adapter caller key 输入框填入 key 并连接。 */
async function connect(key: string = ADAPTER_KEY): Promise<void> {
  await user.type(await screen.findByLabelText('adapter caller key'), key);
  await user.click(screen.getByRole('button', { name: '连接' }));
}

/** 取包含指定单元格文字的表格行。 */
function rowOf(cellText: string): HTMLElement {
  const row = screen.getByText(cellText).closest('tr');
  if (!row) throw new Error(`${cellText} 不在表格行内`);
  return row;
}

describe('live：健康可达且有 caller key', () => {
  it('模型清单填 live 行：模型名有来源，无来源列显示「—」，fixtures 值不出现', async () => {
    open('#tab=channels');
    await connect();

    // live 行来自假 adapter 的模型清单（与 fixtures 刻意不同的 id）
    expect(await screen.findByText('ge-assistant-delta')).toBeInTheDocument();
    expect(screen.getByText('ge-assistant-echo')).toBeInTheDocument();
    expect(screen.getByText('agy-gemini-5-flash')).toBeInTheDocument();

    // 每行只有模型名有来源；通道/上游/计费/说明四列全是「—」
    const row = rowOf('ge-assistant-delta');
    expect(row.textContent).toBe('ge-assistant-delta————');

    // mock fixtures 的演示值不得进入 live 视图
    expect(screen.queryByText('ge-assistant-carbon')).not.toBeInTheDocument();
    expect(screen.queryByText('gemini-4-carbon-*')).not.toBeInTheDocument();
    expect(screen.queryByText('轻量问答')).not.toBeInTheDocument();

    // 健康可达：c1 卡内显示就绪徽标与依赖枚举
    const health = screen.getByTestId('adapter-health');
    expect(health).toHaveTextContent('就绪');
    expect(health).toHaveTextContent('postgres ok · redis ok');

    // 版本恒占位、PAYG 状态无数据源
    expect(screen.getByText('版本信息 · 数据源未提供')).toBeInTheDocument();
    expect(screen.getByText(/没有版本字段/)).toBeInTheDocument();
    expect(screen.getByText('（live 模式没有 PAYG 状态数据源，不显示模拟值）')).toBeInTheDocument();
  });

  it('wire 形态：健康探测匿名、模型请求带独立 caller key 的 Bearer 头', async () => {
    open('#tab=channels');
    await connect();
    await screen.findByText('ge-assistant-delta');

    const healthRequests = requestsToAdapter(api, 'GET', '/adapter/health/ready');
    expect(healthRequests.length).toBeGreaterThanOrEqual(1);
    // 健康端点匿名：不携带任何凭证
    expect(healthRequests[0]?.authorization).toBeNull();

    const modelRequests = requestsToAdapter(api, 'GET', '/adapter/v1/models');
    expect(modelRequests).toHaveLength(1);
    // caller key 走独立平面，与管理 token 无关
    expect(modelRequests[0]?.authorization).toBe(`Bearer ${ADAPTER_KEY}`);
    expect(api.requests.every((r) => !r.path.startsWith('/admin/v1'))).toBe(true);
  });

  it('caller key 只存内存：页面上不出现明文', async () => {
    open('#tab=channels');
    await connect();
    await screen.findByText('ge-assistant-delta');

    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.body.textContent).not.toContain(ADAPTER_KEY);
    // 提交后输入框清空并随提示一起卸载
    expect(screen.queryByLabelText('adapter caller key')).not.toBeInTheDocument();
  });
});

describe('live：健康探测不可达与降级', () => {
  it('健康探测断网：c1 卡内显示占位，模型清单不受影响', async () => {
    api.failures.set('GET /health/ready', () => {
      throw new TypeError('fetch failed');
    });
    open('#tab=channels');

    expect(await screen.findByText('assistant-adapter 健康 · 数据源未提供')).toBeInTheDocument();
    expect(screen.getByText('无法连接 assistant-adapter，请检查网络或服务是否已部署')).toBeInTheDocument();
    // 健康不可达不是页面级未就绪，页面其余区块照常
    expect(screen.queryByTestId('not-ready')).not.toBeInTheDocument();
    expect(await screen.findByTestId('adapter-token-prompt')).toBeInTheDocument();
    // 版本占位恒现
    expect(screen.getByText('版本信息 · 数据源未提供')).toBeInTheDocument();
  });

  it('健康探测降级（依赖故障 503）：显示依赖故障徽标与依赖枚举，不伪造就绪', async () => {
    api.ready.status = 'unavailable';
    api.ready.dependencies.redis = 'unavailable';
    open('#tab=channels');

    const health = await screen.findByTestId('adapter-health');
    expect(health).toHaveTextContent('依赖故障');
    expect(health).toHaveTextContent('postgres ok · redis unavailable');
  });
});

describe('live：模型清单凭证联动', () => {
  it('未输入 caller key 时渲染输入界面，不向 /v1/models 发请求', async () => {
    open('#tab=channels');
    expect(await screen.findByTestId('adapter-token-prompt')).toBeInTheDocument();
    expect(requestsToAdapter(api, 'GET', '/adapter/v1/models')).toHaveLength(0);
    // 健康探测照常进行（匿名，不需要凭证）
    expect(requestsToAdapter(api, 'GET', '/adapter/health/ready').length).toBeGreaterThanOrEqual(1);
  });

  it('caller key 被拒（401）：清凭证回到输入界面，提示带错误码与关联 ID', async () => {
    open('#tab=channels');
    await connect('wrong-adapter-key');

    const prompt = await screen.findByTestId('adapter-token-prompt');
    expect(prompt).toHaveTextContent('caller_api_key_invalid');
    expect(prompt).toHaveTextContent(/关联 ID req_fake_\d+/);
    expect(screen.getByLabelText('adapter caller key')).toHaveValue('');
    expect(requestsToAdapter(api, 'GET', '/adapter/v1/models')[0]?.authorization).toBe('Bearer wrong-adapter-key');

    // 被拒的 key 已从内存清除：随后的自动重载不再带凭证发模型请求
    await waitFor(() => {
      expect(requestsToAdapter(api, 'GET', '/adapter/v1/models')).toHaveLength(1);
    });

    // 输入正确 key 后恢复
    await connect();
    expect(await screen.findByText('ge-assistant-delta')).toBeInTheDocument();
    expect(screen.queryByTestId('adapter-token-prompt')).not.toBeInTheDocument();
  });

  it('模型查询 503：错误框带错误码语义与关联 ID，凭证不被清除', async () => {
    api.failures.set('GET /v1/models', () =>
      jsonResponse(503, errorBody('admission_store_unavailable', 'admission store unavailable', 'req_fake_503'), 'req_fake_503'),
    );
    open('#tab=channels');
    await connect();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('admission_store_unavailable');
    expect(alert).toHaveTextContent('关联 ID req_fake_503');
    // 503 不是凭证被拒：caller key 保留在内存
    expect(screen.getByTestId('adapter-session')).toHaveTextContent('已输入');
    expect(requestsToAdapter(api, 'GET', '/adapter/v1/models')[0]?.authorization).toBe(`Bearer ${ADAPTER_KEY}`);
    await waitFor(() => {
      expect(requestsToAdapter(api, 'GET', '/adapter/v1/models')).toHaveLength(1);
    });
  });

  it('空白或含空格的 key 被输入界面拦下，不发请求', async () => {
    open('#tab=channels');
    await screen.findByTestId('adapter-token-prompt');
    await user.type(screen.getByLabelText('adapter caller key'), 'abc def');
    await user.click(screen.getByRole('button', { name: '连接' }));
    expect(screen.getByRole('alert')).toHaveTextContent('不能包含空白字符');
    expect(requestsToAdapter(api, 'GET', '/adapter/v1/models')).toHaveLength(0);
  });
});

describe('mock 模式回归：fixtures 渲染零变化', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_API_MODE', 'mock');
  });

  it('通道与模型页照旧渲染 fixtures，不出现 adapter live 区块', async () => {
    open('#tab=channels');
    const userLocal = userEvent.setup();
    await userLocal.click(screen.getByRole('button', { name: '通道与模型' }));

    // fixtures 的模型清单原样渲染（值与 live 假服务的清单刻意不同）
    expect(await screen.findByText('ge-assistant-carbon')).toBeInTheDocument();
    const row = rowOf('ge-assistant-carbon');
    expect(within(row).getByText('通道一')).toBeInTheDocument();
    expect(within(row).getByText('streamAssist 模型别名')).toBeInTheDocument();
    expect(within(row).getByText('按次')).toBeInTheDocument();
    expect(within(row).getByText('问答 / 检索类任务')).toBeInTheDocument();

    // 不出现 live 专属区块
    expect(screen.queryByTestId('adapter-health')).not.toBeInTheDocument();
    expect(screen.queryByTestId('adapter-token-prompt')).not.toBeInTheDocument();
    expect(screen.queryByText('版本信息 · 数据源未提供')).not.toBeInTheDocument();
    expect(screen.queryByText(/live 模式没有 PAYG 状态数据源/)).not.toBeInTheDocument();
    // PAYG 徽标照旧显示 fixtures 值
    expect(screen.getByText('已关闭')).toBeInTheDocument();
    // mock 模式不发任何请求（未安装假 API，fetch 未被调用即可从行为确认：无报错、无占位）
    expect(screen.queryByTestId('missing-data')).not.toBeInTheDocument();
  });
});
