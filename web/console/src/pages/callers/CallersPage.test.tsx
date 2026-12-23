import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '../../App.js';

// 接入方页交互（task 2.1）：mock 增改与一次性 key、ops 只读（spec 场景）。
import './data.js';

afterEach(() => {
  window.location.hash = '';
});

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

  it('admin 创建 caller 后一次性区域展示完整 key，关闭后明文不可再查看', async () => {
    const user = userEvent.setup();
    window.location.hash = '#tab=callers&view=request';
    render(<App />);
    // 等创建表单出现（数据异步加载完成）
    await screen.findByLabelText('caller_id');
    await user.type(screen.getByLabelText('caller_id'), 'caller-demo');
    await user.click(screen.getByRole('button', { name: '生成 APIKey' }));
    const area = screen.getByTestId('one-time-key');
    expect(area.textContent).toContain('sk-seat-mock-');
    const plaintext = area.querySelector('.keyval')?.textContent ?? '';
    // 审计表出现新接入方（spec：列表出现新接入方）
    expect(screen.getByText('caller-demo')).toBeInTheDocument();
    // 关闭后明文从 DOM 消失
    await user.click(screen.getByRole('button', { name: '我已保存，关闭' }));
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(plaintext);
  });

  it('轮换生成第二把 key 并给出一次性明文', async () => {
    const user = userEvent.setup();
    window.location.hash = '#tab=callers';
    render(<App />);
    const rotateButtons = await screen.findAllByRole('button', { name: '轮换' });
    await user.click(rotateButtons[0]);
    expect(screen.getByTestId('one-time-key')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '我已保存，关闭' }));
    expect(screen.queryByTestId('one-time-key')).not.toBeInTheDocument();
  });

  it('ops 角色隐藏创建、轮换、停用、编辑等写操作', async () => {
    const user = userEvent.setup();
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
    const user = userEvent.setup();
    window.location.hash = '#tab=callers';
    render(<App />);
    const disableButtons = await screen.findAllByRole('button', { name: '停用' });
    await user.click(disableButtons[0]);
    expect(screen.getAllByText('已停用').length).toBeGreaterThan(0);
  });
});
