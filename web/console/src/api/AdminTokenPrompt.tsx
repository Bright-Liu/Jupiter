import { useState } from 'react';

import { clearAdminToken, setAdminToken, useAdminSession } from './admin-session.js';

/**
 * 管理员 token 输入（design.md D4，spec「凭证与密钥安全」）。
 *
 * token 只保存在内存，页面刷新后需要重新输入。提交后输入框立即清空，
 * 界面任何位置都不回显已保存的凭证。
 */
export function AdminTokenPrompt({ reason }: { reason?: string | null }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const trimmed = value.trim();
    // 管理端按 Bearer 头解析凭证，token 内部不能有空白
    if (trimmed.length === 0 || /\s/.test(trimmed)) {
      setError('请输入管理 token，且不能包含空白字符');
      return;
    }
    setError(null);
    setValue('');
    setAdminToken(trimmed);
  };

  const shown = error ?? reason ?? null;
  return (
    <div className="card" data-testid="admin-token-prompt">
      <h3>需要管理员 token</h3>
      <p className="note" style={{ marginTop: 0 }}>
        live 模式调用管理 API 需要 admin 或 ops 凭证。token 只保存在当前页面的内存里，
        刷新后需要重新输入，不会写入任何浏览器持久化存储。
      </p>
      {shown && (
        <div className="critbox" role="alert">
          {shown}
        </div>
      )}
      <div className="fieldrow">
        <label htmlFor="admin-token">管理 token</label>
        <input
          id="admin-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit();
          }}
        />
      </div>
      <button type="button" className="btn pri" onClick={submit}>
        连接
      </button>
    </div>
  );
}

/**
 * 应用头部的凭证状态。只显示有无凭证与当前角色，不显示 token 本体；
 * 「清除凭证」让共用机器上的管理员不必刷新页面就能丢掉内存里的 token。
 */
export function AdminSessionPill() {
  const session = useAdminSession();
  if (!session.hasToken) {
    return (
      <span className="pill" data-testid="admin-session">
        管理凭证 · 未输入
      </span>
    );
  }
  return (
    <span className="pill" data-testid="admin-session">
      管理凭证 · 已输入，仅存内存 · 角色 {session.role}
      {session.role === 'ops' && '（只读）'}{' '}
      <button type="button" className="btn sm" onClick={() => clearAdminToken()}>
        清除凭证
      </button>
    </span>
  );
}
