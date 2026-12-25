import { render, screen, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';

// 接入方页交互（task 2.1 与 2.2）：mock 模式下页面与 live 共用同一套表单、列表与写操作集。
import { resetMockStore } from './data.js';

let user: UserEvent;

beforeEach(() => {
  user = userEvent.setup();
  resetMockStore();
});

afterEach(() => {
  window.location.hash = '';
});

/** 表单里与管理 API 契约同形的必填项：显示名称与负责人。 */
async function fillRequiredNames(name: string, owner: string): Promise<void> {
  await user.type(screen.getByLabelText('显示名称'), name);
  await user.type(screen.getByLabelText('负责人'), owner);
}

function rowOf(cellText: string): HTMLElement {
  const row = screen.getByText(cellText).closest('tr');
  if (!row) throw new Error(`${cellText} 不在表格行内`);
  return row;
}

describe('接入方与 APIKey 页（mock）', () => {
  it('接入方列表展示三个 caller 与统计卡', async () => {
    window.location.hash = '#tab=callers';
    render(<App />);
    // mock 数据异步加载，先等列表出现
    expect(await screen.findByText('caller-jiujiang')).toBeInTheDocument();
    expect(screen.getByText('caller-research')).toBeInTheDocument();
    expect(screen.getByText('caller-archive')).toBeInTheDocument();
    expect(screen.getByText('已接入 New API 实例')).toBeInTheDocument();
  });

  it('多值单元格逐行渲染，不出现字面量 <br />', async () => {
    window.location.hash = '#tab=callers';
    render(<App />);
    await screen.findByText('caller-jiujiang');
    expect(screen.getByText('sk-seat-…9f2a')).toBeInTheDocument();
    expect(screen.getByText('sk-seat-…b71c')).toBeInTheDocument();
    expect(screen.getByText('agy-gemini-*')).toBeInTheDocument();
    expect(screen.queryByText(/<br \/>/)).not.toBeInTheDocument();
  });

  it('admin 创建 caller 后一次性区域展示完整 key，关闭后明文不可再查看', async () => {
    window.location.hash = '#tab=callers&view=request';
    render(<App />);
    // 等创建表单出现（数据异步加载完成）
    await screen.findByLabelText('caller_id');
    await user.type(screen.getByLabelText('caller_id'), 'caller-demo');
    await fillRequiredNames('演示实例', '平台组');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
    const area = screen.getByTestId('one-time-key');
    expect(area.textContent).toContain('sk-seat-mock-');
    const plaintext = area.querySelector('.keyval')?.textContent ?? '';
    // 同子视图的密钥表出现新接入方（spec：列表出现新接入方）
    expect(await screen.findByText('caller-demo')).toBeInTheDocument();
    // 关闭后明文从 DOM 消失
    await user.click(screen.getByRole('button', { name: '我已保存，关闭' }));
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(plaintext);
  });

  it('表单按管理 API 契约做本地校验：caller_id 形态、必填名称、正整数限额、模型授权形态', async () => {
    window.location.hash = '#tab=callers&view=request';
    render(<App />);
    await screen.findByLabelText('caller_id');
    await user.type(screen.getByLabelText('caller_id'), 'Bad_Id');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
    expect(screen.getByRole('alert')).toHaveTextContent('caller_id');
    await user.clear(screen.getByLabelText('caller_id'));
    await user.type(screen.getByLabelText('caller_id'), 'caller-demo');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
    expect(screen.getByRole('alert')).toHaveTextContent('显示名称必填');
    await fillRequiredNames('演示实例', '平台组');
    await user.clear(screen.getByLabelText('RPM 上限'));
    await user.type(screen.getByLabelText('RPM 上限'), 'abc');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
    expect(screen.getByRole('alert')).toHaveTextContent('RPM 上限必须是正整数');
    await user.clear(screen.getByLabelText('RPM 上限'));
    await user.type(screen.getByLabelText('RPM 上限'), '60');
    await user.type(screen.getByLabelText('其他模型授权（每行一个）'), 'a*b');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
    expect(screen.getByRole('alert')).toHaveTextContent('模型授权');
    // 全部被本地拦截：没有签出任何 key
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    expect(screen.queryByText('caller-demo')).not.toBeInTheDocument();
  });

  it('caller_id 重复时按 caller_conflict 语义提示，与 live 一致', async () => {
    window.location.hash = '#tab=callers&view=request';
    render(<App />);
    await screen.findByLabelText('caller_id');
    await user.type(screen.getByLabelText('caller_id'), 'caller-jiujiang');
    await fillRequiredNames('重复实例', '平台组');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('caller_id 已存在');
    expect(alert).toHaveTextContent('caller_conflict');
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
  });

  it('轮换：先选目标再确认签发，生成第二把 key 并给出一次性明文', async () => {
    window.location.hash = '#tab=callers';
    render(<App />);
    await screen.findByText('caller-jiujiang');
    await user.click(within(rowOf('caller-jiujiang')).getByRole('button', { name: '轮换' }));
    // 进入「创建与轮换 APIKey」子视图，此时尚未签发
    expect(screen.getByRole('heading', { name: /为 caller-jiujiang 生成新 key/ })).toBeInTheDocument();
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '生成新 key' }));
    const area = screen.getByTestId('one-time-key');
    const plaintext = area.querySelector('.keyval')?.textContent ?? '';
    expect(plaintext).toMatch(/^sk-seat-mock-/);
    await user.click(screen.getByRole('button', { name: '我已保存，关闭' }));
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(plaintext);
  });

  it('离开一次性 key 所在子视图后明文不可再查看', async () => {
    window.location.hash = '#tab=callers&view=request';
    render(<App />);
    await screen.findByLabelText('caller_id');
    await user.type(screen.getByLabelText('caller_id'), 'caller-demo');
    await fillRequiredNames('演示实例', '平台组');
    await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
    const plaintext = screen.getByTestId('one-time-key').querySelector('.keyval')?.textContent ?? '';
    await screen.findByText('caller-demo');
    await user.click(screen.getByRole('button', { name: '接入方列表' }));
    expect(document.body.textContent).not.toContain(plaintext);
    await user.click(screen.getByRole('button', { name: '创建与轮换 APIKey' }));
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(plaintext);
  });

  it('编辑接入方保存后列表反映新限额', async () => {
    window.location.hash = '#tab=callers';
    render(<App />);
    await screen.findByText('caller-jiujiang');
    await user.click(within(rowOf('caller-jiujiang')).getByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('显示名称')).toHaveValue('九江生产');
    expect(screen.getByLabelText('caller_id')).toBeDisabled();
    await user.clear(screen.getByLabelText('RPM 上限'));
    await user.type(screen.getByLabelText('RPM 上限'), '300');
    await user.click(screen.getByRole('button', { name: '保存编辑' }));
    await user.click(screen.getByRole('button', { name: '接入方列表' }));
    expect(await screen.findByText('300 / 40')).toBeInTheDocument();
    expect(screen.getByText('300 / 40').closest('tr')).toBe(rowOf('caller-jiujiang'));
  });

  it('吊销旧 key 走两段式确认，确认后密钥表状态变化', async () => {
    window.location.hash = '#tab=callers';
    render(<App />);
    await screen.findByText('caller-jiujiang');
    // 轮换窗口内的旧 key 标为待吊销，列表动作里给出「吊销旧 key」；可访问名含 key 标识
    const listRow = rowOf('caller-jiujiang');
    await user.click(within(listRow).getByRole('button', { name: /吊销旧 key / }));
    // 第一击只进入待确认态，不发起吊销
    expect(within(listRow).getByRole('button', { name: /确认吊销旧 key / })).toBeInTheDocument();
    // 第二击才发起吊销
    await user.click(within(listRow).getByRole('button', { name: /确认吊销旧 key / }));
    await user.click(screen.getByRole('button', { name: '创建与轮换 APIKey' }));
    const keyRow = rowOf('sk-seat-…9f2a');
    expect(within(keyRow).getByText('已吊销')).toBeInTheDocument();
    // 吊销按钮的可访问名含 key 标识（吊销 key …/确认吊销 key …），统一按 /吊销/ 断言不存在
    expect(within(keyRow).queryByRole('button', { name: /吊销/ })).not.toBeInTheDocument();
  });

  it('ops 角色隐藏创建、轮换、停用、编辑等写操作', async () => {
    window.location.hash = '#tab=callers';
    render(<App />);
    await screen.findByText('caller-jiujiang');
    await user.click(screen.getByRole('button', { name: 'ops' }));
    expect(screen.queryByRole('button', { name: '+ 登记 New API 实例' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '轮换' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^停用$/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('只读').length).toBeGreaterThan(0);
  });

  it('停用接入方后列表状态变化', async () => {
    window.location.hash = '#tab=callers';
    render(<App />);
    await screen.findByText('caller-jiujiang');
    await user.click(within(rowOf('caller-jiujiang')).getByRole('button', { name: '停用' }));
    expect(within(rowOf('caller-jiujiang')).getByText('已停用')).toBeInTheDocument();
  });

  it('mock 模式全程不发起网络请求', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('mock 模式不应调用 fetch');
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      window.location.hash = '#tab=callers&view=request';
      render(<App />);
      await screen.findByLabelText('caller_id');
      await user.type(screen.getByLabelText('caller_id'), 'caller-demo');
      await fillRequiredNames('演示实例', '平台组');
      await user.click(screen.getByRole('button', { name: '创建并生成 APIKey' }));
      await screen.findByTestId('one-time-key');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
