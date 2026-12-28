// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { useState, type ReactNode } from 'react';

import {
  AdminTokenPrompt,
  describeAdminError,
  formatLocalDateTime,
  loadPolicyEvents,
  loadPolicyRecord,
  useAdminSession,
  useDataset,
  type DatasetState,
  type PolicyRecord,
  type SchedulingEventRow,
} from '../../api/index.js';
import { patchSchedulingPolicy } from '../../api/live-scheduling.js';
import { PaginatedTable, type Column, type PageSize } from '../../pagination/index.js';
import {
  CHANNEL1_PARAMS,
  COOLDOWN_RULES,
  E3_DECISIONS,
  RATE429_ROWS,
  RESIDENT_PARAMS,
  ROTATION_PARAMS,
  SIGNALS,
  UNIFIED_PARAMS,
  type KvRow,
} from './policyReference.js';

/**
 * 调度策略页（complete-console-operations task 2.3.1-2.3.5）。
 *
 * 数据分两类，页面不出现数据源分支：
 * - 服务端数据：当前策略卡接 policy:record 数据集（GET/PATCH /admin/v1/scheduling/policy），
 *   派单理由表接 policy:events 数据集（GET /admin/v1/scheduling/events，服务端分页）；
 * - 固定参照内容：轮换/常驻参数、三叠加判据、两类 429、冷却规则、E3 决策全部来自
 *   policyReference.ts 页内常量（方法论文案），mock 与 live 渲染同一份，不作为
 *   policy_data 的字段投影。
 */

const CARD_TONES = { warn: '#fffbeb|#fde68a|#92400e', ok: '#f0fdf4|#bbf7d0|#166534', bad: '#fef2f2|#fecaca|#991b1b' } as const;

/**
 * 派单事件 kind 候选（design 4.3）：真实词汇需联调确认，服务端 kind 是开放
 * 词汇表，因此请求不带 kind，取回后在投影层过滤本常量；联调定稿后改为带
 * kind 的服务端过滤。
 */
const DISPATCH_EVENT_KIND = 'dispatch_finished';

/** 打分键的中文标签；未登记键原样展示（details 形状以联调为准）。 */
const SCORE_LABELS: Record<string, string> = {
  alreadyActive: '已在岗',
  headroom: '余量',
  concurrency: '并发',
  weekWindowReset: '周窗口将重置',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 数据集渲染闸门：loading/error 态。401 时传输层已清凭证，渲染凭证输入。 */
function DatasetView<T>({ state, children }: { state: DatasetState<T>; children: (data: T) => ReactNode }) {
  const session = useAdminSession();
  if (state.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  if (state.status === 'error') {
    if (state.cause === 'auth') {
      return <AdminTokenPrompt reason={session.rejection ?? state.reason} />;
    }
    return <div className="critbox" role="alert">{state.reason}</div>;
  }
  return <>{children(state.data)}</>;
}

function kvTable(rows: readonly KvRow[]) {
  return (
    <table>
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <td>{k}</td>
            <td>{v}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---------- 当前策略卡（GET/PATCH /admin/v1/scheduling/policy） ----------

/** 已知键对象的一层只读视图：标量直显，嵌套值折叠为 JSON 文本；非对象入参（类型守卫兜底）不渲染。 */
function knownKeyTable(data: unknown) {
  if (!isRecord(data)) return null;
  return (
    <table>
      <tbody>
        {Object.entries(data).map(([k, v]) => (
          <tr key={k}>
            <td>{k}</td>
            <td className="mono">{isRecord(v) || Array.isArray(v) ? JSON.stringify(v) : String(v)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** policy_data 的已消费键：classification/dispatch 存在且是 JSON 对象才结构化。 */
function knownKeysOf(record: PolicyRecord): string[] {
  return ['classification', 'dispatch'].filter((key) => isRecord(record.policyData[key]));
}

/** policy_data 中不进结构化视图的其余键（进只读 JSON 区）。 */
function otherKeysOf(record: PolicyRecord): string[] {
  const known = knownKeysOf(record);
  return Object.keys(record.policyData).filter((key) => !known.includes(key));
}

/**
 * policyData 编辑器（task 2.3.2）：整对象 JSON 编辑，非空 JSON 对象校验在
 * 前端拦截（解析失败/空对象就地提示，不发请求）；保存发 PATCH，请求中按钮
 * disabled 防连点。record 为 null 时也可编辑（服务端尚未写入策略，首次写入）。
 * 错误统一经 onError 上抛到卡片层展示——保存途中会话可能被 403 降级导致
 * 编辑器卸载，错误提示不能随之消失。
 */
function PolicyEditor({ current, onSaved, onError, onClose }: {
  current: PolicyRecord | null;
  onSaved: (saved: PolicyRecord) => void;
  onError: (message: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(() => JSON.stringify(current === null ? {} : current.policyData, null, 2));
  const [saving, setSaving] = useState(false);

  const save = () => {
    if (saving) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch {
      onError('policyData 不是合法 JSON，请修正后再保存');
      return;
    }
    if (!isRecord(parsed) || Object.keys(parsed).length === 0) {
      onError('policyData 必须是非空的 JSON 对象');
      return;
    }
    setSaving(true);
    patchSchedulingPolicy(parsed).then(
      (saved) => onSaved(saved),
      (err: unknown) => {
        setSaving(false);
        onError(describeAdminError(err));
      },
    );
  };

  return (
    <div style={{ marginTop: 10 }}>
      <label htmlFor="policy-data-editor">
        {current === null
          ? 'policyData（JSON 对象，写入服务端初始策略）'
          : `policyData（JSON 对象，保存后整体替换服务端策略，当前 version ${current.version}）`}
      </label>
      <textarea
        id="policy-data-editor"
        className="mono"
        style={{ width: '100%', minHeight: 180 }}
        spellCheck={false}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <div className="toolbar" style={{ marginTop: 6 }}>
        <button type="button" className="btn pri" onClick={save} disabled={saving}>
          {saving ? '保存中…' : '保存'}
        </button>
        <button type="button" className="btn" onClick={onClose} disabled={saving}>取消</button>
      </div>
    </div>
  );
}

/** 当前策略卡：服务端策略记录（policy=null 空态）+ admin 编辑入口。 */
function CurrentPolicyCard() {
  const session = useAdminSession();
  const canEdit = session.role === 'admin';
  const [record, setRecord] = useState<PolicyRecord | null>(null);
  const [editing, setEditing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const state = useDataset((signal) => loadPolicyRecord(signal), [session.credentialVersion]);
  // 数据集就绪即同步到本地状态：渲染期同步（React「adjusting state」模式），
  // 就绪帧直接提交最终视图，避免「先渲染空态再跳记录」的中间帧。
  // 保存成功后用 PATCH 响应整体替换；下一次数据集重载（凭证变化）覆盖回服务端读取值。
  const [syncedState, setSyncedState] = useState<DatasetState<PolicyRecord | null> | null>(null);
  if (state.status === 'ready' && state !== syncedState) {
    setSyncedState(state);
    setRecord(state.data);
  }

  const openEditor = () => {
    setSaveError(null);
    setEditing(true);
  };

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>
        服务端策略记录 <span className="ref">GET/PATCH /admin/v1/scheduling/policy</span>
      </h3>
      <DatasetView state={state}>
        {() => (
          <>
            {record === null ? (
              <>
                <div className="note" data-testid="policy-empty">
                  服务端尚未写入策略（policy=null）。写入后这里展示 version、updated_by、updated_at 与 policy_data 内容。
                </div>
                {canEdit && !editing && (
                  <button type="button" className="btn" onClick={openEditor}>编辑 policyData</button>
                )}
              </>
            ) : (
              <>
                <div className="toolbar" style={{ marginBottom: 6 }}>
                  <span className="chip on">version {record.version}</span>
                  <span className="note" style={{ margin: 0 }}>
                    updated_by <span className="mono">{record.updatedBy}</span> · updated_at{' '}
                    <span className="mono" title={record.updatedAt}>{formatLocalDateTime(record.updatedAt)}</span>
                  </span>
                  <span className="sp" />
                  {canEdit && !editing && (
                    <button type="button" className="btn" onClick={openEditor}>编辑 policyData</button>
                  )}
                </div>
                {/* 已知键从 details 形状自判：classification/dispatch 存在才结构化，其余全部进 JSON 区 */}
                {knownKeysOf(record).length > 0 && (
                  <div className="grid g2even">
                    {knownKeysOf(record).map((key) => (
                      <div className="card" key={key}>
                        <h4 style={{ margin: '0 0 6px' }}>{key}（已消费键）</h4>
                        {knownKeyTable(record.policyData[key])}
                      </div>
                    ))}
                  </div>
                )}
                {otherKeysOf(record).length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <h4 style={{ margin: '0 0 6px' }}>其余键（只读 JSON）</h4>
                    <pre className="mono" style={{ whiteSpace: 'pre-wrap' }}>
                      {JSON.stringify(Object.fromEntries(otherKeysOf(record).map((k) => [k, record.policyData[k]])), null, 2)}
                    </pre>
                  </div>
                )}
              </>
            )}
            {editing && canEdit && (
              <PolicyEditor
                current={record}
                onSaved={(saved) => {
                  setRecord(saved);
                  setSaveError(null);
                  setEditing(false);
                }}
                onError={setSaveError}
                onClose={() => setEditing(false)}
              />
            )}
          </>
        )}
      </DatasetView>
      {saveError !== null && (
        <div className="critbox" role="alert" style={{ marginTop: 10 }}>{saveError}</div>
      )}
    </div>
  );
}

// ---------- 派单理由表（GET /admin/v1/scheduling/events，服务端分页） ----------

interface DispatchRow {
  eventId: number;
  time: string;
  timeIso: string;
  session: string;
  identity: string;
  score: string;
  rejected: string;
}

/** 打分对象 → 「标签 ±分」拼接；缺字段或形状不符显示「—」。 */
function scoreText(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length === 0) return '—';
  const parts: string[] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return '—';
    const sign = raw < 0 ? '−' : '+';
    parts.push(`${SCORE_LABELS[key] ?? key} ${sign}${Math.abs(raw)}`);
  }
  return parts.join(' · ');
}

/** 落选清单 → 「身份：原因」拼接；缺字段显示「—」。 */
function rejectedText(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '—';
  const parts: string[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.identityId !== 'string' || typeof item.reason !== 'string') return '—';
    parts.push(`${item.identityId}：${item.reason}`);
  }
  return parts.join(' · ');
}

/** 调度事件行 → 派单理由行（score/rejected 从 details 投影，缺字段「—」）。 */
function toDispatchRow(event: SchedulingEventRow): DispatchRow {
  return {
    eventId: event.eventId,
    timeIso: event.ts,
    time: formatLocalDateTime(event.ts),
    session: typeof event.details.session === 'string' ? event.details.session : '—',
    identity: event.identityId ?? '—',
    score: scoreText(event.details.score),
    rejected: rejectedText(event.details.rejected),
  };
}

const dispatchColumns: Column<DispatchRow>[] = [
  {
    key: 'time',
    header: '时间',
    cellClass: 'mono',
    render: (r) => <span className="mono" title={r.timeIso}>{r.time}</span>,
  },
  { key: 'session', header: '会话', cellClass: 'mono' },
  { key: 'identity', header: '选中身份', cellClass: 'mono' },
  { key: 'score', header: '打分明细' },
  { key: 'rejected', header: '落选原因（前 2）' },
];

/** 派单理由表：服务端分页；kind 词汇未定稿，取回后投影层过滤 dispatch_finished。 */
function DispatchReasonsBlock() {
  const session = useAdminSession();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(5);
  const state = useDataset(
    (signal) => loadPolicyEvents({ limit: pageSize, offset: (page - 1) * pageSize }, signal),
    [page, pageSize, session.credentialVersion],
  );
  return (
    <div className="card">
      <DatasetView state={state}>
        {(d) => {
          const rows = d.events.filter((e) => e.kind === DISPATCH_EVENT_KIND).map(toDispatchRow);
          return (
            <PaginatedTable
              columns={dispatchColumns}
              rows={rows}
              getRowKey={(r) => String(r.eventId)}
              emptyText={`事件流中没有 ${DISPATCH_EVENT_KIND} 派单事件`}
              server={{
                page,
                pageSize,
                total: d.total,
                onPageChange: setPage,
                onPageSizeChange: (size) => {
                  setPageSize(size);
                  setPage(1);
                },
              }}
              ariaLabel="派单理由分页"
            />
          );
        }}
      </DatasetView>
      <div className="note">
        派单 kind 词汇与 details 打分形状待联调核对：当前按原始事件流服务端分页，页内过滤{' '}
        <span className="mono">{DISPATCH_EVENT_KIND}</span> 后展示，分页计数为事件流总数。缺字段的列显示「—」。
      </div>
    </div>
  );
}

// ---------- 页面骨架 ----------

/** 调度策略页：当前策略卡、统一规划、三叠加判据、两类 429、冷却截止、试点结论、派单理由。 */
export function PolicyPage() {
  return (
    <>
      <h2>
        当前策略 <span className="ref">生产设计篇 §6.3 · ADR-008</span>
      </h2>
      <div className="card">
        <div className="toolbar" style={{ marginBottom: 6 }}>
          <div className="seg">
            <button type="button" className="active">轮换（试点）</button>
            <button type="button" disabled title="试点结论出来后启用">常驻</button>
          </div>
          <span className="chip on">生效中</span>
          <span className="sp" />
          <span className="note" style={{ margin: 0 }}>切换策略不改代码，只改打分函数与换票时机</span>
        </div>
        <div className="grid g2even">
          <div className="card" style={{ background: '#fffbeb', borderColor: '#fde68a' }}>
            <h3 style={{ color: '#b45309' }}>轮换策略 · 填充优先</h3>
            {kvTable(ROTATION_PARAMS)}
          </div>
          <div className="card" style={{ background: '#f9fafb' }}>
            <h3>
              常驻策略 · 均衡 <span className="badge b-cold">未启用</span>
            </h3>
            {kvTable(RESIDENT_PARAMS)}
          </div>
        </div>
      </div>
      <CurrentPolicyCard />

      <h2>
        通道一与两通道统一规划 <span className="ref">生产设计篇 §6.3 · ADR-010</span>
      </h2>
      <div className="card">
        <div className="grid g2even">
          <div className="card" style={{ background: '#f0fdfa', borderColor: '#99f6e4' }}>
            <h3 style={{ color: '#0f766e' }}>通道一 · 日池轮换</h3>
            {kvTable(CHANNEL1_PARAMS)}
          </div>
          <div className="card" style={{ background: '#eff6ff', borderColor: '#bfdbfe' }}>
            <h3 style={{ color: '#1d4ed8' }}>统一规划 · 共享储备与均衡出票</h3>
            {kvTable(UNIFIED_PARAMS)}
          </div>
        </div>
        <div className="note" style={{ marginTop: 10 }}>
          目的：坐席号充足时先用未使用的身份，防止少数身份被两本账同时打到上限、其余长期闲置。
          均衡指标（使用分布 P50/P90、近 7 天零使用身份数）见容量页与告警页。
        </div>
      </div>

      <h2>
        三叠加判据 <span className="ref">轮换策略下「什么时候换票」</span>
      </h2>
      <div className="card">
        <div className="grid g3">
          {SIGNALS.map((s) => {
            const [bg, border, color] = CARD_TONES[s.cardTone].split('|');
            return (
              <div className="card" key={s.key} style={{ background: bg, borderColor: border }}>
                <h3 style={{ color }}>
                  {s.title} <span className={`badge ${s.key === 'A' || s.key === 'C' ? 'b-frozen' : 'b-cd'}`}>{s.badge}</span>
                </h3>
                <dl className="kv">
                  {s.items.map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd className={k === '来源' ? 'mono' : undefined}>{v}</dd>
                    </div>
                  ))}
                </dl>
                <div className="warnbox" style={{ marginTop: 8 }}>
                  {s.action.split('→')[0]}→ <b>{s.action.split('→')[1]}</b>
                </div>
              </div>
            );
          })}
        </div>
        <div className="note" style={{ marginTop: 12 }}>
          <b>B 是预警不是判决。</b>自算预算只拦新会话，不杀在途回合。即使自算有偏差，也不会因估算错误浪费额度，
          最坏是提前一点停派，由 A 或 C 最终确认。
        </div>
      </div>

      <h2>两类 429 要分开</h2>
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>429 类型</th>
              <th>识别依据</th>
              <th>处理</th>
              <th>与三叠加的关系</th>
            </tr>
          </thead>
          <tbody>
            {RATE429_ROWS.map((r) => (
              <tr key={r.type}>
                <td><b>{r.type}</b></td>
                <td className="mono">{r.identify}</td>
                <td>{r.handling}</td>
                <td>{r.relation}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note">
          GE 坐席上两类 429 的实际响应形态待 E3 核实。识别依据来自 antigravity-account-switcher 的{' '}
          <span className="mono">failover.go:49-59</span>。
        </div>
      </div>

      <h2>冷却截止时间</h2>
      <div className="card kv">
        <dl>
          {COOLDOWN_RULES.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>

      <h2>
        试点结论决定推广策略 <span className="ref">E3 是前置条件</span>
      </h2>
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>E3 结论</th>
              <th>推广期策略</th>
              <th>当前页面信号</th>
            </tr>
          </thead>
          <tbody>
            {E3_DECISIONS.map((r, i) => (
              <tr key={r.conclusion}>
                <td>{r.conclusion}</td>
                <td><span className={`badge b-${r.strategyTone}`}>{r.strategy}</span></td>
                <td className={i === 1 ? 'mono' : undefined} style={i === 1 ? { color: '#b91c1c' } : undefined}>
                  {r.signal}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="critbox" style={{ marginTop: 10 }}>
          <b>两个 E3 前置条件</b>：(c) 重置窗口按谁算，决定轮换是否成立。(b) <span className="mono">agy -p /usage</span>{' '}
          在 GE 坐席上是否可用，决定信号 A 能否作主判据。开源的配额查询实现全部锚定消费级端点，GE 坐席没有实测样本。
        </div>
      </div>

      <h2>
        派单理由 <span className="ref">借鉴 lbjlaq「木桶短板」推荐 · 让调度可解释</span>
      </h2>
      <DispatchReasonsBlock />
    </>
  );
}
