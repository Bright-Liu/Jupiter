import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from './App.js';
import { NotReadyPlaceholder } from './api/NotReady.js';

import { loadPageData } from './api/client.js';
import { BackendNotReadyError, liveLoad } from './api/live.js';
import { resetMockRegistry } from './api/registry.js';

// 页面模块导入即注册 mock（App → pages/<页>/data.js）
import './pages/overview/data.js';
import './pages/pool/data.js';

afterEach(() => {
  window.location.hash = '';
});

describe('App 九页签与深链（mock 模式）', () => {
  it('默认渲染总览，九个页签齐全', () => {
    render(<App />);
    expect(screen.getByRole('button', { name: '总览' })).toHaveClass('active');
    for (const label of ['坐席池', '调度策略', '容量与弹性', '通道与模型', '台账', '请求监控', '告警与熔断', '接入方与 APIKey']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }
  });

  it('点击页签切换且 hash 同步', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole('button', { name: '调度策略' }));
    expect(window.location.hash).toBe('#tab=policy');
    expect(screen.getByRole('button', { name: '调度策略' })).toHaveClass('active');
    // mock 数据异步加载，等加载完成后断言页面内容
    expect(await screen.findByText('三叠加判据')).toBeInTheDocument();
  });

  it('深链 #tab=pool&view=reserve 直达坐席池储备子视图', async () => {
    window.location.hash = '#tab=pool&view=reserve';
    render(<App />);
    expect(screen.getByRole('button', { name: '坐席池' })).toHaveClass('active');
    // 储备子视图可见：出现储备表头
    expect(await screen.findByText('许可到期')).toBeInTheDocument();
    const reserveBtn = screen.getByRole('button', { name: /储备/ });
    expect(reserveBtn).toHaveClass('active');
    expect(screen.queryByText('本周额度')).not.toBeInTheDocument();
  });

  it('mock 模式九页有占位数据可渲染（非未就绪占位）', async () => {
    const user = userEvent.setup();
    render(<App />);
    expect(screen.getByTestId('api-mode')).toHaveTextContent('mock');
    for (const [label, probe] of [
      ['总览', 'Pod 槽位分布'],
      ['坐席池', '身份状态机'],
      ['调度策略', '三叠加判据'],
      ['容量与弹性', '调整判定表'],
      ['通道与模型', '模型清单（New API 渠道视图）'],
      ['台账', '生产设计篇 §12.2'],
      ['请求监控', '请求级明细'],
      ['告警与熔断', '当前熔断状态'],
      ['接入方与 APIKey', '每个 New API 实例是一个 caller'],
    ] as const) {
      await user.click(screen.getByRole('button', { name: label }));
      // 探测词是页面标题或副标题中的子串；同词多处出现（标题+卡题）也算通过
      expect((await screen.findAllByText(probe, { exact: false })).length).toBeGreaterThan(0);
    }
    expect(screen.queryByTestId('not-ready')).not.toBeInTheDocument();
  });

  it('live 模式未接线页面显示未就绪占位，不伪造数据', async () => {
    // 台账/请求监控已改数据集取数，没有整页加载语义，误经 liveLoad 按协议错误拒绝；
    // 未接线页面加载直接拒绝，占位组件按设计渲染原因
    await expect(liveLoad('ledger')).rejects.toMatchObject({ name: 'AdminProtocolError' });
    render(<NotReadyPlaceholder page="坐席池" reason="测试原因" />);
    expect(screen.getByTestId('not-ready')).toHaveTextContent('后端未接线');
    expect(screen.getByTestId('not-ready')).toHaveTextContent('测试原因');
  });
});

describe('mock 注册表', () => {
  it('未注册页在 mock 模式下同样按未就绪处理', async () => {
    resetMockRegistry();
    await expect(loadPageData('pool')).rejects.toBeInstanceOf(BackendNotReadyError);
  });
});
