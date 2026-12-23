import { useState } from 'react';

import { clearAdapterToken, setAdapterToken, useAdapterSession } from './adapter-session.js';

/**
 * adapter caller key 输入（task 4.3，镜像 AdminTokenPrompt）。
 *
 * 这里保存的是调 assistant-adapter /v1/models 的 sk-seat- caller key，与管理
 * token 是两个独立凭证平面，互不通用。key 只保存在内存，页面刷新后需要重新
 * 输入。提交后输入框立即清空，界面任何位置都不回显已保存的凭证。
 */
export function AdapterTokenPrompt({ reason }: { reason?: string | null }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const trimmed = value.trim();
    // caller key 按 Bearer 头解析，内部不能有空白
    if (trimmed.length === 0 || /\s/.test(trimmed)) {
      setError('请输入 adapter caller key，且不能包含空白字符');
      return;
    }
    setError(null);
    setValue('');
    setAdapterToken(trimmed);
  };

  const shown = error ?? reason ?? null;
  return (
    <div className="card" data-testid="adapter-token-prompt">
      <h3>需要 adapter caller key</h3>
      <p className="note" style={{ marginTop: 0 }}>
        live 模式查询 assistant-adapter 的模型清单需要 sk-seat- 开头的 caller key（与
        管理 token 相互独立）。key 只保存在当前页面的内存里，刷新后需要重新输入，
        不会写入任何浏览器持久化存储。
      </p>
      {shown && (
        <div className="critbox" role="alert">
          {shown}
        </div>
      )}
      <div className="fieldrow">
        <label htmlFor="adapter-token">adapter caller key</label>
        <input
          id="adapter-token"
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
 * adapter caller key 的状态 pill。只显示有无凭证，不显示 key 本体；
 * 「清除凭证」让共用机器上的管理员不必刷新页面就能丢掉内存里的 key。
 */
export function AdapterSessionPill() {
  const session = useAdapterSession();
  if (!session.hasToken) {
    return (
      <span className="pill" data-testid="adapter-session">
        adapter 凭证 · 未输入
      </span>
    );
  }
  return (
    <span className="pill" data-testid="adapter-session">
      adapter 凭证 · 已输入，仅存内存{' '}
      <button type="button" className="btn sm" onClick={() => clearAdapterToken()}>
        清除凭证
      </button>
    </span>
  );
}
