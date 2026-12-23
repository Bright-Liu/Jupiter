// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { IDENTITY_STATE_LABELS } from '@jupiter/contracts';
import { useState } from 'react';

import { NotReadyPlaceholder, usePageData, type PoolData } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';
import { SubviewNav, type PageProps } from '../../router/SubviewNav.js';

/** 状态徽标配色映射（contracts 七态 → 原型 .b-*）。 */
const STATE_TONES: Record<string, string> = {
  busy: 'b-busy',
  warm_idle: 'b-warm',
  cold: 'b-cold',
  rate_limited: 'b-cool',
};

function stateBadge(state: PoolData['active'][number]['state']) {
  return <span className={`badge ${STATE_TONES[state] ?? 'b-cold'}`}>{IDENTITY_STATE_LABELS[state]}</span>;
}

/** 分钟数 → 「Xh Ym」展示。 */
function fmtDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function quotaBucket(used: number, cap: number) {
  const pct = cap === 0 ? 0 : Math.round((used / cap) * 100);
  const tone = pct >= 90 ? 'bad' : pct >= 60 ? 'warn' : 'ok';
  return { pct, tone };
}

const ACTIVE_STATE_FILTERS = [
  { key: 'all', label: '全部状态', match: () => true },
  { key: 'busy', label: '忙', match: (s: string) => s === 'busy' },
  { key: 'warm_idle', label: '暖空闲', match: (s: string) => s === 'warm_idle' },
  { key: 'cold', label: '冷', match: (s: string) => s === 'cold' },
  { key: 'rate_limited', label: '限速冷却', match: (s: string) => s === 'rate_limited' },
] as const;

const activeColumns: Column<PoolData['active'][number]>[] = [
  {
    key: 'check',
    header: <input type="checkbox" aria-label="全选在岗身份" />,
    render: (r) => <input type="checkbox" aria-label={`选择 ${r.id}`} />,
  },
  { key: 'id', header: '身份', cellClass: 'mono' },
  { key: 'pod', header: 'Pod / 槽位', render: (r) => <span className="mono">{r.pod} / {r.slot}</span> },
  { key: 'state', header: '状态', render: (r) => stateBadge(r.state) },
  {
    key: 'week',
    header: '本周额度',
    render: (r) => {
      const { pct, tone } = quotaBucket(r.weekUsedUsd, r.weekCapUsd);
      return (
        <div className="bucket">
          <div className="lbl">
            <span>${r.weekUsedUsd.toFixed(2)} / ${r.weekCapUsd.toFixed(2)}</span>
            <span>{pct}%</span>
          </div>
          <div className="bar"><i className={tone} style={{ width: `${pct}%` }} /></div>
        </div>
      );
    },
  },
  {
    key: 'hourly',
    header: <>5 小时桶 <span className="ref" style={{ margin: 0 }}>待 E3</span></>,
    render: (r) =>
      r.hourlyBucketKnown ? (
        <div className="bucket"><div className="lbl"><span>—</span></div><div className="bar" /></div>
      ) : (
        <div className="bucket">
          <div className="lbl"><span>—</span><span className="mono">E3</span></div>
          <div className="bar"><i className="res" style={{ width: 0 }} /></div>
        </div>
      ),
  },
  { key: 'duration', header: '在岗时长', render: (r) => <span className="mono">{fmtDuration(r.durationMinutes)}</span> },
  { key: 'sessions', header: '会话' },
  { key: 'rate429', header: '429', cellClass: 'mono' },
  { key: 'verdict', header: '判定', render: (r) => <span className={`badge b-${r.verdictTone}`}>{r.verdict}</span> },
  {
    key: 'action',
    header: '动作',
    render: (r) => {
      if (r.action === 'wait-exit') return <span className="note" style={{ margin: 0 }}>本回合结束后退出</span>;
      if (r.action === 'release') return <button type="button" className="btn sm">解除</button>;
      return <button type="button" className="btn sm">提前换</button>;
    },
  },
];

const dailyColumns: Column<PoolData['dailyPool'][number]>[] = [
  { key: 'id', header: '身份', cellClass: 'mono' },
  { key: 'used', header: '今日次数', render: (r) => <span className="mono">{r.used} / {r.cap}</span> },
  {
    key: 'pct',
    header: '日上限',
    render: (r) => {
      const pct = Math.round((r.used / r.cap) * 100);
      const tone = pct >= 100 ? 'bad' : pct >= 75 ? 'warn' : 'ok';
      return (
        <>
          <span className="bar inline"><i className={tone} style={{ width: `${pct}%` }} /></span> {pct}%
        </>
      );
    },
  },
  { key: 'sessions', header: '会话', cellClass: 'mono' },
  { key: 'rate429', header: '429', cellClass: 'mono' },
  { key: 'status', header: '状态', render: (r) => <span className={`badge b-${r.statusTone}`}>{r.status}</span> },
  { key: 'recovery', header: '恢复', cellClass: 'mono' },
];

const reserveColumns: Column<PoolData['reserve'][number]>[] = [
  { key: 'check', header: <input type="checkbox" aria-label="全选储备身份" />, render: (r) => <input type="checkbox" aria-label={`选择 ${r.id}`} /> },
  { key: 'id', header: '身份', cellClass: 'mono' },
  { key: 'kind', header: '类型' },
  { key: 'dept', header: '部门' },
  { key: 'license', header: '许可到期', render: (r) => <span className="mono" style={r.licenseExpiring ? { color: '#b91c1c' } : undefined}>{r.licenseExpiry}</span> },
  { key: 'lastCd', header: '上次冷却截止', cellClass: 'mono' },
  { key: 'exhausted', header: '历史用满次数', cellClass: 'mono' },
  { key: 'warmup', header: '预热验证', render: (r) => <span className={`badge b-${r.warmupTone}`}>{r.warmup}</span> },
  { key: 'tags', header: '标签', render: (r) => <>{r.tags.map((t) => <span className="chip" key={t} style={{ marginRight: 4 }}>{t}</span>)}</> },
];

const cooldownColumns: Column<PoolData['cooldown'][number]>[] = [
  { key: 'id', header: '身份', cellClass: 'mono' },
  { key: 'exitedAt', header: '退出时间', cellClass: 'mono' },
  { key: 'reason', header: '退出原因', render: (r) => <><span className="badge b-frozen">{r.reason.split(' ·')[0]}</span>{r.reason.includes('·') ? ` ${r.reason.split('·')[1]}` : ''}</> },
  { key: 'consumed', header: '本周期消耗', cellClass: 'mono' },
  { key: 'until', header: '冷却截止', cellClass: 'mono' },
  { key: 'remaining', header: '剩余', cellClass: 'mono' },
  { key: 'cdSource', header: 'CD 来源', render: (r) => r.cdSource === 'official' ? <span className="mono">官方</span> : <span className="mono" style={{ color: '#b45309' }}>兜底 +7d</span> },
  { key: 'status', header: '状态', render: (r) => <span className={`badge b-${r.statusTone}`}>{r.status}</span> },
];

const frozenColumns: Column<PoolData['frozen'][number]>[] = [
  { key: 'id', header: '身份', cellClass: 'mono' },
  { key: 'type', header: '冻结类型', render: (r) => r.type === 'tos' ? <span className="badge b-locked">条款 403</span> : <span className="badge b-frozen">管理员锁定</span> },
  { key: 'triggeredAt', header: '触发时间', cellClass: 'mono' },
  { key: 'reason', header: '原因' },
  { key: 'credentialVolume', header: '凭据卷' },
  { key: 'googleSession', header: 'Google 会话' },
  {
    key: 'action',
    header: '动作',
    render: (r) =>
      r.type === 'tos' ? (
        <button type="button" className="btn sm pri">恢复通道（身份不恢复）</button>
      ) : (
        <>
          <button type="button" className="btn sm">解锁</button> <button type="button" className="btn sm">回收站</button>
        </>
      ),
  },
];

const cycleColumns: Column<PoolData['lifecycle']['cycles'][number]>[] = [
  { key: 'period', header: '周期', cellClass: 'mono' },
  { key: 'loginAt', header: '登入', cellClass: 'mono' },
  { key: 'duration', header: '在岗时长', cellClass: 'mono' },
  { key: 'consumed', header: '消耗', cellClass: 'mono' },
  { key: 'exit', header: '退出原因' },
  { key: 'cdUntil', header: 'CD 截止', cellClass: 'mono' },
  { key: 'warmup', header: '预热', render: (r) => <span className="badge b-warm">{r.warmup}</span> },
];

const cdDistColumns: Column<PoolData['lifecycle']['cdDistribution'][number]>[] = [
  { key: 'until', header: '冷却截止', cellClass: 'mono' },
  { key: 'count', header: '身份数', cellClass: 'mono' },
  { key: 'meaning', header: '含义' },
];

/** 坐席池页：状态机图 + 六子视图（在岗、日池、储备、冷却、冻结、生命周期）。 */
export function PoolPage({ view, navigate }: PageProps) {
  const result = usePageData<PoolData>('pool');
  const [activeFilter, setActiveFilter] = useState('all');
  const [dailyFilter, setDailyFilter] = useState('all');
  const [reserveQuery, setReserveQuery] = useState('');
  const [cooldownFilter, setCooldownFilter] = useState('all');

  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="坐席池" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  const current = view ?? 'active';

  const activeFiltered = d.active.filter((r) => {
    const f = ACTIVE_STATE_FILTERS.find((x) => x.key === activeFilter);
    return f ? f.match(r.state) : true;
  });
  const dailyFiltered = d.dailyPool.filter((r) => {
    if (dailyFilter === 'available') return r.status === '可用' || r.status.startsWith('限速冷却');
    if (dailyFilter === 'exhausted') return r.status === '当日耗尽';
    return true;
  });
  const q = reserveQuery.trim();
  const reserveFiltered = d.reserve.filter(
    (r) => !q || r.dept.includes(q) || r.kind.includes(q) || r.tags.some((t) => t.includes(q)),
  );
  const cooldownFiltered = d.cooldown.filter((r) => {
    if (cooldownFilter === 'today') return r.remaining === '已到期' || /^\d{1,3}m/.test(r.remaining);
    if (cooldownFilter === 'tomorrow') return /^1d/.test(r.remaining);
    if (cooldownFilter === 'later') return /^[2-9]\d*d/.test(r.remaining);
    return true;
  });

  const tosRow = d.frozen.find((r) => r.type === 'tos');
  const counts: Record<string, number> = {
    active: d.active.length,
    dailypool: d.dailyPool.length,
    reserve: d.reserve.length,
    cooldown: d.cooldown.length,
    frozen: d.frozen.length,
  };

  return (
    <>
      <h2>
        身份状态机 <span className="ref">生产设计篇 §6.2 · 七态，两个策略共用</span>
      </h2>
      <div className="card">
        <div className="sm">
          <div className="st" style={{ background: '#f5f3ff', color: '#6d28d9' }}>储备<br /><span style={{ fontSize: 11, color: 'var(--muted)' }}>已登记未登入<br />不占槽位</span></div>
          <div className="ar">槽位空出，登入<span className="lbl">→</span></div>
          <div className="st" style={{ background: 'var(--cold-soft)', color: '#475569' }}>{IDENTITY_STATE_LABELS.cold}<br /><span style={{ fontSize: 11, color: 'var(--muted)' }}>已登入无进程</span></div>
          <div className="ar">拉起 / 空闲超时<span className="lbl">⇄</span></div>
          <div className="st" style={{ background: 'var(--warm-soft)', color: '#15803d' }}>{IDENTITY_STATE_LABELS.warm_idle}<br /><span style={{ fontSize: 11, color: 'var(--muted)' }}>进程在 · 无回合</span></div>
          <div className="ar">派入回合 / 回合结束<span className="lbl">⇄</span></div>
          <div className="st" style={{ background: 'var(--busy-soft)', color: '#1d4ed8' }}>{IDENTITY_STATE_LABELS.busy}<br /><span style={{ fontSize: 11, color: 'var(--muted)' }}>回合进行中</span></div>
        </div>
        <div className="sm" style={{ marginTop: 8 }}>
          <div className="st" style={{ background: 'var(--cool-soft)', color: '#b45309' }}>{IDENTITY_STATE_LABELS.rate_limited}<br /><span style={{ fontSize: 11, color: 'var(--muted)' }}>限速类 429 后不派单<br />占槽位</span></div>
          <div className="ar">冷却结束<span className="lbl">→</span></div>
          <div className="st" style={{ background: 'var(--warm-soft)', color: '#15803d' }}>{IDENTITY_STATE_LABELS.warm_idle}</div>
          <div className="ar" style={{ maxWidth: 'none' }}>忙 / 暖 用完判定成立<span className="lbl">→</span></div>
          <div className="st" style={{ background: '#fdf2f8', color: '#be185d' }}>{IDENTITY_STATE_LABELS.cooldown}<br /><span style={{ fontSize: 11, color: 'var(--muted)' }}>已退出，等冷却截止<br />不占槽位</span></div>
          <div className="ar">冷却截止 + 预热通过<span className="lbl">↺</span></div>
          <div className="st" style={{ background: '#f5f3ff', color: '#6d28d9' }}>{IDENTITY_STATE_LABELS.reserve}</div>
        </div>
        <div className="sm" style={{ marginTop: 8 }}>
          <div className="st" style={{ background: 'var(--frozen-soft)', color: '#b91c1c' }}>{IDENTITY_STATE_LABELS.frozen}<br /><span style={{ fontSize: 11, color: 'var(--muted)' }}>条款 403 / 管理员锁定<br />不占槽位，需人工</span></div>
          <div className="ar">任一状态可进入<span className="lbl">←</span></div>
          <div className="note" style={{ margin: 0 }}>冻结退出时删除凭据卷并在 Google 侧吊销会话。</div>
        </div>
      </div>

      <SubviewNav tab="pool" active={current} counts={counts} onSelect={(v) => navigate('pool', v)} />

      {current === 'active' && (
        <div>
          <div className="toolbar">
            {ACTIVE_STATE_FILTERS.map((f) => {
              const n = f.key === 'all' ? d.active.length : d.active.filter((r) => f.match(r.state)).length;
              return (
                <span
                  key={f.key}
                  role="button"
                  tabIndex={0}
                  className={`chip clickable${activeFilter === f.key ? ' on' : ''}`}
                  onClick={() => setActiveFilter(f.key)}
                  onKeyDown={(e) => e.key === 'Enter' && setActiveFilter(f.key)}
                >
                  {f.label} {f.key !== 'all' ? n : ''}
                </span>
              );
            })}
            <span style={{ color: 'var(--muted)' }}>排序</span>
            <div className="seg">
              <button type="button" className="active">余量升序</button>
              <button type="button">在岗时长</button>
              <button type="button">429 计数</button>
            </div>
            <span className="sp" />
            <button type="button" className="btn">批量移入冷却</button>
            <button type="button" className="btn">锁定</button>
            <button type="button" className="btn pri">+ 登入储备身份</button>
          </div>
          <div className="card">
            <PaginatedTable
              columns={activeColumns}
              rows={activeFiltered}
              getRowKey={(r) => r.id}
              filterKey={activeFilter}
              ariaLabel="在岗身份分页"
            />
            <div className="note">
              本视图仅适用通道二周池；通道一日池见「通道一日池」。<b>判定</b>列是三叠加判据的当前状态：
              A = 官方余量判用完，B = 自算预算预警（停派新会话，在途回合跑完），冷却 = 限速冷却中。
              <b>5 小时桶</b>列留空：GE 坐席是否有 5 小时桶待 E3 确认，页面按多 bucket 结构预留。
            </div>
          </div>
        </div>
      )}

      {current === 'dailypool' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            通道一 · 日池活跃集合 <span className="ref">生产设计篇 §6.3 · 不占槽位，按日计次轮换</span>
          </h2>
          <div className="toolbar">
            {[
              { key: 'all', label: `全部 ${d.dailyPool.length}` },
              { key: 'available', label: '可用' },
              { key: 'exhausted', label: '当日耗尽' },
            ].map((f) => (
              <span
                key={f.key}
                role="button"
                tabIndex={0}
                className={`chip clickable${dailyFilter === f.key ? ' on' : ''}`}
                onClick={() => setDailyFilter(f.key)}
                onKeyDown={(e) => e.key === 'Enter' && setDailyFilter(f.key)}
              >
                {f.label}
              </span>
            ))}
            <span style={{ color: 'var(--muted)' }}>单身份日上限</span>
            <span className="chip on">120 次（均衡目标）</span>
            <span className="sp" />
            <span className="note" style={{ margin: 0 }}>口径可切换：上游硬限 200 / 均衡目标，E8 定案后切换</span>
          </div>
          <div className="card">
            <PaginatedTable
              columns={dailyColumns}
              rows={dailyFiltered}
              getRowKey={(r) => r.id}
              filterKey={dailyFilter}
              ariaLabel="日池身份分页"
            />
            <div className="note">
              活跃身份下限 = 需求 ÷（daily_cap × 目标使用率 r），随当日需求伸缩，低谷回收回共享储备。
              当日耗尽只停派新会话，已开始会话跑完；次日窗口重置自动恢复，无冷却态、无预热验证。
              上游若整池计费，「耗尽」是平台自设的均衡闸；若按身份硬限则 daily_cap 取上游口径，待 E8。
            </div>
          </div>
        </div>
      )}

      {current === 'reserve' && (
        <div>
          <div className="toolbar">
            <span className="chip on">全部 {d.reserve.length}</span>
            <span className="chip">专用账号 {d.reserve.filter((r) => r.kind === '专用服务账号').length}</span>
            <span className="chip">员工自愿 {d.reserve.filter((r) => r.kind === '员工自愿坐席').length}</span>
            <span className="chip">许可将到期 {d.reserve.filter((r) => r.licenseExpiring).length}</span>
            <span style={{ color: 'var(--muted)' }}>筛选</span>
            <input
              className="chip"
              style={{ padding: '3px 10px' }}
              placeholder="部门 / 标签 / 邮箱"
              value={reserveQuery}
              onChange={(e) => setReserveQuery(e.target.value)}
              aria-label="储备筛选"
            />
            <span className="sp" />
            <button type="button" className="btn">批量登记</button>
            <button type="button" className="btn">导出</button>
            <button type="button" className="btn pri">登入下一个空槽</button>
          </div>
          <div className="card">
            <PaginatedTable
              columns={reserveColumns}
              rows={reserveFiltered}
              getRowKey={(r) => r.id}
              filterKey={reserveQuery}
              ariaLabel="储备身份分页"
            />
            <div className="note">
              储备队列<b>两通道共享</b>：通道二登入与通道一活跃集合补员都从这里取，出票按跨账（日池次数 + 周池美元）近期使用率均衡取用。
              储备身份按「许可将到期」与「预热验证失败」优先暴露：这两类登入也会立刻退出，不该占槽位。
              <b>历史用满次数</b>是轮换策略的核心指标：试点 1 个月后每个身份应接近 4。
            </div>
          </div>
        </div>
      )}

      {current === 'cooldown' && (
        <div>
          <div className="toolbar">
            {[
              { key: 'all', label: `全部 ${d.cooldown.length}` },
              { key: 'today', label: '今天到期' },
              { key: 'tomorrow', label: '明天到期' },
              { key: 'later', label: '3 天后' },
            ].map((f) => (
              <span
                key={f.key}
                role="button"
                tabIndex={0}
                className={`chip clickable${cooldownFilter === f.key ? ' on' : ''}`}
                onClick={() => setCooldownFilter(f.key)}
                onKeyDown={(e) => e.key === 'Enter' && setCooldownFilter(f.key)}
              >
                {f.label}
              </span>
            ))}
            <span className="sp" />
            <span className="note" style={{ margin: 0 }}>
              冷却截止 = 官方 <span className="mono">reset_time</span>；拿不到时按退出时刻 + 7 天兜底
            </span>
          </div>
          <div className="card">
            <PaginatedTable
              columns={cooldownColumns}
              rows={cooldownFiltered}
              getRowKey={(r) => r.id}
              filterKey={cooldownFilter}
              ariaLabel="冷却身份分页"
            />
            <div className="note">
              本视图仅适用通道二周池；通道一日池耗尽次日自动恢复，不进本视图。
              <b>CD 来源</b>为「兜底」的身份说明 <span className="mono">agy -p /usage</span> 当时没返回{' '}
              <span className="mono">reset_time</span>，E3 要查这类情况的比例。
              冷却截止后先经一次 <span className="mono">agy -p</span> 预热请求验证额度确已恢复，再回储备。
            </div>
          </div>
        </div>
      )}

      {current === 'frozen' && (
        <div>
          {tosRow && (
            <div className="critbox">
              <b>整条通道处于熔断状态</b>。{tosRow.id} 于 {tosRow.triggeredAt} 收到条款类 403（{tosRow.reason}）。
              所有路由返回 503，需值班确认后恢复通道。该身份永久标记，不恢复。
            </div>
          )}
          <div className="card" style={{ marginTop: tosRow ? 12 : 0 }}>
            <PaginatedTable columns={frozenColumns} rows={d.frozen} getRowKey={(r) => r.id} ariaLabel="冻结身份分页" />
            <div className="note">
              两种冻结分开建模：条款 403 是自动触发、身份永久标记；管理员锁定是人工触发、跨冷却周期不恢复，可解锁。
            </div>
          </div>
        </div>
      )}

      {current === 'lifecycle' && (
        <div>
          <h2 style={{ marginTop: 0 }}>
            单身份生命周期 <span className="ref">台账按身份聚合</span>
          </h2>
          <div className="grid g2even">
            <div className="card">
              <h3>{d.lifecycle.identityId} · 近 {d.lifecycle.cycles.length} 个周期</h3>
              <PaginatedTable
                columns={cycleColumns}
                rows={d.lifecycle.cycles}
                getRowKey={(r) => r.period}
                ariaLabel="生命周期周期分页"
              />
              <div className="note">
                这张表直接回答 E3 的子项 (c)：四个周期的冷却截止日都是<strong>周二 09:14</strong>。
                若所有身份的 CD 都落在同一时刻，说明重置窗口<b>按项目算</b>，轮换策略无意义，推广期要转常驻。
              </div>
            </div>
            <div className="card">
              <h3>身份群体 · 冷却截止时刻分布</h3>
              <PaginatedTable
                columns={cdDistColumns}
                rows={d.lifecycle.cdDistribution}
                getRowKey={(r) => r.until}
                ariaLabel="冷却截止分布分页"
              />
              {d.lifecycle.uniformCdSignal && (
                <div className="critbox" style={{ marginTop: 10 }}>
                  <b>按项目算的信号</b>：{d.lifecycle.cdDistribution[0]?.count ?? 0} 个冷却中身份的 CD 全部是同一时刻。
                  若 E3 确认，轮换策略在当前租户不成立。
                </div>
              )}
              <div className="note">试点期这张表是决定推广策略的依据，见调度策略页的决策表。</div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
