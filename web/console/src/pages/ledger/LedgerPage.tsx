// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { useState } from 'react';

import type { LedgerEvent } from '@jupiter/contracts';

import { NotReadyPlaceholder, usePageData, type LedgerPageData } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';
import { SubviewNav, type PageProps } from '../../router/SubviewNav.js';

function fmtClock(iso: string): string {
  return iso.slice(11, 19);
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 9)}…` : id;
}

function totalCell(e: LedgerEvent) {
  if (e.channel === 'channel1') return <span className="mono">1 次</span>;
  return <span className="mono">{e.usage.total_tokens.toLocaleString()}</span>;
}

function quotatypeCell(e: LedgerEvent) {
  if (e.channel === 'channel1') return <span className="mono">—</span>;
  const payg = e.usage.quotatype.toUpperCase().includes('PAYG');
  return (
    <span className={`badge ${payg ? 'b-frozen' : 'b-warm'}`}>
      {payg ? '按量 PAYG' : '坐席内含'}
    </span>
  );
}

const eventColumns: Column<LedgerEvent>[] = [
  { key: 'time', header: '时间', render: (e) => <span className="mono">{fmtClock(e.time.finished_at)}</span> },
  { key: 'corr', header: '关联 ID', render: (e) => <span className="mono">{shortId(e.correlation.correlation_id)}</span> },
  { key: 'caller', header: '接入方', render: (e) => <span className="mono">{e.correlation.caller_id}</span> },
  { key: 'model', header: '模型', render: (e) => <span className="mono">{e.correlation.model}</span> },
  {
    key: 'identity',
    header: '坐席身份',
    render: (e) => (
      <span className="mono">{e.channel === 'channel1' ? '通道一·用户身份池' : e.seat.identity_id}</span>
    ),
  },
  { key: 'prompt', header: 'prompt', render: (e) => <span className="mono">{e.channel === 'channel1' ? '—' : e.usage.prompt_tokens.toLocaleString()}</span> },
  { key: 'candidates', header: 'candidates', render: (e) => <span className="mono">{e.channel === 'channel1' ? '—' : e.usage.candidates_tokens.toLocaleString()}</span> },
  { key: 'thoughts', header: 'thoughts', render: (e) => <span className="mono">{e.channel === 'channel1' ? '—' : e.usage.thoughts_tokens.toLocaleString()}</span> },
  { key: 'cached', header: 'cached', render: (e) => <span className="mono">{e.channel === 'channel1' ? '—' : e.usage.cached_tokens.toLocaleString()}</span> },
  { key: 'total', header: '合计', render: totalCell },
  { key: 'quotatype', header: 'quotatype', render: quotatypeCell },
];

type ByModelRow = LedgerPageData['byModel'][number];
const byModelColumns: Column<ByModelRow>[] = [
  { key: 'model', header: '模型', cellClass: 'mono' },
  { key: 'turns', header: '回合', cellClass: 'mono' },
  { key: 'tokens', header: 'token', cellClass: 'mono' },
  {
    key: 'share',
    header: '占比',
    render: (r) => (
      <>
        <span className="bar inline"><i className="ok" style={{ width: `${r.sharePct}%` }} /></span> {r.sharePct}%
      </>
    ),
  },
  { key: 'usd', header: '折美元', cellClass: 'mono' },
];

type ByCallerRow = LedgerPageData['byCaller'][number];
const byCallerColumns: Column<ByCallerRow>[] = [
  { key: 'callerId', header: 'caller_id', cellClass: 'mono' },
  { key: 'turns', header: '回合', cellClass: 'mono' },
  { key: 'tokens', header: 'token', cellClass: 'mono' },
  { key: 'sharePct', header: '占比', cellClass: 'mono' },
  { key: 'limit', header: '请求量上限', cellClass: 'mono' },
];

type BySeatRow = LedgerPageData['bySeat'][number];
const bySeatColumns: Column<BySeatRow>[] = [
  { key: 'identityId', header: '身份', cellClass: 'mono' },
  { key: 'period', header: '周期', cellClass: 'mono' },
  { key: 'turns', header: '回合', cellClass: 'mono' },
  { key: 'tokens', header: 'token', cellClass: 'mono' },
  { key: 'usd', header: '折美元', cellClass: 'mono' },
  {
    key: 'share',
    header: '占周上限',
    render: (r) => (
      <>
        <span className="bar inline"><i className={r.sharePct >= 90 ? 'bad' : 'ok'} style={{ width: `${r.sharePct}%` }} /></span> {r.sharePct}%
      </>
    ),
  },
  { key: 'duration', header: '在岗时长', cellClass: 'mono' },
  { key: 'exit', header: '退出原因', render: (r) => r.exitReason === '在岗' ? '在岗' : <span className="badge b-frozen">{r.exitReason}</span> },
];

type NewapiRow = LedgerPageData['reconcile']['newapi'][number];
const newapiColumns: Column<NewapiRow>[] = [
  { key: 'callerId', header: '接入方', cellClass: 'mono' },
  { key: 'channelReq', header: 'New API 渠道请求', cellClass: 'mono' },
  { key: 'received', header: '本项目接收', cellClass: 'mono' },
  { key: 'diff', header: '差异', cellClass: 'mono' },
];

type PricingRow = LedgerPageData['pricing'][number];
const pricingColumns: Column<PricingRow>[] = [
  { key: 'model', header: '模型', cellClass: 'mono' },
  { key: 'prompt', header: 'prompt / 1M', cellClass: 'mono' },
  { key: 'candidates', header: 'candidates / 1M', cellClass: 'mono' },
  { key: 'thoughts', header: 'thoughts / 1M', cellClass: 'mono' },
  { key: 'cached', header: 'cached / 1M', cellClass: 'mono' },
  { key: 'source', header: '来源' },
  { key: 'edit', header: '更新', render: () => <button type="button" className="btn sm">编辑</button> },
];

/** 台账页五子视图：上游请求台账、按模型、按坐席身份、坐席额度核对、折算系数。 */
export function LedgerPage({ view, navigate }: PageProps) {
  const result = usePageData<LedgerPageData>('ledger');
  const [channelFilter, setChannelFilter] = useState<'all' | 'channel1' | 'channel2'>('all');
  const [callerFilter, setCallerFilter] = useState('all');

  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="台账" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  const current = view ?? 'turns';

  const events = d.events.filter((e) => {
    if (channelFilter !== 'all' && e.channel !== channelFilter) return false;
    if (callerFilter !== 'all' && e.correlation.caller_id !== callerFilter) return false;
    return true;
  });

  const callers = Array.from(new Set(d.events.map((e) => e.correlation.caller_id)));

  return (
    <>
      <SubviewNav tab="ledger" active={current} onSelect={(v) => navigate('ledger', v)} />

      {current === 'turns' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            上游请求台账{' '}
            <span className="ref">生产设计篇 §12.2：记录关联 ID、接入方、坐席身份与五字段 token，不存员工与员工令牌</span>
          </h2>
          <div className="toolbar">
            <span className="chip on">今天</span><span className="chip">本周</span><span className="chip">本月</span>
            <span style={{ color: 'var(--muted)' }}>通道</span>
            {([
              ['all', '全部'],
              ['channel1', '通道一'],
              ['channel2', '通道二'],
            ] as const).map(([k, label]) => (
              <span
                key={k}
                role="button"
                tabIndex={0}
                className={`chip clickable${channelFilter === k ? ' on' : ''}`}
                onClick={() => setChannelFilter(k)}
                onKeyDown={(e) => e.key === 'Enter' && setChannelFilter(k)}
              >
                {label}
              </span>
            ))}
            <span style={{ color: 'var(--muted)' }}>接入方</span>
            <span
              role="button"
              tabIndex={0}
              className={`chip clickable${callerFilter === 'all' ? ' on' : ''}`}
              onClick={() => setCallerFilter('all')}
              onKeyDown={(e) => e.key === 'Enter' && setCallerFilter('all')}
            >
              全部
            </span>
            {callers.map((c) => (
              <span
                key={c}
                role="button"
                tabIndex={0}
                className={`chip clickable${callerFilter === c ? ' on' : ''}`}
                onClick={() => setCallerFilter(c)}
                onKeyDown={(e) => e.key === 'Enter' && setCallerFilter(c)}
              >
                {c.replace('caller-', '')}
              </span>
            ))}
            <span className="sp" />
            <button type="button" className="btn">导出 CSV</button>
          </div>
          <div className="card">
            <PaginatedTable
              columns={eventColumns}
              rows={events}
              getRowKey={(e) => `${e.correlation.correlation_id}-${e.result.attempt_no}`}
              filterKey={`${channelFilter}|${callerFilter}`}
              ariaLabel="上游请求台账分页"
            />
            <div className="note">
              需要查员工时，拿关联 ID 到对应 New API 的请求日志按 <span className="mono">upstream_request_id</span> 查询。
              <b>quotatype</b> 出现「按量」是红线，说明该请求没扣坐席额度，要立即排查身份登录模式。通道一按次记一次查询及结果状态。
            </div>
          </div>
        </div>
      )}

      {current === 'bymodel' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            按模型分布 <span className="ref">本周 · 通道二</span>
          </h2>
          <div className="grid g2even">
            <div className="card">
              <PaginatedTable columns={byModelColumns} rows={d.byModel} getRowKey={(r) => r.model} ariaLabel="按模型分布分页" />
              <div className="note">carbon 占七成用量。它的单价最高，若氢档能满足，切模型是最直接的省额度手段。</div>
            </div>
            <div className="card">
              <h3>
                按接入方分布 <span className="ref">只看调用来源，不做员工排行</span>
              </h3>
              <PaginatedTable columns={byCallerColumns} rows={d.byCaller} getRowKey={(r) => r.callerId} ariaLabel="按接入方分布分页" />
              <div className="note">接入方维度用于容量分配与异常定位。员工维度的模型花费与效率排行归 New API。</div>
            </div>
          </div>
        </div>
      )}

      {current === 'byseat' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            按身份聚合 <span className="ref">轮换策略的核心视图 · 每个身份一周期的消耗</span>
          </h2>
          <div className="card">
            <PaginatedTable columns={bySeatColumns} rows={d.bySeat} getRowKey={(r) => r.identityId + r.period} ariaLabel="按身份聚合分页" />
            <div className="note">
              健康形态：每个身份在 2 到 3 小时内用满 $7.50 后退出。<b>偏离这个形态要警惕</b>：
              在岗超过 6 小时还没用完说明吞吐不足，槽位被低效占用；消耗远低于上限就退出说明用完判据过敏。
            </div>
          </div>
        </div>
      )}

      {current === 'reconcile' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            坐席额度核对 <span className="ref">本项目只核对坐席消耗，不生成员工账单</span>
          </h2>
          <div className="grid g2even">
            <div className="card">
              <h3>坐席消耗与官方口径</h3>
              <table>
                <thead>
                  <tr><th>口径</th><th>本周</th></tr>
                </thead>
                <tbody>
                  {d.reconcile.official.map(([k, v]) => (
                    <tr key={k}>
                      <td>{k}</td>
                      <td className="mono">{v}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="note">企业侧日志前提：管理员打开 Metadata logging（默认关）。去重按插入 ID 口径，防重复计数。</div>
            </div>
            <div className="card">
              <h3>
                与 New API 的请求量核对 <span className="ref">按时间、通道、模型聚合</span>
              </h3>
              <PaginatedTable columns={newapiColumns} rows={d.reconcile.newapi} getRowKey={(r) => r.callerId} ariaLabel="请求量核对分页" />
              <div className="note">
                逐请求关联使用 <span className="mono">X-Oneapi-Request-Id</span> 回传并由 New API 写入{' '}
                <span className="mono">upstream_request_id</span>。
                内部换坐席产生的多个 <span className="mono">attempt_id</span> 共享同一关联 ID。
                员工扣费、部门分摊与月结在 New API 或财务系统完成。
              </div>
            </div>
          </div>
        </div>
      )}

      {current === 'pricing' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            坐席额度折算系数 <span className="ref">只用于坐席预算、预警与核对，不是 New API 的员工模型价格</span>
          </h2>
          <div className="warnbox">
            E3 子项 (d) 完成前，下表数值是占位，不作为结算依据。员工倍率、按次价格与扣费规则在 New API 管理。
          </div>
          <div className="card" style={{ marginTop: 12 }}>
            <PaginatedTable columns={pricingColumns} rows={d.pricing} getRowKey={(r) => r.model} ariaLabel="折算系数分页" />
            <div className="note">
              四类 token 单价分开维护，不按 total 乘单一系数（agy-quota-config-dash 的做法，会失真）。
              系数变更走「草稿 → 发布」并产生审计事件。
            </div>
          </div>
        </div>
      )}
    </>
  );
}
