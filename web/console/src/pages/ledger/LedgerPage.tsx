// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册；分页数据集见 data.ts 尾部）
import "./data.js";
import { useState, type ReactNode } from 'react';

import {
  AdminTokenPrompt,
  MissingDataSource,
  loadAttempts,
  loadIdentityUsage,
  loadModelUsage,
  loadReconciliation,
  useAdminSession,
  useDataset,
  formatLocalClock,
  type AttemptRow,
  type AttemptsQuery,
  type DatasetState,
  type IdentityAggregateRow,
  type ModelUsageRow,
  type ReconciliationRow,
} from '../../api/index.js';
import { PaginatedTable, type Column, type PageSize } from '../../pagination/index.js';
import { SubviewNav, type PageProps } from '../../router/SubviewNav.js';

/**
 * 台账页五子视图（add-console-ledger-live task 7）：每张表一个数据集查询，
 * 页面只持有查询状态（筛选、页码、页长），过滤与分页交给数据层——live 走
 * /ledger/v1 端点，mock 走 data.ts 注册的 fixtures 模拟器，页面不区分数据源。
 * 台账 API 没有的数据源显示块级「数据源未提供」占位（MissingDataSource），
 * 没有的列显示「—」，不伪造数据。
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

/** token 列单元格：bigint 线格式字符串转千分位数字；null（未结束或通道一）显示「—」。 */
function tokenCell(value: string | null): ReactNode {
  if (value === null) return <span className="mono">—</span>;
  return <span className="mono">{Number(value).toLocaleString()}</span>;
}

/** 时间范围：全部不传；今天/本周/本月取本地时区的当天/周一/当月 1 日 00:00，换算成 ISO。 */
type TimeRange = 'all' | 'today' | 'week' | 'month';

function rangeStart(range: TimeRange): string | undefined {
  if (range === 'all') return undefined;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range === 'week') start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  if (range === 'month') start.setDate(1);
  return start.toISOString();
}

const TIME_RANGES: readonly (readonly [TimeRange, string])[] = [
  ['all', '全部'],
  ['today', '今天'],
  ['week', '本周'],
  ['month', '本月'],
];

const CHANNELS: readonly (readonly ['all' | 'channel1' | 'channel2', string])[] = [
  ['all', '全部'],
  ['channel1', '通道一'],
  ['channel2', '通道二'],
];

/**
 * 数据集渲染闸门：各子视图独立的 loading/error 态。401 时传输层已清凭证，
 * 这里渲染现有凭证输入组件（复用管理面对 401 的响应），提示优先用会话里
 * 台账文案表的拒绝原因；其余失败按台账文案表的原因呈现，不渲染半截数据。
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

/** 可点筛选 chip（对应原型 .chip.clickable；key 与 onSelect 同型便于复用）。 */
function FilterChip({
  label,
  on,
  onSelect,
}: {
  label: string;
  on: boolean;
  onSelect: () => void;
}) {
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

// ---------- 上游请求台账（GET /ledger/v1/attempts） ----------

function totalCell(row: AttemptRow): ReactNode {
  // 通道一按次计量：合计列显示查询次数；通道二显示 token 合计
  if (row.channel === 'channel1') {
    return <span className="mono">{row.queryCount === null ? '—' : `${row.queryCount} 次`}</span>;
  }
  return tokenCell(row.totalTokens);
}

function quotatypeCell(row: AttemptRow): ReactNode {
  if (row.quotatype === null) return <span className="mono">—</span>;
  const payg = row.quotatype.toUpperCase().includes('PAYG');
  return (
    <span className={`badge ${payg ? 'b-frozen' : 'b-warm'}`}>
      {payg ? '按量 PAYG' : '坐席内含'}
    </span>
  );
}

const attemptColumns: Column<AttemptRow>[] = [
  { key: 'time', header: '时间', render: (r) => timeCell(effectiveTime(r)) },
  { key: 'corr', header: '关联 ID', render: (r) => <span className="mono">{shortId(r.correlationId)}</span> },
  { key: 'caller', header: '接入方', render: (r) => <span className="mono">{r.callerId}</span> },
  { key: 'model', header: '模型', render: (r) => <span className="mono">{r.model}</span> },
  { key: 'identity', header: '坐席身份', render: (r) => <span className="mono">{r.identityId}</span> },
  { key: 'prompt', header: 'prompt', render: (r) => tokenCell(r.promptTokens) },
  { key: 'candidates', header: 'candidates', render: (r) => tokenCell(r.candidatesTokens) },
  { key: 'thoughts', header: 'thoughts', render: (r) => tokenCell(r.thoughtsTokens) },
  { key: 'cached', header: 'cached', render: (r) => tokenCell(r.cachedTokens) },
  { key: 'total', header: '合计', render: totalCell },
  { key: 'quotatype', header: 'quotatype', render: quotatypeCell },
];

/** 上游请求台账：范围/通道/接入方筛选与翻页都由服务端执行（pageSize 20）。 */
function TurnsSubview() {
  const session = useAdminSession();
  const [range, setRange] = useState<TimeRange>('all');
  const [channel, setChannel] = useState<'all' | 'channel1' | 'channel2'>('all');
  const [callerDraft, setCallerDraft] = useState('');
  const [caller, setCaller] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(20);

  const callerId = caller.trim().length > 0 ? caller.trim() : undefined;
  const from = rangeStart(range);
  const query: AttemptsQuery = {
    page,
    pageSize,
    ...(channel !== 'all' ? { channel } : {}),
    ...(callerId !== undefined ? { callerId } : {}),
    ...(from !== undefined ? { from } : {}),
  };
  const state = useDataset((signal) => loadAttempts(query, signal), [
    page,
    pageSize,
    range,
    channel,
    callerId,
    session.credentialVersion,
  ]);

  /** 受控输入的提交时机：Enter 或失焦，避免每个按键发一次查询。 */
  const commitCaller = () => {
    const next = callerDraft.trim();
    if (next !== caller) {
      setCaller(next);
      setPage(1);
    }
  };
  const applyRange = (key: TimeRange) => {
    if (key !== range) {
      setRange(key);
      setPage(1);
    }
  };
  const applyChannel = (key: 'all' | 'channel1' | 'channel2') => {
    if (key !== channel) {
      setChannel(key);
      setPage(1);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        上游请求台账{' '}
        <span className="ref">生产设计篇 §12.2：记录关联 ID、接入方、坐席身份与五字段 token，不存员工与员工令牌</span>
      </h2>
      <div className="toolbar">
        {TIME_RANGES.map(([key, label]) => (
          <FilterChip key={key} label={label} on={range === key} onSelect={() => applyRange(key)} />
        ))}
        <span style={{ color: 'var(--muted)' }}>通道</span>
        {CHANNELS.map(([key, label]) => (
          <FilterChip key={key} label={label} on={channel === key} onSelect={() => applyChannel(key)} />
        ))}
        <span style={{ color: 'var(--muted)' }}>接入方</span>
        <input
          aria-label="接入方 caller_id"
          value={callerDraft}
          placeholder="精确匹配，留空不过滤"
          onChange={(e) => setCallerDraft(e.target.value)}
          onBlur={commitCaller}
          onKeyDown={(e) => e.key === 'Enter' && commitCaller()}
        />
        <span className="sp" />
        {/* 台账 API 没有导出端点：对齐坐席池 DisabledAction 口径，恒禁用 + title 说明（design 5.4 不伪造可用动作） */}
        <button type="button" className="btn" disabled title="导出端点未提供">
          导出 CSV
        </button>
      </div>
      <div className="card">
        <DatasetView state={state}>
          {(d) => (
            <PaginatedTable
              columns={attemptColumns}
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
              ariaLabel="上游请求台账分页"
            />
          )}
        </DatasetView>
        <div className="note">
          需要查员工时，拿关联 ID 到对应 New API 的请求日志按 <span className="mono">upstream_request_id</span> 查询。
          <b>quotatype</b> 出现「按量」是红线，说明该请求没扣坐席额度，要立即排查身份登录模式。通道一按次记一次查询及结果状态。
        </div>
      </div>
    </div>
  );
}

// ---------- 按模型（GET /ledger/v1/aggregate/models） ----------

type ModelShareRow = ModelUsageRow & { sharePct: number };

/** 占比 = 该模型 token 合计 ÷ 取回的全部分组 token 合计（BigInt 整数百分比）。 */
function withSharePct(rows: ModelUsageRow[]): ModelShareRow[] {
  let sum = 0n;
  for (const row of rows) sum += BigInt(row.totalTokens);
  return rows.map((row) => ({
    ...row,
    sharePct: sum === 0n ? 0 : Number((BigInt(row.totalTokens) * 100n) / sum),
  }));
}

const byModelColumns: Column<ModelShareRow>[] = [
  { key: 'model', header: '模型', cellClass: 'mono' },
  { key: 'attemptsCount', header: '尝试数', cellClass: 'mono' },
  { key: 'totalTokens', header: 'token', cellClass: 'mono' },
  {
    key: 'share',
    header: '占比',
    render: (r) => (
      <>
        <span className="bar inline"><i className="ok" style={{ width: `${r.sharePct}%` }} /></span> {r.sharePct}%
      </>
    ),
  },
  { key: 'usd', header: '折美元', render: () => '—', cellClass: 'mono' },
];

/** 按模型：一次取回全部分组（pageSize 100，服务端上限），占比客户端计算。 */
function ByModelSubview() {
  const session = useAdminSession();
  const state = useDataset((signal) => loadModelUsage({ page: 1, pageSize: 100 }, signal), [session.credentialVersion]);
  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        按模型分布 <span className="ref">模型聚合 · 占比按取回的全部分组计算</span>
      </h2>
      <div className="grid g2even">
        <div className="card">
          <DatasetView state={state}>
            {(d) => (
              <PaginatedTable
                columns={byModelColumns}
                rows={withSharePct(d.items)}
                getRowKey={(r) => r.model}
                ariaLabel="按模型分布分页"
              />
            )}
          </DatasetView>
          <div className="note">折美元列需要定价来源（E3 子项 d），接线前显示「—」。</div>
        </div>
        <div className="card">
          <MissingDataSource title="按接入方分布" reason="台账 API 没有按 caller_id 分组的聚合端点" />
          <div className="note">接入方维度用于容量分配与异常定位。员工维度的模型花费与效率排行归 New API。</div>
        </div>
      </div>
    </div>
  );
}

// ---------- 按坐席身份（GET /ledger/v1/aggregate/identities） ----------

const bySeatColumns: Column<IdentityAggregateRow>[] = [
  { key: 'identityId', header: '身份', cellClass: 'mono' },
  { key: 'ledgerKind', header: '账种', cellClass: 'mono' },
  { key: 'window', header: '窗口', render: (r) => <span className="mono">{r.windowStart.slice(0, 10)}</span> },
  { key: 'model', header: '模型', cellClass: 'mono' },
  { key: 'attemptsCount', header: '尝试数', cellClass: 'mono' },
  { key: 'successCount', header: '成功', cellClass: 'mono' },
  { key: 'queryCount', header: '查询次数', cellClass: 'mono' },
  { key: 'status429Count', header: '429', cellClass: 'mono' },
  { key: 'status403Count', header: '403', cellClass: 'mono' },
  { key: 'totalTokens', header: 'token 合计', cellClass: 'mono' },
  { key: 'usd', header: '折美元', render: () => '—', cellClass: 'mono' },
  { key: 'share', header: '占周上限', render: () => '—', cellClass: 'mono' },
  { key: 'duration', header: '在岗时长', render: () => '—', cellClass: 'mono' },
  { key: 'exit', header: '退出原因', render: () => '—', cellClass: 'mono' },
];

/** 按坐席身份：端点不分页，一次取回后翻页在浏览器内完成。 */
function BySeatSubview() {
  const session = useAdminSession();
  const state = useDataset((signal) => loadIdentityUsage({}, signal), [session.credentialVersion]);
  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        按身份聚合 <span className="ref">轮换策略的核心视图 · 服务端缺省查近 7 天</span>
      </h2>
      <div className="card">
        <DatasetView state={state}>
          {(rows) => (
            <PaginatedTable
              columns={bySeatColumns}
              rows={rows}
              getRowKey={(r) => `${r.identityId}-${r.ledgerKind}-${r.windowStart}-${r.model}`}
              ariaLabel="按身份聚合分页"
            />
          )}
        </DatasetView>
        <div className="note">
          健康形态：每个身份在 2 到 3 小时内用满 $7.50 后退出。折美元、占周上限、在岗时长与退出原因
          需要定价与调度数据，台账 API 不提供，接线前显示「—」。
        </div>
      </div>
    </div>
  );
}

// ---------- 坐席额度核对（GET /ledger/v1/reconciliation，按 report_type 两表） ----------

function reconStatusCell(row: ReconciliationRow): ReactNode {
  const tone = row.status === 'flagged' ? 'b-frozen' : row.status === 'ok' ? 'b-warm' : 'b-cold';
  return <span className={`badge ${tone}`}>{row.status}</span>;
}

const quotaDiffColumns: Column<ReconciliationRow>[] = [
  { key: 'identity', header: '身份', render: (r) => <span className="mono">{r.identityId ?? '—'}</span> },
  { key: 'kind', header: '账种', render: (r) => <span className="mono">{r.ledgerKind ?? '—'}</span> },
  { key: 'model', header: '模型', render: (r) => <span className="mono">{r.model ?? '—'}</span> },
  { key: 'window', header: '窗口', render: (r) => <span className="mono">{r.windowStart.slice(0, 10)}</span> },
  { key: 'platform', header: '平台值', render: (r) => <span className="mono">{r.platformValue ?? '—'}</span> },
  { key: 'official', header: '官方值', render: (r) => <span className="mono">{r.officialValue ?? '—'}</span> },
  { key: 'diff', header: '差额', render: (r) => <span className="mono">{r.diffValue ?? '—'}</span> },
  { key: 'status', header: '状态', render: reconStatusCell },
];

const aggregateCheckColumns: Column<ReconciliationRow>[] = [
  { key: 'window', header: '窗口', render: (r) => <span className="mono">{r.windowStart.slice(0, 10)}</span> },
  { key: 'channel', header: '通道', render: (r) => <span className="mono">{r.channel ?? '—'}</span> },
  { key: 'model', header: '模型', render: (r) => <span className="mono">{r.model ?? '—'}</span> },
  { key: 'platformReq', header: '平台请求', render: (r) => <span className="mono">{r.platformRequests ?? '—'}</span> },
  { key: 'officialReq', header: '官方请求', render: (r) => <span className="mono">{r.officialRequests ?? '—'}</span> },
  { key: 'platformOk', header: '平台成功', render: (r) => <span className="mono">{r.platformSuccesses ?? '—'}</span> },
  { key: 'officialOk', header: '官方成功', render: (r) => <span className="mono">{r.officialSuccesses ?? '—'}</span> },
  { key: 'status', header: '状态', render: reconStatusCell },
];

/** 单张对账表的取数与渲染：reportType 决定查询与列。 */
function ReconTable({ reportType, columns, ariaLabel }: {
  reportType: 'quota_diff' | 'aggregate_check';
  columns: Column<ReconciliationRow>[];
  ariaLabel: string;
}) {
  const session = useAdminSession();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(20);
  const state = useDataset((signal) => loadReconciliation({ reportType, page, pageSize }, signal), [
    reportType,
    page,
    pageSize,
    session.credentialVersion,
  ]);
  return (
    <DatasetView state={state}>
      {(d) => (
        <PaginatedTable
          columns={columns}
          rows={d.items}
          getRowKey={(r) => r.reportId}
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
          ariaLabel={ariaLabel}
        />
      )}
    </DatasetView>
  );
}

function ReconcileSubview() {
  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        坐席额度核对 <span className="ref">本项目只核对坐席消耗，不生成员工账单；台账按 token 数与查询次数对账，不折算美元</span>
      </h2>
      <div className="grid g2even">
        <div className="card">
          <h3>坐席消耗与官方口径 <span className="ref">额度差异报告</span></h3>
          <ReconTable reportType="quota_diff" columns={quotaDiffColumns} ariaLabel="额度差异报告分页" />
          <div className="note">企业侧日志前提：管理员打开 Metadata logging（默认关）。去重按插入 ID 口径，防重复计数。</div>
        </div>
        <div className="card">
          <h3>
            与 New API 的请求量核对 <span className="ref">按时间、通道、模型聚合</span>
          </h3>
          <ReconTable reportType="aggregate_check" columns={aggregateCheckColumns} ariaLabel="请求量核对分页" />
          <div className="note">
            逐请求关联使用 <span className="mono">X-Oneapi-Request-Id</span> 回传并由 New API 写入{' '}
            <span className="mono">upstream_request_id</span>。
            内部换坐席产生的多个 <span className="mono">attempt_id</span> 共享同一关联 ID。
            员工扣费、部门分摊与月结在 New API 或财务系统完成。
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- 页面骨架 ----------

/** 台账页五子视图：上游请求台账、按模型、按坐席身份、坐席额度核对、折算系数。 */
export function LedgerPage({ view, navigate }: PageProps) {
  const current = view ?? 'turns';
  return (
    <>
      <SubviewNav tab="ledger" active={current} onSelect={(v) => navigate('ledger', v)} />

      {current === 'turns' && <TurnsSubview />}
      {current === 'bymodel' && <ByModelSubview />}
      {current === 'byseat' && <BySeatSubview />}
      {current === 'reconcile' && <ReconcileSubview />}
      {current === 'pricing' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            坐席额度折算系数 <span className="ref">只用于坐席预算、预警与核对，不是 New API 的员工模型价格</span>
          </h2>
          <MissingDataSource title="坐席额度系数" reason="折算系数来自定价来源，台账 API 不提供" />
        </div>
      )}
    </>
  );
}
