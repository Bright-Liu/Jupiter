// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { useMemo, useState } from 'react';

import type { LedgerEvent } from '@jupiter/contracts';

import { NotReadyPlaceholder, usePageData, type RequestsPageData } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

/** 结果分类：与原型状态 chips 对齐。 */
type StatusClass = '2xx' | '429' | '403' | '5xx' | 'timeout' | 'other';

function classify(e: LedgerEvent): StatusClass {
  if (e.result.status === 'success') return '2xx';
  const ec = e.result.error_class ?? '';
  if (/timeout/i.test(ec)) return 'timeout';
  if (/RATE_LIMIT|RESOURCE_EXHAUSTED|429/i.test(ec)) return '429';
  if (/403|TOS|NOT_ALLOWED|BANNED|FORBIDDEN/i.test(ec)) return '403';
  if (/5XX|UNAVAILABLE|INTERNAL/i.test(ec)) return '5xx';
  return 'other';
}

const CLASS_BADGE: Record<StatusClass, string> = {
  '2xx': 'b-warm',
  '429': 'b-cool',
  '403': 'b-cool',
  '5xx': 'b-cold',
  timeout: 'b-cold',
  other: 'b-cold',
};

function statusBadge(e: LedgerEvent) {
  const c = classify(e);
  const label =
    c === '2xx'
      ? '200'
      : e.result.error_class === 'RATE_LIMIT_EXCEEDED'
        ? '429 限速'
        : e.result.error_class === 'RESOURCE_EXHAUSTED'
          ? '429 配额'
          : e.result.error_class === 'model_not_allowed'
            ? '403 白名单'
            : e.result.error_class === 'upstream_5xx'
              ? '503'
              : (e.result.error_class ?? '失败');
  return <span className={`badge ${CLASS_BADGE[c]}`}>{label}</span>;
}

/** 失败分类说明（决定动作）。 */
function failureNote(e: LedgerEvent): string | null {
  const ec = e.result.error_class;
  if (!ec) return null;
  if (ec === 'RESOURCE_EXHAUSTED') return '→ 判用完 C，该身份进冷却中';
  if (ec === 'RATE_LIMIT_EXCEEDED') return '→ 限速类，不判用完，身份留槽位计数';
  if (ec === 'upstream_5xx') return '→ Google 侧故障，换身份无效，直接重试';
  if (ec === 'model_not_allowed') return '→ 不算健康问题，身份不冷却';
  return null;
}

/** 响应片段（脱敏）：从台账 result 字段派生，不存储、不回显原始载荷。 */
function snippet(e: LedgerEvent): string {
  if (e.result.status === 'success') {
    const fc = e.result.first_chunk_ms;
    const usage =
      e.channel === 'channel2' ? `usage{prompt ${e.usage.prompt_tokens.toLocaleString()} …}` : '1 次查询完成';
    return `首分片 ${fc != null ? `${(fc / 1000).toFixed(1)}s` : '—'} · ${usage}`;
  }
  const c = classify(e);
  const code = c === '429' ? 429 : c === '403' ? 403 : c === '5xx' ? 503 : 500;
  return `{"error":{"code":${code},"status":"${(e.result.error_class ?? 'ERROR').toUpperCase()}"…}}`;
}

/** 一次逻辑请求 = 同一关联 ID 下的全部尝试。 */
interface AttemptGroup {
  correlationId: string;
  callerId: string;
  model: string;
  attempts: LedgerEvent[];
  lastAt: string;
}

function groupAttempts(events: LedgerEvent[]): AttemptGroup[] {
  const map = new Map<string, AttemptGroup>();
  for (const e of events) {
    const g = map.get(e.correlation.correlation_id) ?? {
      correlationId: e.correlation.correlation_id,
      callerId: e.correlation.caller_id,
      model: e.correlation.model,
      attempts: [],
      lastAt: e.time.finished_at,
    };
    g.attempts.push(e);
    if (e.time.finished_at > g.lastAt) g.lastAt = e.time.finished_at;
    map.set(e.correlation.correlation_id, g);
  }
  return [...map.values()]
    .map((g) => ({ ...g, attempts: [...g.attempts].sort((a, b) => a.result.attempt_no - b.result.attempt_no) }))
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 9)}…` : id;
}

function fmtClock(iso: string): string {
  return iso.slice(11, 19);
}

/** 请求监控页：请求级明细 + 详情下钻（载荷脱敏展示）。 */
export function RequestsPage() {
  const result = usePageData<RequestsPageData>('requests');
  const [statusFilter, setStatusFilter] = useState<'all' | StatusClass>('all');
  const [selected, setSelected] = useState<string | null>(null);

  const groups = useMemo(() => {
    if (result.status !== 'ready') return [];
    return groupAttempts(result.data.attempts);
  }, [result]);

  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="请求监控" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }

  const d = result.data;
  const counts = {
    all: d.attempts.length,
    '2xx': d.attempts.filter((e) => classify(e) === '2xx').length,
    '429': d.attempts.filter((e) => classify(e) === '429').length,
    '403': d.attempts.filter((e) => classify(e) === '403').length,
    '5xx': d.attempts.filter((e) => classify(e) === '5xx').length,
    timeout: d.attempts.filter((e) => classify(e) === 'timeout').length,
  };

  const filteredGroups = groups.filter((g) => {
    if (statusFilter === 'all') return true;
    return g.attempts.some((e) => classify(e) === statusFilter);
  });

  const current = selected ?? filteredGroups[0]?.correlationId ?? null;
  const detail = filteredGroups.find((g) => g.correlationId === current) ?? filteredGroups[0] ?? null;
  const lastAttempt = detail ? detail.attempts[detail.attempts.length - 1] : null;

  return (
    <>
      <h2 style={{ marginTop: 0 }}>
        请求级明细 <span className="ref">台账记回合级合计，本页记每次尝试 · 借鉴 ccLoad Logs 与 Draculabo traffic</span>
      </h2>
      <div className="toolbar">
        {([
          ['all', `全部状态 ${counts.all}`],
          ['2xx', `2xx ${counts['2xx']}`],
          ['429', `429 ${counts['429']}`],
          ['403', `403 ${counts['403']}`],
          ['5xx', `5xx ${counts['5xx']}`],
          ['timeout', `超时 ${counts.timeout}`],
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
        <span className="sp" />
        <span className="pos" style={{ background: '#10b981' }} />
        <span className="note" style={{ margin: 0 }}>实时流</span>
      </div>
      <div className="card">
        <PaginatedTable
          columns={attemptColumns(setSelected)}
          rows={filteredGroups}
          getRowKey={(g) => g.correlationId}
          filterKey={statusFilter}
          ariaLabel="请求明细分页"
        />
        <div className="note">
          <b>尝试链</b>展示一次请求在身份间的流转，是排障 429 与 403 的主视图。<b>失败分类</b>决定动作：
          配额类 429 判用完、限速类 429 走冷却、上游 5xx 不换身份、白名单 403 不算健康问题。
          点击关联 ID 在下方查看详情。
        </div>
      </div>

      <h2>
        请求详情 <span className="ref">点击请求 ID 下钻 · 载荷脱敏</span>
      </h2>
      {detail && lastAttempt && (
        <div className="grid g2even">
          <div className="card">
            <h3 className="mono">
              {shortId(detail.correlationId)} · {detail.attempts.length} 次尝试
            </h3>
            <PaginatedTable
              columns={attemptDetailColumns}
              rows={detail.attempts}
              getRowKey={(a) => `att-${a.result.attempt_no}`}
              ariaLabel="尝试详情分页"
            />
          </div>
          <div className="card">
            <h3>本次请求的调度轨迹</h3>
            <dl className="kv">
              <dt>尝试数</dt>
              <dd className="mono">{detail.attempts.length}（换号 {detail.attempts.filter((a) => a.result.switched_identity).length} 次）</dd>
              <dt>最终结果</dt>
              <dd>{lastAttempt.result.status === 'success' ? <span className="badge b-warm">成功</span> : <span className="badge b-frozen">失败 · {lastAttempt.result.error_class}</span>}</dd>
              <dt>涉及身份</dt>
              <dd className="mono">{detail.attempts.map((a) => (a.channel === 'channel1' ? '通道一·用户身份池' : a.seat.identity_id)).join(' → ')}</dd>
              <dt>打分与候选明细</dt>
              <dd>由调度 change（add-seat-pool-scheduling）提供派单理由后接线。</dd>
            </dl>
          </div>
        </div>
      )}
    </>
  );
}

const attemptDetailColumns: Column<LedgerEvent>[] = [
  { key: 'no', header: '#', render: (a) => a.result.attempt_no },
  { key: 'identity', header: '身份', render: (a) => <span className="mono">{a.channel === 'channel1' ? '通道一·用户身份池' : a.seat.identity_id}</span> },
  { key: 'start', header: '开始', render: (a) => <span className="mono">{a.time.started_at ? fmtClock(a.time.started_at) : '—'}</span> },
  { key: 'end', header: '结束', render: (a) => <span className="mono">{fmtClock(a.time.finished_at)}</span> },
  { key: 'result', header: '结果', render: statusBadge },
  { key: 'snippet', header: '响应片段（脱敏）', render: (a) => <span className="mono">{snippet(a)}</span> },
];

const attemptColumns = (onSelect: (id: string) => void): Column<AttemptGroup>[] => [
  { key: 'time', header: '时间', render: (g) => <span className="mono">{fmtClock(g.lastAt)}</span> },
  {
    key: 'corr',
    header: '关联 ID',
    render: (g) => (
      <button type="button" className="btn sm" onClick={() => onSelect(g.correlationId)}>
        <span className="mono">{shortId(g.correlationId)}</span>
      </button>
    ),
  },
  { key: 'caller', header: '接入方', render: (g) => <span className="mono">{g.callerId}</span> },
  { key: 'model', header: '模型', render: (g) => <span className="mono">{g.model.replace('agy-gemini-4-', '').replace('ge-assistant-', 'assistant-')}</span> },
  {
    key: 'chain',
    header: '尝试链',
    render: (g) => (
      <span className="req">
        {g.attempts.map((a, i) => (
          <span key={a.result.attempt_no}>
            {i > 0 && ' → '}
            <span className="mono">{a.channel === 'channel1' ? '通道一·用户身份池' : a.seat.identity_id}</span>{' '}
            {statusBadge(a)}
          </span>
        ))}
      </span>
    ),
  },
  {
    key: 'result',
    header: '结果',
    render: (g) => {
      const last = g.attempts[g.attempts.length - 1];
      const switched = g.attempts.some((a) => a.result.switched_identity);
      if (last.result.status === 'success' && switched) return <span className="badge b-warm">成功 · 已换身份</span>;
      if (last.result.status === 'success') return <span className="badge b-warm">成功</span>;
      return <span className="badge b-frozen">失败{switched ? ' · 已换身份' : ' · 未换身份'}</span>;
    },
  },
  {
    key: 'failure',
    header: '失败分类',
    render: (g) => {
      const failed = g.attempts.find((a) => a.result.error_class);
      if (!failed) return <span className="mono">—</span>;
      return (
        <span className="req">
          <span className="mono">{failed.result.error_class}</span>
          {failureNote(failed) && <span className="att">{failureNote(failed)}</span>}
        </span>
      );
    },
  },
  {
    key: 'firstChunk',
    header: '首分片',
    render: (g) => {
      const ok = g.attempts.find((a) => a.result.first_chunk_ms != null);
      return <span className="mono">{ok?.result.first_chunk_ms != null ? `${(ok.result.first_chunk_ms / 1000).toFixed(1)}s` : '—'}</span>;
    },
  },
  {
    key: 'total',
    header: '总耗时',
    render: (g) => {
      const last = g.attempts[g.attempts.length - 1];
      return <span className="mono">{last.result.total_ms != null ? `${Math.round(last.result.total_ms / 1000)}s` : '—'}</span>;
    },
  },
];
