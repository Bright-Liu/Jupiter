import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  clearAdminToken,
  demoteToReadOnly,
  getAdminSession,
  getAdminToken,
  resetAdminSession,
  setAdminToken,
  useAdminSession,
} from './admin-session.js';

/**
 * 管理员会话（spec「凭证与密钥安全」，design.md D4）。
 * token 只能活在模块级内存变量里；页面刷新后模块重新加载，凭证自然清空。
 */
function SessionProbe() {
  const session = useAdminSession();
  return <output data-testid="session-probe">{JSON.stringify(session)}</output>;
}

function readProbe(): Record<string, unknown> {
  return JSON.parse(screen.getByTestId('session-probe').textContent ?? '{}') as Record<string, unknown>;
}

afterEach(() => {
  resetAdminSession();
});

describe('管理员 token 只存内存', () => {
  it('初始没有 token，角色按 admin 假设', () => {
    expect(getAdminToken()).toBeNull();
    expect(getAdminSession()).toMatchObject({ hasToken: false, role: 'admin', rejection: null });
  });

  it('setAdminToken 后可读回，首尾空白被裁剪', () => {
    setAdminToken('  tok-123  ');
    expect(getAdminToken()).toBe('tok-123');
    expect(getAdminSession().hasToken).toBe(true);
  });

  it('只含空白的输入等同清除', () => {
    setAdminToken('tok');
    setAdminToken('   ');
    expect(getAdminToken()).toBeNull();
  });

  it('clearAdminToken 后读不回，并记录拒绝原因', () => {
    setAdminToken('tok');
    clearAdminToken('凭证被拒绝');
    expect(getAdminToken()).toBeNull();
    expect(getAdminSession().rejection).toBe('凭证被拒绝');
  });

  it('resetAdminSession 清空凭证、角色与拒绝原因，对应页面刷新后的模块初态', () => {
    setAdminToken('tok');
    demoteToReadOnly();
    resetAdminSession();
    expect(getAdminToken()).toBeNull();
    expect(getAdminSession()).toEqual({
      hasToken: false,
      role: 'admin',
      version: expect.any(Number),
      credentialVersion: expect.any(Number),
      rejection: null,
    });
  });
});

describe('角色识别：收到 403 admin_forbidden 才降级', () => {
  it('新 token 默认 admin，降级后为 ops，重新设置 token 恢复 admin', () => {
    expect(getAdminSession().role).toBe('admin');
    demoteToReadOnly();
    expect(getAdminSession().role).toBe('ops');
    setAdminToken('another-token');
    expect(getAdminSession().role).toBe('admin');
  });

  it('重复降级不重复通知订阅者', () => {
    render(<SessionProbe />);
    const before = readProbe().version;
    act(() => demoteToReadOnly());
    const afterFirst = readProbe().version;
    act(() => demoteToReadOnly());
    expect(afterFirst).not.toBe(before);
    expect(readProbe().version).toBe(afterFirst);
  });

  it('credentialVersion 只统计凭证增减：降级不变，设置与清除各加一', () => {
    const start = getAdminSession().credentialVersion;
    demoteToReadOnly();
    // 降级不改变凭证版本：页面不会因此重取数据
    expect(getAdminSession().credentialVersion).toBe(start);
    setAdminToken('tok');
    expect(getAdminSession().credentialVersion).toBe(start + 1);
    clearAdminToken();
    expect(getAdminSession().credentialVersion).toBe(start + 2);
  });
});

describe('React 侧会话视图', () => {
  it('视图不含 token 本体，凭证值不进入组件树', () => {
    setAdminToken('secret-token-value');
    render(<SessionProbe />);
    expect(screen.getByTestId('session-probe')).not.toHaveTextContent('secret-token-value');
    expect(readProbe()).toMatchObject({ hasToken: true, role: 'admin' });
  });

  it('凭证与角色变化会通知订阅组件重新渲染', () => {
    render(<SessionProbe />);
    expect(readProbe()).toMatchObject({ hasToken: false, role: 'admin' });
    act(() => setAdminToken('tok'));
    expect(readProbe()).toMatchObject({ hasToken: true, role: 'admin' });
    act(() => demoteToReadOnly());
    expect(readProbe()).toMatchObject({ hasToken: true, role: 'ops' });
    act(() => clearAdminToken());
    expect(readProbe()).toMatchObject({ hasToken: false, role: 'admin' });
  });

  it('设置新 token 会清除此前的拒绝原因', () => {
    setAdminToken('bad');
    clearAdminToken('管理凭证缺失或无效');
    render(<SessionProbe />);
    expect(readProbe()).toMatchObject({ rejection: '管理凭证缺失或无效' });
    act(() => setAdminToken('good'));
    expect(readProbe()).toMatchObject({ rejection: null, hasToken: true });
  });
});
