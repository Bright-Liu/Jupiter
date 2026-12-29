// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册；requests:attempts 数据集见 data.ts 尾部）
import "./data.js";
import { useState, type ReactNode } from 'react';

import {
  AdminTokenPrompt,
  formatLocalClock,
  loadRequestAttempts,
  useAdminSession,
  useDataset,
  type AttemptRow,
  type AttemptStatus,
  type AttemptsQuery,
  type DatasetState,
} from '../../api/index.js';
import { PaginatedTable, type Column, type PageSize } from '../../pagination/index.js';

/**
 * 请求监控页（add-console-ledger-live task 8）：一次上游尝试一行，取数走
 * requests:attempts 数据集——live 走 /ledger/v1/attempts，mock 走 data.ts
 * 注册的 fixtures 模拟器，页面不区分数据源。状态筛选与关联 ID 下钻都交给
 * 服务端过滤，分页用服务端 total；「刷新」重发当前查询。
 */

/**
 * 时间单元格（task 3.3）：浏览器本地时区时钟，悬停 title 保留原始 ISO
 * （即原始 UTC 时刻）供核对。不再做 iso.slice 的 UTC 切片。
 */
function timeCell(iso: string): ReactNode {
  return (
    <span className="mono" title={iso}>
      {formatLocalClock(iso)}
    </span>
  );
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 9)}…` : id;
}

/** 尝试行的时间归属，与台账服务端一致：coalesce(finished_at, started_at, received_at)。 */
function effectiveTime(row: AttemptRow): string {
  return row.finishedAt ?? row.startedAt ?? row.receivedAt;
}

/** 结果徽标：三态枚举直接映射，started 行不依赖 finished_at 等可空列。 */
const STATUS_BADGES: Record<AttemptStatus, { label: string; tone: string }> = {
  started: { label: '进行中', tone: 'b-busy' },
  success: { label: '成功', tone: 'b-warm' },
  failed: { label: '失败', tone: 'b-frozen' },
};

function statusBadge(row: AttemptRow): ReactNode {
  const badge = STATUS_BADGES[row.status];
  return <span className={`badge ${badge.tone}`}>{badge.label}</span>;
}

/**
 * 失败分类的处理动作说明：429 分配额类与限速类、上游 5xx 不换身份、
 * 白名单 403 不算健康问题。台账 error_class 对 429/403 只记数字码
 * （语义分型在路由侧派单理由里），数字码按限速类与白名单类的动作提示。
 */
function actionNote(errorClass: string | null): string | null {
  if (errorClass === null) return null;
  if (errorClass === 'RESOURCE_EXHAUSTED') return '→ 判用完 C，该身份进冷却中';
  if (errorClass === 'RATE_LIMIT_EXCEEDED' || errorClass === '429') return '→ 限速类，不判用完，身份留槽位计数';
  if (errorClass === 'upstream_5xx' || errorClass === '503') return '→ Google 侧故障，换身份无效，直接重试';
  if (errorClass === 'model_not_allowed' || errorClass === '403') return '→ 白名单类 403，不算健康问题，身份不冷却';
  return null;
}

function failureCell(row: AttemptRow): ReactNode {
  if (row.errorClass === null) return <span className="mono">—</span>;
  const note = actionNote(row.errorClass);
  return (
    <span className="req">
      <span className="mono">{row.errorClass}</span>
      {note && <span className="att">{note}</span>}
    </span>
  );
}

/** 状态筛选：all|success|failed|started 四档 chip，不带计数（计数随服务端过滤变化）。 */
type StatusFilter = 'all' | AttemptStatus;

const STATUS_CHIPS: readonly (readonly [StatusFilter, string])[] = [
  ['all', '全部'],
  ['success', '成功'],
  ['failed', '失败'],
  ['started', '进行中'],
];

/**
 * 数据集渲染闸门：loading/error 态。401 时传输层已清凭证，这里渲染凭证
 * 输入组件，提示优先用会话里台账文案表的拒绝原因；其余失败按台账文案表
 * 的原因呈现，不渲染半截数据。
 */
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

/** 可点筛选 chip（与台账页同一形态）。 */
function FilterChip({ label, on, onSelect }: { label: string; on: boolean; onSelect: () => void }) {
  return (
    <span
      role="button"
      tabIndex={0}
      className={`chip clickable${on ? ' on' : ''}`}
      onClick={onSelect}
      onKeyDown={(e) => e.key === 'Enter' && onSelect()}
    >
      {label}
    </span>
  );
}

/** 请求监控页：请求级明细 + 关联 ID 下钻。 */
export function RequestsPage() {
  const session = useAdminSession();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [drillCorrelationId, setDrillCorrelationId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(20);
  const [reloadKey, setReloadKey] = useState(0);

  const query: AttemptsQuery = {
    page,
    pageSize,
    ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
    ...(drillCorrelationId !== null ? { correlationId: drillCorrelationId } : {}),
  };
  const state = useDataset((signal) => loadRequestAttempts(query, signal), [
    page,
    pageSize,
    statusFilter,
    drillCorrelationId,
    reloadKey,
    session.credentialVersion,
  ]);

  /** 筛选变化回到第一页：受控分页不自动重置，页面自行收敛。 */
  const applyStatus = (key: StatusFilter) => {
    if (key !== statusFilter) {
      setStatusFilter(key);
      setPage(1);
    }
  };
  const drill = (correlationId: string) => {
    if (correlationId !== drillCorrelationId) {
      setDrillCorrelationId(correlationId);
      setPage(1);
    }
  };
  const clearDrill = () => {
    setDrillCorrelationId(null);
    setPage(1);
  };

  const columns: Column<AttemptRow>[] = [
    { key: 'time', header: '时间', render: (r) => timeCell(effectiveTime(r)) },
    {
      key: 'corr',
      header: '关联 ID',
      render: (r) => (
        <button
          type="button"
          className="btn sm"
          aria-label={`下钻 ${r.correlationId}`}
          onClick={() => drill(r.correlationId)}
        >
          <span className="mono">{shortId(r.correlationId)}</span>
        </button>
      ),
    },
    { key: 'caller', header: '接入方', render: (r) => <span className="mono">{r.callerId}</span> },
    { key: 'model', header: '模型', render: (r) => <span className="mono">{r.model}</span> },
    { key: 'identity', header: '身份', render: (r) => <span className="mono">{r.identityId}</span> },
    { key: 'no', header: '尝试号', render: (r) => <span className="mono">{r.attemptNo}</span> },
    { key: 'result', header: '结果', render: statusBadge },
    { key: 'failure', header: '失败分类', render: failureCell },
    {
      key: 'firstChunk',
      header: '首分片',
      render: (r) => <span className="mono">{r.firstChunkMs != null ? `${(r.firstChunkMs / 1000).toFixed(1)}s` : '—'}</span>,
    },
    {
      key: 'total',
      header: '总耗时',
      render: (r) => (
        <span className="mono" title={r.totalMs != null ? `${r.totalMs} ms` : undefined}>
          {r.totalMs != null ? `${(r.totalMs / 1000).toFixed(1)}s` : '—'}
        </span>
      ),
    },
  ];

  return (
    <>
      <h2 style={{ marginTop: 0 }}>
        请求级明细 <span className="ref">台账记回合级合计，本页记每次尝试 · 借鉴 ccLoad Logs 与 Draculabo traffic</span>
      </h2>
      <div className="toolbar">
        {STATUS_CHIPS.map(([key, label]) => (
          <FilterChip key={key} label={label} on={statusFilter === key} onSelect={() => applyStatus(key)} />
        ))}
        <span className="sp" />
        <button type="button" className="btn" onClick={() => setReloadKey((k) => k + 1)}>
          刷新
        </button>
      </div>
      <div className="card">
        <DatasetView state={state}>
          {(d) => (
            <PaginatedTable
              columns={columns}
              rows={d.items}
              getRowKey={(r) => r.attemptId}
              server={{
                page,
                pageSize,
                total: d.total,
                onPageChange: setPage,
                onPageSizeChange: (size) => {
                  // 受控分页不重置调用方状态：改页长时页面自行回到第一页
                  setPageSize(size);
                  setPage(1);
                },
              }}
              ariaLabel="请求明细分页"
            />
          )}
        </DatasetView>
        <div className="note">
          每行是一次上游尝试，同一关联 ID 的多次尝试按服务端排序展示。<b>失败分类</b>决定动作：
          配额类 429 判用完、限速类 429 走冷却、上游 5xx 不换身份、白名单 403 不算健康问题。
          点击关联 ID 在下方查看该请求的尝试汇总。
        </div>
      </div>

      <h2>
        请求详情 <span className="ref">点击关联 ID 下钻 · 载荷脱敏</span>
      </h2>
      {drillCorrelationId !== null && (
        <DatasetView state={state}>
          {(d) => {
            // 尝试按 attempt_no 升序排：最后一行是该请求的最终落点
            const ordered = [...d.items].sort((a, b) => a.attemptNo - b.attemptNo);
            const last = ordered[ordered.length - 1];
            return (
              <div className="card">
                <h3 className="mono">
                  {shortId(drillCorrelationId)} · {d.total} 次尝试{' '}
                  <button type="button" className="btn sm" onClick={clearDrill}>
                    取消下钻
                  </button>
                </h3>
                <dl className="kv">
                  <dt>尝试数</dt>
                  <dd className="mono">
                    {d.total}（换号 {d.items.filter((r) => r.switchedIdentity).length} 次）
                  </dd>
                  <dt>最终结果</dt>
                  <dd>{last ? statusBadge(last) : '—'}</dd>
                  <dt>涉及身份</dt>
                  <dd className="mono">{ordered.map((r) => r.identityId).join(' → ')}</dd>
                  <dt>打分与候选明细</dt>
                  <dd>由调度 change（add-seat-pool-scheduling）提供派单理由后接线。</dd>
                </dl>
              </div>
            );
          }}
        </DatasetView>
      )}
    </>
  );
}
