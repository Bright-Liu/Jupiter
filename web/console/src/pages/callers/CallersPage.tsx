import { useState } from 'react';

import {
  CALLER_KEY_STATUS_LABELS,
  NotReadyPlaceholder,
  usePageData,
  type CallersPageData,
  type CallerKeyRecord,
  type CallerRecord,
} from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';
import { SubviewNav, type PageProps } from '../../router/SubviewNav.js';

import {
  mockCreateCaller,
  mockRevokeKey,
  mockRotateKey,
  mockSetCallerEnabled,
  mockUpdateCaller,
} from './data.js';

type Role = 'admin' | 'ops';

interface FormState {
  callerId: string;
  instanceName: string;
  instanceUrl: string;
  channels: { ch1: boolean; ch2: boolean };
  rpm: string;
  concurrency: string;
  ipAllowlist: string;
}

const EMPTY_FORM: FormState = {
  callerId: '',
  instanceName: '',
  instanceUrl: '',
  channels: { ch1: true, ch2: true },
  rpm: '120',
  concurrency: '8',
  ipAllowlist: '',
};

const callerColumns = (
  role: Role,
  onEdit: (c: CallerRecord) => void,
  onToggle: (c: CallerRecord) => void,
  onRotate: (c: CallerRecord) => void,
  onRevoke: (c: CallerRecord, keyId: string) => void,
): Column<CallerRecord>[] => [
  { key: 'callerId', header: 'caller_id', cellClass: 'mono' },
  {
    key: 'instance',
    header: 'New API 实例',
    render: (c) => (
      <>
        {c.instanceName}
        <br />
        <span className="note" style={{ margin: 0 }}>{c.instanceUrl}</span>
      </>
    ),
  },
  {
    key: 'keys',
    header: 'APIKey',
    render: (c) => (
      <span className="mono">
        {c.keys.filter((k) => k.status !== 'revoked').map((k) => k.prefix).join('<br />') || '—'}
      </span>
    ),
  },
  { key: 'models', header: '允许模型', render: (c) => <span className="mono">{c.allowedModels.join('<br />')}</span> },
  { key: 'limits', header: 'RPM / 并发', render: (c) => <span className="mono">{c.rpm} / {c.concurrency}</span> },
  { key: 'today', header: '今日请求', cellClass: 'mono' },
  { key: 'reject', header: '429 / 401', render: (c) => <span className="mono">{c.rejected429} / {c.rejected401}</span> },
  { key: 'lastUsed', header: '最近使用' },
  {
    key: 'status',
    header: '状态',
    render: (c) =>
      c.enabled ? (
        <span className="badge b-warm">启用</span>
      ) : (
        <span className="badge b-cold">已停用</span>
      ),
  },
  {
    key: 'actions',
    header: '动作',
    render: (c) => {
      if (role === 'ops') return <span className="note" style={{ margin: 0 }}>只读</span>;
      const pendingKey = c.keys.find((k) => k.status === 'pending-revoke');
      return (
        <>
          <button type="button" className="btn sm" onClick={() => onEdit(c)}>编辑</button>{' '}
          {pendingKey && (
            <button type="button" className="btn sm" onClick={() => onRevoke(c, pendingKey.keyId)}>吊销旧 key</button>
          )}{' '}
          <button type="button" className="btn sm" onClick={() => onRotate(c)}>轮换</button>{' '}
          <button type="button" className="btn sm" onClick={() => onToggle(c)}>
            {c.enabled ? '停用' : '启用'}
          </button>
        </>
      );
    },
  },
];

type AuditRow = { callerId: string; key: CallerKeyRecord };
const auditColumns: Column<AuditRow>[] = [
  { key: 'callerId', header: 'caller_id', cellClass: 'mono' },
  { key: 'keyId', header: 'key 标识', render: (r) => <span className="mono">{r.key.keyId}</span> },
  { key: 'prefix', header: '前缀', render: (r) => <span className="mono">{r.key.prefix}</span> },
  { key: 'createdBy', header: '创建人' },
  { key: 'createdAt', header: '创建时间', cellClass: 'mono' },
  { key: 'lastUsed', header: '最近使用' },
  { key: 'status', header: '状态', render: (r) => <span className="badge b-cool">{CALLER_KEY_STATUS_LABELS[r.key.status]}</span> },
];

/** 一次性 key 结果区域（design.md D5）：明文只在这里渲染，关闭即清除组件状态。 */
function OneTimeKeyArea({ plaintext, onClose }: { plaintext: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(plaintext);
      setCopied(true);
    } catch {
      // 无 Clipboard 权限时允许手动选择复制
      setCopied(false);
    }
  };
  return (
    <div className="onetime" style={{ marginTop: 12 }} data-testid="one-time-key">
      <b>APIKey 只显示这一次</b>
      <div className="keyval">{plaintext}</div>
      <button type="button" className="btn pri sm" onClick={copy}>复制</button>{' '}
      {copied && <span className="note" style={{ margin: 0 }}>已复制到剪贴板</span>}{' '}
      <button type="button" className="btn sm" onClick={onClose}>我已保存，关闭</button>
      <div className="note">关闭后无法再次查看；数据库只存哈希。请立即把它配置到 New API 渠道。</div>
    </div>
  );
}

/** 接入方与 APIKey 页三子视图：接入方列表、创建与轮换 APIKey、New API 接入说明。 */
export function CallersPage({ view, navigate }: PageProps) {
  const [role, setRole] = useState<Role>('admin');
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [version, setVersion] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [oneTimeKey, setOneTimeKey] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const result = usePageData<CallersPageData>('callers', version);
  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="接入方与 APIKey" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  const current = view ?? 'me';
  const canWrite = role === 'admin';

  const callers = d.callers.filter((c) => {
    if (statusFilter === 'enabled') return c.enabled;
    if (statusFilter === 'disabled') return !c.enabled;
    return true;
  });

  const startEdit = (c: CallerRecord) => {
    setEditingId(c.callerId);
    setForm({
      callerId: c.callerId,
      instanceName: c.instanceName,
      instanceUrl: c.instanceUrl,
      channels: {
        ch1: c.allowedModels.some((m) => m.startsWith('ge-assistant')),
        ch2: c.allowedModels.some((m) => m.startsWith('agy-gemini')),
      },
      rpm: String(c.rpm),
      concurrency: String(c.concurrency),
      ipAllowlist: c.ipAllowlist ?? '',
    });
    navigate('callers', 'request');
  };

  const submitForm = () => {
    setFormError(null);
    const models = [
      ...(form.channels.ch2 ? ['agy-gemini-*'] : []),
      ...(form.channels.ch1 ? ['ge-assistant-*'] : []),
    ];
    if (!form.callerId.trim()) {
      setFormError('caller_id 必填');
      return;
    }
    try {
      if (editingId) {
        mockUpdateCaller(editingId, {
          instanceName: form.instanceName,
          instanceUrl: form.instanceUrl,
          allowedModels: models,
          rpm: Number(form.rpm) || 0,
          concurrency: Number(form.concurrency) || 0,
          ipAllowlist: form.ipAllowlist || undefined,
        });
        setEditingId(null);
        setForm(EMPTY_FORM);
      } else {
        const key = mockCreateCaller({
          callerId: form.callerId.trim(),
          instanceName: form.instanceName,
          instanceUrl: form.instanceUrl,
          allowedModels: models,
          rpm: Number(form.rpm) || 0,
          concurrency: Number(form.concurrency) || 0,
          ipAllowlist: form.ipAllowlist || undefined,
        });
        setOneTimeKey(key);
      }
      setVersion((v) => v + 1);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : '操作失败');
    }
  };

  const auditRows: AuditRow[] = d.callers.flatMap((c) => c.keys.map((k) => ({ callerId: c.callerId, key: k })));

  return (
    <>
      <SubviewNav tab="callers" active={current} onSelect={(v) => navigate('callers', v)} />

      {current === 'me' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            接入方列表 <span className="ref">每个 New API 实例是一个 caller · 不是员工账号</span>
          </h2>
          <div className="toolbar">
            <span style={{ color: 'var(--muted)' }}>角色（mock 演示）</span>
            <div className="seg" role="group" aria-label="角色切换">
              <button type="button" className={role === 'admin' ? 'active' : ''} onClick={() => setRole('admin')}>admin</button>
              <button type="button" className={role === 'ops' ? 'active' : ''} onClick={() => setRole('ops')}>ops</button>
            </div>
            <span className="sp" />
            {canWrite && (
              <button type="button" className="btn pri" onClick={() => { setEditingId(null); setForm(EMPTY_FORM); navigate('callers', 'request'); }}>
                + 登记 New API 实例
              </button>
            )}
          </div>
          <div className="grid g4">
            <div className="card stat"><div className="num">{d.stats.instances}</div><div className="sub">已接入 New API 实例</div></div>
            <div className="card stat"><div className="num">{d.stats.activeKeys}</div><div className="sub">有效 APIKey（含轮换双 key）</div></div>
            <div className="card stat"><div className="num">{d.stats.todayRequests.toLocaleString()}</div><div className="sub">今日上游请求</div></div>
            <div className="card stat"><div className="num">{d.stats.rejected}</div><div className="sub">因接入方限流或鉴权被拒的请求</div></div>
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
                role,
                startEdit,
                (c) => { mockSetCallerEnabled(c.callerId, !c.enabled); setVersion((v) => v + 1); },
                (c) => { setOneTimeKey(mockRotateKey(c.callerId)); setVersion((v) => v + 1); navigate('callers', 'request'); },
                (c, keyId) => { mockRevokeKey(c.callerId, keyId); setVersion((v) => v + 1); },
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
              当前角色为 ops（只读）：创建、编辑、轮换与吊销操作已禁用。服务端权限始终是权威，此处仅为展示层优化。
            </div>
          )}
          <div className="grid g2even" style={{ marginTop: 12 }}>
            <div className="card">
              <h3>{editingId ? `编辑接入方 · ${editingId}` : '登记接入方'}</h3>
              <div className="fieldrow">
                <label htmlFor="f-callerId">caller_id</label>
                <input id="f-callerId" value={form.callerId} disabled={!!editingId || !canWrite}
                  onChange={(e) => setForm({ ...form, callerId: e.target.value })} placeholder="caller-xxx" />
              </div>
              <div className="fieldrow">
                <label htmlFor="f-instance">实例名称与地址</label>
                <input id="f-instance" value={form.instanceName ? `${form.instanceName} · ${form.instanceUrl}` : ''}
                  disabled={!canWrite}
                  onChange={(e) => {
                    const [name, url] = e.target.value.split(' · ');
                    setForm({ ...form, instanceName: name ?? '', instanceUrl: url ?? '' });
                  }}
                  placeholder="名称 · https://newapi-xxx.corp.example" />
              </div>
              <div className="fieldrow">
                <label>允许通道</label>
                <span
                  role="button"
                  tabIndex={0}
                  className={`chip clickable${form.channels.ch2 ? ' on' : ''}`}
                  onClick={() => canWrite && setForm({ ...form, channels: { ...form.channels, ch2: !form.channels.ch2 } })}
                  onKeyDown={(e) => e.key === 'Enter' && canWrite && setForm({ ...form, channels: { ...form.channels, ch2: !form.channels.ch2 } })}
                >
                  通道二 agy-gemini-*
                </span>{' '}
                <span
                  role="button"
                  tabIndex={0}
                  className={`chip clickable${form.channels.ch1 ? ' on' : ''}`}
                  onClick={() => canWrite && setForm({ ...form, channels: { ...form.channels, ch1: !form.channels.ch1 } })}
                  onKeyDown={(e) => e.key === 'Enter' && canWrite && setForm({ ...form, channels: { ...form.channels, ch1: !form.channels.ch1 } })}
                >
                  通道一 ge-assistant-*
                </span>
              </div>
              <div className="fieldrow">
                <label htmlFor="f-rpm">RPM 上限</label>
                <input id="f-rpm" value={form.rpm} disabled={!canWrite} onChange={(e) => setForm({ ...form, rpm: e.target.value })} />
              </div>
              <div className="fieldrow">
                <label htmlFor="f-conc">并发回合上限</label>
                <input id="f-conc" value={form.concurrency} disabled={!canWrite} onChange={(e) => setForm({ ...form, concurrency: e.target.value })} />
              </div>
              <div className="fieldrow">
                <label htmlFor="f-ip">来源 IP / 网段（可选）</label>
                <input id="f-ip" value={form.ipAllowlist} disabled={!canWrite}
                  onChange={(e) => setForm({ ...form, ipAllowlist: e.target.value })} placeholder="10.20.0.0/16，留空表示不限制" />
              </div>
              {formError && <div className="critbox" style={{ marginTop: 8 }}>{formError}</div>}
              <div style={{ marginTop: 10 }}>
                <button type="button" className="btn pri" disabled={!canWrite} onClick={submitForm}>
                  {editingId ? '保存编辑' : '生成 APIKey'}
                </button>{' '}
                {editingId && (
                  <button type="button" className="btn" onClick={() => { setEditingId(null); setForm(EMPTY_FORM); }}>取消编辑</button>
                )}
                <span className="note" style={{ marginLeft: 8 }}>创建后可继续编辑授权与限额</span>
              </div>
              {oneTimeKey && <OneTimeKeyArea plaintext={oneTimeKey} onClose={() => setOneTimeKey(null)} />}
            </div>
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
          <div className="card" style={{ marginTop: 14 }}>
            <h3>密钥与审计记录</h3>
            <PaginatedTable columns={auditColumns} rows={auditRows} getRowKey={(r) => r.callerId + r.key.keyId} ariaLabel="密钥审计分页" />
          </div>
        </div>
      )}

      {current === 'onboard' && <OnboardDoc />}
    </>
  );
}

/** New API 接入说明（静态文档）。错误语义使用 contracts 错误码目录。 */
function OnboardDoc() {
  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        New API 接入说明 <span className="ref">员工侧配置不变，这里是网关管理员的渠道配置</span>
      </h2>
      <div className="grid g3">
        <div className="card">
          <h3>1 · 登记接入方</h3>
          在「创建与轮换 APIKey」创建 <span className="mono">caller_id</span> 与 APIKey，勾选允许模型，设置 RPM、并发和可选 IP 白名单。
        </div>
        <div className="card">
          <h3>2 · 配置两个渠道</h3>
          在 New API 分别添加 <span className="mono">ge-assistant-*</span> 与 <span className="mono">agy-gemini-*</span> 渠道，
          Base URL 指向对应上游，密钥填本项目签发的 APIKey。
        </div>
        <div className="card">
          <h3>3 · 验证与关联</h3>
          用 New API 的测试功能发一次请求。确认本项目请求监控出现同一调用，并检查响应头{' '}
          <span className="mono">X-Oneapi-Request-Id</span> 是否写入 New API 的 <span className="mono">upstream_request_id</span>。
        </div>
      </div>

      <h2>渠道配置</h2>
      <pre>{`# 通道二上游（OpenAI 兼容）
Base URL: https://seat-router.corp.example/v1
模型: agy-gemini-4-carbon, agy-gemini-4-hydrogen, agy-gemini-4-neon
密钥: sk-seat-本项目签发的 APIKey

# 通道一上游（OpenAI 兼容）
Base URL: https://assistant-adapter.corp.example/v1
模型: ge-assistant-carbon, ge-assistant-hydrogen
密钥: sk-seat-同一个或另一个接入方 APIKey`}</pre>

      <h2>上游调用示例</h2>
      <pre>{`curl https://seat-router.corp.example/v1/chat/completions \\
  -H "Authorization: Bearer $SEAT_UPSTREAM_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"agy-gemini-4-carbon","messages":[{"role":"user","content":"hello"}]}'

# $SEAT_UPSTREAM_KEY 是 New API 接入方密钥，不是员工的 New API 令牌。`}</pre>

      <h2>错误与关联约定</h2>
      <div className="card kv">
        <dl>
          <dt>401</dt>
          <dd>
            <span className="mono">caller_api_key_required / caller_api_key_invalid</span>：APIKey 未携带、无效或已吊销。
          </dd>
          <dt>403</dt>
          <dd>
            <span className="mono">caller_disabled</span> 接入方被停用；<span className="mono">model_not_allowed</span>{' '}
            该 caller 未获得这个模型的授权；<span className="mono">source_ip_not_allowed</span> 来源不在白名单网段。
          </dd>
          <dt>429</dt>
          <dd>
            先看 <span className="mono">Retry-After</span>。<span className="mono">caller_rpm_limit_exceeded</span> 与{' '}
            <span className="mono">caller_concurrency_limit_exceeded</span> 是接入方限额，坐席侧限速由请求监控区分。
          </dd>
          <dt>请求关联</dt>
          <dd>
            本项目为逻辑请求生成关联 ID，并通过上游响应头 <span className="mono">X-Oneapi-Request-Id</span> 回传。
            New API 将它存为 <span className="mono">upstream_request_id</span>，可在 New API 日志中反查员工请求。
          </dd>
          <dt>内部尝试</dt>
          <dd>
            一次逻辑请求可能换过多个坐席。每次尝试有独立 <span className="mono">attempt_id</span>，全部挂在同一个关联 ID 下。
          </dd>
          <dt>员工侧能力归属</dt>
          <dd>员工注册、令牌、额度、模型价格、扣费、账单、员工用量与日志都在 New API。本页不提供这些功能。</dd>
        </dl>
      </div>
    </div>
  );
}
