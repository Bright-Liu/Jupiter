import { useEffect, useState } from 'react';

import {
  AdminTokenPrompt,
  CallerCreatedKeyFailedError,
  NotReadyPlaceholder,
  describeAdminError,
  getApiMode,
  liveCallersActions,
  useAdminSession,
  usePageData,
  type CallersActions,
  type CallersPageData,
  type CallerRecord,
  type IssuedKey,
} from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';
import { SubviewNav, type PageProps } from '../../router/SubviewNav.js';

import { CallerForm, type CallerFormMode } from './CallerForm.js';
import { mockCallersActions } from './data.js';
import { KeyAuditTables, REVOKE_CONFIRM_RESET_MS } from './KeyTables.js';
import { OnboardDoc } from './OnboardDoc.js';
import {
  EMPTY_FORM,
  formFromCaller,
  parseExpiry,
  toCallerInput,
  validateCallerForm,
  type CallerFormState,
} from './form.js';

/**
 * 接入方与 APIKey 页（task 2.1、2.2）：接入方列表、创建与轮换 APIKey、New API 接入说明。
 *
 * 数据源按 VITE_API_MODE 二选一：mock 用本目录注册的 fixtures 与 mockCallersActions，
 * live 用管理 API 的 liveCallersActions；两者实现同一组类型与 CallersActions，
 * 页面组件不区分数据源。live 模式下未输入凭证时由 usePageData 得到 auth 原因，
 * 页面改为渲染 token 输入。
 */

/** 按当前模式取写操作集。 */
function useCallersActions(): CallersActions {
  return getApiMode() === 'live' ? liveCallersActions : mockCallersActions;
}

function StatCard({ num, sub }: { num: string; sub: string }) {
  return (
    <div className="card stat">
      <div className="num">{num}</div>
      <div className="sub">{sub}</div>
    </div>
  );
}

const callerColumns = (
  canWrite: boolean,
  busy: boolean,
  pendingRevokeKeyId: string | null,
  onArmRevoke: (keyId: string) => void,
  onEdit: (c: CallerRecord) => void,
  onRotate: (c: CallerRecord) => void,
  onToggle: (c: CallerRecord) => void,
  onRevokeKey: (c: CallerRecord, keyId: string) => void,
): Column<CallerRecord>[] => [
  { key: 'callerId', header: 'caller_id', cellClass: 'mono' },
  {
    key: 'instance',
    header: '显示名称 / 负责人',
    render: (c) => (
      <>
        {c.displayName}
        <br />
        <span className="note" style={{ margin: 0 }}>{c.owner}</span>
      </>
    ),
  },
  {
    key: 'keys',
    header: 'APIKey',
    render: (c) => {
      const shown = c.keys.filter((k) => k.status !== 'revoked');
      if (shown.length === 0) return '—';
      return (
        <span className="mono">
          {shown.map((k) => (
            <div key={k.keyId}>{k.prefix}</div>
          ))}
        </span>
      );
    },
  },
  {
    key: 'models',
    header: '允许模型',
    render: (c) => (
      <span className="mono">
        {c.allowedModels.length === 0 ? '—' : c.allowedModels.map((m) => <div key={m}>{m}</div>)}
      </span>
    ),
  },
  { key: 'limits', header: 'RPM / 并发', render: (c) => <span className="mono">{c.rpm} / {c.concurrency}</span> },
  {
    key: 'today',
    header: '今日请求',
    render: (c) => (c.todayRequests === undefined ? '—' : c.todayRequests.toLocaleString()),
  },
  {
    key: 'reject',
    header: '429 / 401',
    cellClass: 'mono',
    render: (c) =>
      c.rejected429 === undefined || c.rejected401 === undefined ? '—' : `${c.rejected429} / ${c.rejected401}`,
  },
  { key: 'lastUsed', header: '最近使用', render: (c) => c.lastUsed ?? '从未' },
  {
    key: 'status',
    header: '状态',
    render: (c) =>
      c.enabled ? <span className="badge b-warm">启用</span> : <span className="badge b-cold">已停用</span>,
  },
  {
    key: 'actions',
    header: '动作',
    render: (c) => {
      // ops 只读是展示层优化，服务端权限始终是权威
      if (!canWrite) return <span className="note" style={{ margin: 0 }}>只读</span>;
      const pendingKey = c.keys.find((k) => k.status === 'pending-revoke');
      return (
        <>
          <button type="button" className="btn sm" disabled={busy} onClick={() => onEdit(c)}>编辑</button>{' '}
          {pendingKey &&
            (pendingRevokeKeyId === pendingKey.keyId ? (
              // 两段式第二击：与密钥表同口径，待确认态才真正发起不可恢复的吊销。
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                aria-label={`确认吊销旧 key ${pendingKey.keyId}`}
                onClick={() => onRevokeKey(c, pendingKey.keyId)}
              >
                确认吊销旧 key
              </button>
            ) : (
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                aria-label={`吊销旧 key ${pendingKey.keyId}`}
                onClick={() => onArmRevoke(pendingKey.keyId)}
              >
                吊销旧 key
              </button>
            ))}{' '}
          <button type="button" className="btn sm" disabled={busy} onClick={() => onRotate(c)}>轮换</button>{' '}
          <button type="button" className="btn sm" disabled={busy} onClick={() => onToggle(c)}>
            {c.enabled ? '停用' : '启用'}
          </button>
        </>
      );
    },
  },
];

/** 一次性 key 的明文只属于当前所在的子视图：离开后不可再查看。 */
function useClearIssuedKeyOnLeave(current: string, clear: () => void): void {
  useEffect(() => {
    if (current !== 'request') clear();
  }, [current, clear]);
}

/** 接入方与 APIKey 页三子视图：接入方列表、创建与轮换 APIKey、New API 接入说明。 */
export function CallersPage({ view, navigate }: PageProps) {
  const current = view ?? 'me';
  const actions = useCallersActions();
  const isMock = getApiMode() === 'mock';
  const session = useAdminSession();

  const [mockRole, setMockRole] = useState<'admin' | 'ops'>('admin');
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [version, setVersion] = useState(0);
  const [formMode, setFormMode] = useState<CallerFormMode>('create');
  const [targetId, setTargetId] = useState<string | null>(null);
  const [form, setForm] = useState<CallerFormState>(EMPTY_FORM);
  const [expiry, setExpiry] = useState('');
  const [busy, setBusy] = useState(false);
  const [issuedKey, setIssuedKey] = useState<IssuedKey | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // 列表「吊销旧 key」的两段式待确认目标（key_id 全局唯一，直接以它为键）。
  const [pendingRevokeKeyId, setPendingRevokeKeyId] = useState<string | null>(null);

  // 待确认态 5 秒无后续操作自动退回，与密钥表同口径。
  useEffect(() => {
    if (pendingRevokeKeyId === null) return undefined;
    const timer = setTimeout(() => setPendingRevokeKeyId(null), REVOKE_CONFIRM_RESET_MS);
    return () => clearTimeout(timer);
  }, [pendingRevokeKeyId]);

  const clearIssuedKey = () => setIssuedKey(null);
  useClearIssuedKeyOnLeave(current, clearIssuedKey);

  // 凭证的设置与清除（credentialVersion 部分）与页面内写操作后的重取（version 部分）都会触发重新加载；
  // 降级为只读不改变 credentialVersion，不触发重取
  const result = usePageData<CallersPageData>('callers', `${session.credentialVersion}.${version}`);
  const canWrite = isMock ? mockRole === 'admin' : session.role === 'admin';
  const refresh = () => setVersion((v) => v + 1);

  const resetForm = () => {
    setFormMode('create');
    setTargetId(null);
    setForm(EMPTY_FORM);
    setExpiry('');
    setIssuedKey(null);
    setFormError(null);
  };

  const startCreate = () => {
    resetForm();
    navigate('callers', 'request');
  };

  const startEdit = (c: CallerRecord) => {
    setFormMode('edit');
    setTargetId(c.callerId);
    setForm(formFromCaller(c));
    setExpiry('');
    setIssuedKey(null);
    setFormError(null);
    navigate('callers', 'request');
  };

  const startRotate = (c: CallerRecord) => {
    setFormMode('rotate');
    setTargetId(c.callerId);
    setForm(EMPTY_FORM);
    setExpiry('');
    setIssuedKey(null);
    setFormError(null);
    navigate('callers', 'request');
  };

  /** 列表动作（启停、吊销旧 key）：失败提示挂在列表视图。 */
  const runListAction = (job: () => Promise<void>) => {
    if (busy) return;
    setActionError(null);
    setBusy(true);
    job().then(
      () => {
        setBusy(false);
        refresh();
      },
      (err: unknown) => {
        setBusy(false);
        setActionError(describeAdminError(err));
      },
    );
  };

  const submitForm = () => {
    if (busy) return;
    setFormError(null);
    // 轮换只签 key，不涉及接入方字段；创建与编辑才做表单校验
    if (formMode !== 'rotate') {
      const check = validateCallerForm(form, { requireCallerId: formMode === 'create' });
      if (!check.ok) {
        setFormError(check.error);
        return;
      }
    }
    let expiresAt: string | undefined;
    if (formMode !== 'edit') {
      const expiryCheck = parseExpiry(expiry);
      if (!expiryCheck.ok) {
        setFormError(expiryCheck.error);
        return;
      }
      expiresAt = expiryCheck.expiresAt;
    }
    const input = toCallerInput(form);
    const keyInput = expiresAt === undefined ? {} : { expiresAt };
    setBusy(true);
    const finish = (issued: IssuedKey | null) => {
      setBusy(false);
      if (issued !== null) setIssuedKey(issued);
      if (formMode === 'edit') {
        setFormMode('create');
        setTargetId(null);
        setForm(EMPTY_FORM);
        setExpiry('');
      } else if (formMode === 'create') {
        setForm(EMPTY_FORM);
        setExpiry('');
      }
      refresh();
    };
    const fail = (err: unknown) => {
      setBusy(false);
      if (err instanceof CallerCreatedKeyFailedError) {
        setFormError(`${describeAdminError(err.cause)}；接入方 ${err.callerId} 已创建，请稍后用「轮换」补发 key`);
        // 接入方已落库：重取让列表与密钥表反映服务端真实状态
        refresh();
      } else {
        setFormError(describeAdminError(err));
      }
    };
    if (formMode === 'edit' && targetId !== null) {
      actions.updateCaller(targetId, input).then(() => finish(null), fail);
    } else if (formMode === 'create') {
      actions.createCaller(form.callerId.trim(), input, keyInput).then(finish, fail);
    } else if (formMode === 'rotate' && targetId !== null) {
      actions.issueKey(targetId, keyInput).then(finish, fail);
    }
  };

  const subnav = <SubviewNav tab="callers" active={current} onSelect={(v) => navigate('callers', v)} />;

  if (current === 'onboard') {
    // 接入说明是静态文档，不依赖管理 API，没有凭证也能查看
    return (
      <>
        {subnav}
        <OnboardDoc />
      </>
    );
  }

  if (result.status === 'not_ready') {
    if (result.cause === 'auth') {
      return (
        <>
          {subnav}
          <AdminTokenPrompt reason={session.rejection ?? result.reason} />
        </>
      );
    }
    if (result.cause === 'backend') {
      return <NotReadyPlaceholder page="接入方与 APIKey" reason={result.reason} />;
    }
    return (
      <>
        {subnav}
        <div className="critbox" role="alert">{result.reason}</div>
        <div style={{ marginTop: 10 }}>
          <button type="button" className="btn" onClick={refresh}>重试</button>
        </div>
      </>
    );
  }
  if (result.status === 'loading') {
    return (
      <>
        {subnav}
        <div className="note">加载中…</div>
      </>
    );
  }

  const d = result.data;
  const callers = d.callers.filter((c) => {
    if (statusFilter === 'enabled') return c.enabled;
    if (statusFilter === 'disabled') return !c.enabled;
    return true;
  });

  return (
    <>
      {subnav}

      {current === 'me' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            接入方列表 <span className="ref">每个 New API 实例是一个 caller · 不是员工账号</span>
          </h2>
          <div className="toolbar">
            {isMock && (
              <>
                <span style={{ color: 'var(--muted)' }}>角色（mock 演示）</span>
                <div className="seg" role="group" aria-label="角色切换">
                  <button type="button" className={mockRole === 'admin' ? 'active' : ''} onClick={() => setMockRole('admin')}>admin</button>
                  <button type="button" className={mockRole === 'ops' ? 'active' : ''} onClick={() => setMockRole('ops')}>ops</button>
                </div>
              </>
            )}
            <span className="sp" />
            {canWrite && (
              <button type="button" className="btn pri" onClick={startCreate}>+ 登记 New API 实例</button>
            )}
          </div>
          {actionError && <div className="critbox" role="alert" style={{ marginTop: 10 }}>{actionError}</div>}
          <div className="grid g4">
            <StatCard num={String(d.stats.instances)} sub="已接入 New API 实例" />
            <StatCard num={String(d.stats.activeKeys)} sub="有效 APIKey（含轮换双 key）" />
            <StatCard
              num={d.stats.todayRequests === undefined ? '—' : d.stats.todayRequests.toLocaleString()}
              sub="今日上游请求"
            />
            <StatCard
              num={d.stats.rejected === undefined ? '—' : String(d.stats.rejected)}
              sub="因接入方限流或鉴权被拒的请求"
            />
          </div>
          <div className="toolbar" style={{ marginTop: 14 }}>
            {([
              ['all', `全部 ${d.callers.length}`],
              ['enabled', '启用'],
              ['disabled', '已停用'],
            ] as const).map(([k, label]) => (
              <span
                key={k}
                role="button"
                tabIndex={0}
                className={`chip clickable${statusFilter === k ? ' on' : ''}`}
                onClick={() => setStatusFilter(k)}
                onKeyDown={(e) => e.key === 'Enter' && setStatusFilter(k)}
              >
                {label}
              </span>
            ))}
          </div>
          <div className="card">
            <PaginatedTable
              columns={callerColumns(
                canWrite,
                busy,
                pendingRevokeKeyId,
                setPendingRevokeKeyId,
                startEdit,
                startRotate,
                (c) => runListAction(() => actions.setCallerEnabled(c.callerId, !c.enabled)),
                (c, keyId) => {
                  setPendingRevokeKeyId(null);
                  runListAction(() => actions.revokeKey(c.callerId, keyId));
                },
              )}
              rows={callers}
              getRowKey={(c) => c.callerId}
              filterKey={statusFilter}
              ariaLabel="接入方分页"
            />
            <div className="note">
              这里只管理 <b>New API → 坐席平台</b> 的接入方 key。员工注册、员工令牌、员工额度、模型价格、员工账单与员工用量自助
              都在各 New API 内，本平台不重复建设。停用某个 caller 只影响对应 New API，不影响其他实例。
            </div>
          </div>
        </div>
      )}

      {current === 'request' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            创建与轮换 APIKey <span className="ref">密钥只在创建或轮换时展示一次，数据库只存哈希</span>
          </h2>
          {!canWrite && (
            <div className="warnbox">
              当前凭证是 ops 只读角色：创建、编辑、轮换与吊销操作已禁用。服务端权限始终是权威，此处仅为展示层优化。
            </div>
          )}
          {formError && <div className="critbox" role="alert" style={{ marginTop: 10 }}>{formError}</div>}
          <div className="grid g2even" style={{ marginTop: 12 }}>
            <CallerForm
              mode={formMode}
              targetId={targetId}
              form={form}
              onFormChange={setForm}
              expiry={expiry}
              onExpiryChange={setExpiry}
              canWrite={canWrite}
              busy={busy}
              issuedKey={issuedKey}
              onSubmit={submitForm}
              onCancel={resetForm}
              onCloseKey={clearIssuedKey}
            />
            <div className="card">
              <h3>轮换流程 · 不停服</h3>
              <table>
                <thead>
                  <tr><th>步骤</th><th>动作</th></tr>
                </thead>
                <tbody>
                  <tr><td>1</td><td>为同一 caller 生成第二把 key，新旧短期同时有效</td></tr>
                  <tr><td>2</td><td>把新 key 配到对应 New API 渠道，验证一次请求</td></tr>
                  <tr><td>3</td><td>观察请求监控，确认流量已使用新 key</td></tr>
                  <tr><td>4</td><td>吊销旧 key，保留轮换审计记录</td></tr>
                </tbody>
              </table>
              <div className="warnbox" style={{ marginTop: 10 }}>
                泄露或异常时不走轮换，直接停用该 caller 或吊销对应 key。其他 New API 实例不受影响。
              </div>
            </div>
          </div>
          <KeyAuditTables
            data={d}
            canWrite={canWrite}
            busy={busy}
            onRevoke={(callerId, keyId) => {
              if (busy) return;
              setFormError(null);
              setBusy(true);
              actions.revokeKey(callerId, keyId).then(
                () => {
                  setBusy(false);
                  refresh();
                },
                (err: unknown) => {
                  setBusy(false);
                  setFormError(describeAdminError(err));
                },
              );
            }}
          />
        </div>
      )}
    </>
  );
}
