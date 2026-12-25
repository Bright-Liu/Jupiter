import { act, render, screen } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CallersPageData } from '../../api/index.js';

import { KeyAuditTables } from './KeyTables.js';

/**
 * 密钥表吊销按钮两段式确认的行为测试。
 *
 * 直接渲染 KeyAuditTables 并 mock onRevoke（与 PaginatedTable.test.tsx 的
 * 组件级渲染同一风格），不经过页面与数据源，验证：
 * 第一次点击只进入待确认态，第二次点击才调用 onRevoke，
 * 同一时刻最多一把 key 待确认，5 秒无操作自动退回。
 */

const fixture: CallersPageData = {
  stats: { instances: 2, activeKeys: 3 },
  callers: [
    {
      callerId: 'caller-one',
      displayName: '实例一',
      owner: '平台组',
      keys: [
        { keyId: 'key-a1', prefix: 'sk-seat-…a1', status: 'active', createdAt: '12-01 10:00', lastUsed: '刚刚', expiresAt: null },
        { keyId: 'key-a2', prefix: 'sk-seat-…a2', status: 'pending-revoke', createdAt: '12-02 10:00', lastUsed: '刚刚', expiresAt: null },
      ],
      allowedModels: ['agy-gemini-*'],
      rpm: 60,
      concurrency: 4,
      allowedCidrs: [],
      enabled: true,
      lastUsed: '刚刚',
    },
    {
      callerId: 'caller-two',
      displayName: '实例二',
      owner: '测试组',
      keys: [
        { keyId: 'key-b1', prefix: 'sk-seat-…b1', status: 'active', createdAt: '12-03 10:00', lastUsed: '2 分钟前', expiresAt: null },
        { keyId: 'key-b0', prefix: 'sk-seat-…b0', status: 'revoked', createdAt: '12-04 10:00', lastUsed: '从未', expiresAt: null },
      ],
      allowedModels: [],
      rpm: 30,
      concurrency: 2,
      allowedCidrs: [],
      enabled: true,
      lastUsed: '2 分钟前',
    },
  ],
};

let user: UserEvent;

beforeEach(() => {
  user = userEvent.setup();
});

/** 渲染密钥与审计表，返回 onRevoke 的 mock 供断言与 render 结果供 rerender。 */
function renderTables(onRevoke: (callerId: string, keyId: string) => void = vi.fn()) {
  const view = render(<KeyAuditTables data={fixture} canWrite busy={false} onRevoke={onRevoke} />);
  return { onRevoke, view };
}

describe('密钥表吊销两段式确认', () => {
  it('第一次点击进入待确认态：按钮变「确认吊销」，不调用 onRevoke', async () => {
    const { onRevoke } = renderTables();
    await user.click(screen.getByRole('button', { name: '吊销 key key-a1' }));
    expect(onRevoke).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '确认吊销 key key-a1' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '吊销 key key-a1' })).not.toBeInTheDocument();
  });

  it('第二次点击才调用 onRevoke，参数为该行的 callerId 与 keyId，随后退回普通态', async () => {
    const { onRevoke } = renderTables();
    await user.click(screen.getByRole('button', { name: '吊销 key key-a2' }));
    expect(onRevoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '确认吊销 key key-a2' }));
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('caller-one', 'key-a2');
    // 待确认态已清除，按钮回到普通态而不是停留在「确认吊销」
    expect(screen.getByRole('button', { name: '吊销 key key-a2' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认吊销 key key-a2' })).not.toBeInTheDocument();
  });

  it('同一时刻最多一把待确认：点击另一把 key 会切换目标，原按钮回普通态', async () => {
    const { onRevoke } = renderTables();
    await user.click(screen.getByRole('button', { name: '吊销 key key-a1' }));
    expect(screen.getByRole('button', { name: '确认吊销 key key-a1' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '吊销 key key-b1' }));
    expect(screen.getByRole('button', { name: '确认吊销 key key-b1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '吊销 key key-a1' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认吊销 key key-a1' })).not.toBeInTheDocument();
    // 切换后的第二次点击吊销的是新目标
    await user.click(screen.getByRole('button', { name: '确认吊销 key key-b1' }));
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('caller-two', 'key-b1');
  });

  it('待确认 5 秒无操作自动退回普通态', async () => {
    // 只假化组件用到的两个计时器；shouldAdvanceTime 让 React act 与
    // user-event 依赖的计时器随真实时间推进，避免假计时器死锁
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const timedUser = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderTables();
      await timedUser.click(screen.getByRole('button', { name: '吊销 key key-a1' }));
      expect(screen.getByRole('button', { name: '确认吊销 key key-a1' })).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(screen.getByRole('button', { name: '吊销 key key-a1' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '确认吊销 key key-a1' })).not.toBeInTheDocument();
    } finally {
      // 失败也要还原计时器，避免泄漏到后面的用例
      vi.useRealTimers();
    }
  });

  it('busy 时吊销按钮禁用，点击不进入待确认态', async () => {
    render(<KeyAuditTables data={fixture} canWrite busy onRevoke={vi.fn()} />);
    const button = screen.getByRole('button', { name: '吊销 key key-a1' });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(screen.queryByRole('button', { name: '确认吊销 key key-a1' })).not.toBeInTheDocument();
  });

  it('已吊销的行不提供吊销入口；待确认的 key 从列表消失后待确认态清除', async () => {
    const { view } = renderTables();
    // 已吊销 key-b0 没有按钮
    expect(screen.queryByRole('button', { name: /key key-b0/ })).not.toBeInTheDocument();
    // 进入待确认后页面重取数据，该 key 不在列表里了：待确认态清除
    await user.click(screen.getByRole('button', { name: '吊销 key key-a1' }));
    expect(screen.getByRole('button', { name: '确认吊销 key key-a1' })).toBeInTheDocument();
    const withoutA1: CallersPageData = {
      ...fixture,
      callers: fixture.callers.map((c) =>
        c.callerId === 'caller-one' ? { ...c, keys: c.keys.filter((k) => k.keyId !== 'key-a1') } : c,
      ),
    };
    view.rerender(<KeyAuditTables data={withoutA1} canWrite busy={false} onRevoke={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /key key-a1/ })).not.toBeInTheDocument();
  });
});
