// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册；分页数据集模拟器见 data.ts）
import "./data.js";
import { IDENTITY_STATE_LABELS, type IdentityState } from '@jupiter/contracts';
import { useState, type ReactNode } from 'react';

import {
  AdminTokenPrompt,
  MissingDataSource,
  formatLocalDateTime,
  loadPoolDaily,
  loadPoolIdentities,
  loadPoolLifecycleEvents,
  loadPoolState,
  SCHEDULING_QUERY_LIMIT_MAX,
  useAdminSession,
  useDataset,
  type DatasetState,
  type IdentityAdminRow,
  type IdentityAggregateRow,
  type SchedulingEventRow,
  type SchedulingStateRow,
} from '../../api/index.js';
import { PaginatedTable, type Column, type PageSize } from '../../pagination/index.js';
import { SubviewNav, type PageProps } from '../../router/SubviewNav.js';
import { loadPoolCdGap, loadPoolDailyCap } from './data.js';

/**
 * 坐席池页：状态机图 + 六子视图（complete-console-operations task 2.2）。
 *
 * 数据源（mock/live 同键取数，页面不出现数据源分支）：
 * - 在岗/冷却中/冻结：GET /admin/v1/scheduling/state（loadPoolState），状态 chip 与
 *   服务端 state 查询一一对应，翻页与改页长重新请求（limit/offset + 服务端 total）；
 * - 储备：GET /admin/v1/identities（loadPoolIdentities，端点无分页），全量返回后
 *   前端过滤 state=reserve，搜索框只过滤已加载行并显示口径说明；
 * - 通道一日池：台账身份聚合 daily 维度（loadPoolDaily）；
 * - 生命周期：周期事件接 GET /admin/v1/scheduling/events（loadPoolLifecycleEvents，
 *   服务端分页）；CD 截止分布与「按项目算信号」用 data.ts 的 gap loader——live 无
 *   全量聚合端点返回 null，渲染 MissingDataSource，不得用单页数据算总体结论。
 *
 * 诚实占位（design 5.4 禁用矩阵）：后端 DTO 没有的列（槽位、许可、预热、周用量、
 * 时长等）显示「—」；无写端点的动作按钮一律 disabled + title「调度动作端点未提供」，
 * TOS 行「恢复通道（身份不恢复）」语义归告警页 breaker restore。
 */

/** 状态徽标配色（contracts 七态 → 原型 .b-*）。 */
const STATE_TONES: Record<IdentityState, string> = {
  reserve: 'b-reserve',
  cold: 'b-cold',
  warm_idle: 'b-warm',
  busy: 'b-busy',
  rate_limited: 'b-cool',
  cooldown: 'b-cd',
  frozen: 'b-frozen',
};

function stateBadge(state: IdentityState): ReactNode {
  return <span className={`badge ${STATE_TONES[state]}`}>{IDENTITY_STATE_LABELS[state]}</span>;
}

/** 时间单元格：本地时区展示（task 3.3），悬停 title 保留原始 ISO。 */
function timeCell(iso: string): ReactNode {
  return (
    <span className="mono" title={iso}>
      {formatLocalDateTime(iso)}
    </span>
  );
}

/** 无对应写端点的动作按钮（design 5.4 坐席池行）：恒禁用，title 说明原因。 */
function DisabledAction({ label, primary = false }: { label: string; primary?: boolean }) {
  return (
    <button type="button" className={`btn sm${primary ? ' pri' : ''}`} disabled title="调度动作端点未提供">
      {label}
    </button>
  );
}

/** 可点筛选 chip（对应原型 .chip.clickable）。 */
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

/** 数据集渲染闸门（同台账页 DatasetView）：loading/error/auth 三态，401 回凭证输入。 */
function DatasetGate<T>({ state, children }: { state: DatasetState<T>; children: (data: T) => ReactNode }) {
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

// ---------- 在岗（GET /admin/v1/scheduling/state，state=busy/warm_idle/cold/rate_limited 或全部） ----------

/** 在岗子视图的 state chip：与 /scheduling/state 的 state 查询一一对应（全部=不带 state）。 */
const ACTIVE_STATE_FILTERS: readonly (readonly [IdentityState | 'all', string])[] = [
  ['all', '全部状态'],
  ['busy', '忙'],
  ['warm_idle', '暖空闲'],
  ['cold', '冷'],
  ['rate_limited', '限速冷却'],
];

const activeColumns: Column<SchedulingStateRow>[] = [
  {
    key: 'check',
    header: <input type="checkbox" aria-label="全选在岗身份" />,
    render: (r) => <input type="checkbox" aria-label={`选择 ${r.identityId}`} />,
  },
  { key: 'id', header: '身份', cellClass: 'mono', render: (r) => r.identityId },
  // state 行无 slot 字段（tasks 1.6），槽位恒「—」
  { key: 'pod', header: 'Pod / 槽位', render: (r) => <span className="mono">{r.pod ?? '—'} / —</span> },
  { key: 'state', header: '状态', render: (r) => stateBadge(r.state) },
  { key: 'inflight', header: '在途回合', cellClass: 'mono', render: (r) => (r.inflight === null ? '—' : String(r.inflight)) },
  { key: 'max', header: '最大并发', cellClass: 'mono', render: (r) => (r.maxConcurrency === null ? '—' : String(r.maxConcurrency)) },
  {
    key: 'models',
    header: '允许模型',
    render: (r) => (r.allowedModels === null ? <span className="mono">—</span> : <span className="mono">{r.allowedModels.join(', ')}</span>),
  },
  // 本周额度需台账 weekly 聚合、在岗时长需周期事件推算，接线前「—」（承接 complete-ledger-pipeline）
  { key: 'week', header: '本周额度', cellClass: 'mono', render: () => '—' },
  { key: 'duration', header: '在岗时长', cellClass: 'mono', render: () => '—' },
  { key: 'err', header: '末次错误分类', render: (r) => (r.lastErrorClass === null ? '—' : <span className="mono">{r.lastErrorClass}</span>) },
  { key: 'cd', header: '冷却截止', render: (r) => (r.cooldownUntil === null ? '—' : timeCell(r.cooldownUntil)) },
  {
    key: 'action',
    header: '动作',
    render: (r) => (r.state === 'rate_limited' ? <DisabledAction label="解除" /> : <DisabledAction label="提前换" />),
  },
];

/** 在岗子视图：chip→state 查询 + 通道精确过滤 + 服务端分页（limit≤200，total 取响应）。 */
function ActiveSubview() {
  const session = useAdminSession();
  const [filter, setFilter] = useState<IdentityState | 'all'>('all');
  const [channelDraft, setChannelDraft] = useState('');
  const [channel, setChannel] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(5);

  const state = filter === 'all' ? undefined : filter;
  const channelId = channel.trim().length > 0 ? channel.trim() : undefined;
  const result = useDataset(
    (signal) =>
      loadPoolState(
        {
          limit: pageSize,
          offset: (page - 1) * pageSize,
          ...(state !== undefined ? { state } : {}),
          ...(channelId !== undefined ? { channel: channelId } : {}),
        },
        signal,
      ),
    [filter, channel, page, pageSize, session.credentialVersion],
  );

  /** 受控输入的提交时机：Enter 或失焦，避免每个按键发一次查询。 */
  const commitChannel = () => {
    const next = channelDraft.trim();
    if (next !== channel) {
      setChannel(next);
      setPage(1);
    }
  };
  const applyFilter = (key: IdentityState | 'all') => {
    if (key !== filter) {
      setFilter(key);
      setPage(1);
    }
  };
  const clearFilters = () => {
    setFilter('all');
    setChannelDraft('');
    setChannel('');
    setPage(1);
  };

  return (
    <div>
      <div className="toolbar">
        {ACTIVE_STATE_FILTERS.map(([key, label]) => (
          <FilterChip key={key} label={label} on={filter === key} onSelect={() => applyFilter(key)} />
        ))}
        {/* chip 不带计数：state 端点无分组 count，总数以分页器「共 N 条」为准，禁止用当前页行数冒充 */}
        <span style={{ color: 'var(--muted)' }}>通道</span>
        <input
          aria-label="通道精确过滤"
          placeholder="精确匹配，留空不过滤"
          value={channelDraft}
          onChange={(e) => setChannelDraft(e.target.value)}
          onBlur={commitChannel}
          onKeyDown={(e) => e.key === 'Enter' && commitChannel()}
        />
        <span className="sp" />
        <DisabledAction label="批量移入冷却" />
        <DisabledAction label="锁定" />
        <DisabledAction label="+ 登入储备身份" primary />
      </div>
      <div className="card">
        <DatasetGate state={result}>
          {(d) => (
            <>
              {d.rows.length === 0 && (
                <div className="note" role="status">
                  当前筛选下无身份
                  {(filter !== 'all' || channelId !== undefined) && (
                    <button type="button" className="btn sm" style={{ marginLeft: 8 }} onClick={clearFilters}>
                      清除筛选
                    </button>
                  )}
                </div>
              )}
              <PaginatedTable
                columns={activeColumns}
                rows={d.rows}
                getRowKey={(r) => r.identityId}
                filterKey={`${filter}:${channelId ?? ''}`}
                emptyText="当前筛选下无身份"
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
                ariaLabel="在岗身份分页"
              />
            </>
          )}
        </DatasetGate>
        <div className="note">
          本视图仅适用通道二周池；通道一日池见「通道一日池」。<b>本周额度</b>列需台账 weekly 聚合、
          <b>在岗时长</b>列需周期事件推算，接线前显示「—」（承接 complete-ledger-pipeline）；
          <b>槽位</b>字段 state 端点未提供。5 小时桶待 E3 确认，暂不设列。
          行内「提前换 / 解除」与工具栏批量动作无调度动作端点，接线前禁用。
        </div>
      </div>
    </div>
  );
}

// ---------- 通道一日池（台账身份聚合 daily 维度 + gap loader 的 cap） ----------

/** 日池行：台账聚合行 joined 单身份日上限（live 无来源为 null）。 */
type DailyRow = IdentityAggregateRow & { cap: number | null };

const dailyColumns: Column<DailyRow>[] = [
  { key: 'id', header: '身份', cellClass: 'mono', render: (r) => r.identityId },
  { key: 'window', header: '窗口', cellClass: 'mono', render: (r) => <span title={r.windowStart}>{r.windowStart.slice(0, 10)}</span> },
  { key: 'used', header: '今日次数', cellClass: 'mono', render: (r) => `${r.queryCount} / ${r.cap ?? '—'}` },
  {
    key: 'pct',
    header: '使用率',
    render: (r) => {
      if (r.cap === null || r.cap === 0) return <span className="mono">—</span>;
      const pct = Math.min(100, Math.round((r.queryCount / r.cap) * 100));
      const tone = pct >= 100 ? 'bad' : pct >= 75 ? 'warn' : 'ok';
      return (
        <>
          <span className="bar inline"><i className={tone} style={{ width: `${pct}%` }} /></span> {pct}%
        </>
      );
    },
  },
  { key: 'sessions', header: '会话', cellClass: 'mono', render: (r) => String(r.attemptsCount) },
  { key: 'rate429', header: '429', cellClass: 'mono', render: (r) => String(r.status429Count) },
  // 恢复时刻待 E8；「可用/耗尽」状态列删除：无 cap 来源时无法判定，不冒充
  { key: 'recovery', header: '恢复', cellClass: 'mono', render: () => '—' },
];

function DailySubview() {
  const session = useAdminSession();
  const rowsState = useDataset((signal) => loadPoolDaily(signal), [session.credentialVersion]);
  const capState = useDataset(() => loadPoolDailyCap(), [session.credentialVersion]);
  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        通道一 · 日池活跃集合 <span className="ref">生产设计篇 §6.3 · 不占槽位，按日计次轮换 · 估算</span>
      </h2>
      <div className="toolbar">
        <span className="chip on">台账 daily 聚合</span>
        <span className="note" style={{ margin: 0 }}>口径可切换：上游硬限 200 / 均衡目标，E8 定案后切换</span>
      </div>
      <div className="card">
        <DatasetGate state={rowsState}>
          {(rows) => (
            <DatasetGate state={capState}>
              {(caps) => {
                const dailyRows: DailyRow[] = rows.map((r) => ({ ...r, cap: caps?.[r.identityId] ?? null }));
                return (
                  <>
                    {dailyRows.length === 0 && <div className="note" role="status">今日暂无日池台账行</div>}
                    <PaginatedTable
                      columns={dailyColumns}
                      rows={dailyRows}
                      getRowKey={(r) => `${r.identityId}:${r.model}`}
                      ariaLabel="日池身份分页"
                    />
                  </>
                );
              }}
            </DatasetGate>
          )}
        </DatasetGate>
        <div className="note">
          活跃身份下限 = 需求 ÷（daily_cap × 目标使用率 r），随当日需求伸缩，低谷回收回共享储备。
          次数 / 会话 / 429 取台账 daily 聚合（估算口径，E8 前未经真实额度校准）；
          <b>日上限（cap）</b>仅在容量配置 daily_pool.dailyCap 有值时投影，本页无容量配置来源，
          live 显示「—」；<b>恢复</b>时刻待 E8 定案。当日耗尽只停派新会话，已开始会话跑完。
        </div>
      </div>
    </div>
  );
}

// ---------- 储备（GET /admin/v1/identities 全量返回 + 前端过滤） ----------

const reserveColumns: Column<IdentityAdminRow>[] = [
  {
    key: 'check',
    header: <input type="checkbox" aria-label="全选储备身份" />,
    render: (r) => <input type="checkbox" aria-label={`选择 ${r.identityId}`} />,
  },
  { key: 'id', header: '身份', cellClass: 'mono', render: (r) => r.identityId },
  { key: 'channel', header: '通道', cellClass: 'mono', render: (r) => r.channel },
  { key: 'state', header: '状态', render: (r) => (r.state === null ? '—' : stateBadge(r.state)) },
  // 类型/部门/许可/预热/标签无 IdentityDto 字段（tasks 1.6，承接 add-seat-pool-scheduling）
  { key: 'kind', header: '类型', render: () => '—' },
  { key: 'dept', header: '部门', render: () => '—' },
  { key: 'license', header: '许可到期', cellClass: 'mono', render: () => '—' },
  { key: 'lastCd', header: '上次冷却截止', render: (r) => (r.cooldownUntil === null ? '—' : timeCell(r.cooldownUntil)) },
  { key: 'exhausted', header: '历史用满次数', cellClass: 'mono', render: () => '—' },
  { key: 'warmup', header: '预热验证', render: () => '—' },
  { key: 'tags', header: '标签', render: () => '—' },
  { key: 'project', header: '项目', cellClass: 'mono', render: (r) => r.projectRef },
  { key: 'notes', header: '备注', render: (r) => (r.notes === null ? '—' : r.notes) },
  { key: 'createdAt', header: '登记时间', render: (r) => timeCell(r.createdAt) },
];

function ReserveSubview() {
  const session = useAdminSession();
  const result = useDataset((signal) => loadPoolIdentities(signal), [session.credentialVersion]);
  const [query, setQuery] = useState('');
  return (
    <div>
      <div className="toolbar">
        <span className="chip on">储备队列</span>
        <span style={{ color: 'var(--muted)' }}>筛选</span>
        <input
          className="chip"
          style={{ padding: '3px 10px' }}
          placeholder="身份 / 通道 / 项目 / 备注"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="储备筛选"
        />
        <span className="sp" />
        <DisabledAction label="批量登记" />
        <DisabledAction label="导出" />
        <DisabledAction label="登入下一个空槽" primary />
      </div>
      <div className="card">
        <DatasetGate state={result}>
          {(identities) => {
            // /identities 无服务端搜索与 state 过滤：全量返回后前端筛储备态，再按关键字过滤。
            const reserveRows = identities.filter((r) => r.state === 'reserve');
            const q = query.trim();
            const filtered = reserveRows.filter(
              (r) =>
                !q ||
                r.identityId.includes(q) ||
                r.channel.includes(q) ||
                r.projectRef.includes(q) ||
                (r.notes ?? '').includes(q),
            );
            return (
              <>
                {q !== '' && (
                  <div className="note" role="status">
                    仅过滤已加载 {reserveRows.length} 条（/identities 无服务端搜索，口径为全量返回后的前端过滤）
                  </div>
                )}
                {filtered.length === 0 && (
                  <div className="note" role="status">
                    当前筛选下无储备身份
                    {q !== '' && (
                      <button type="button" className="btn sm" style={{ marginLeft: 8 }} onClick={() => setQuery('')}>
                        清除筛选
                      </button>
                    )}
                  </div>
                )}
                <PaginatedTable
                  columns={reserveColumns}
                  rows={filtered}
                  getRowKey={(r) => r.identityId}
                  filterKey={q}
                  emptyText="当前筛选下无储备身份"
                  ariaLabel="储备身份分页"
                />
              </>
            );
          }}
        </DatasetGate>
        <div className="note">
          储备队列<b>两通道共享</b>：通道二登入与通道一活跃集合补员都从这里取，出票按跨账（日池次数 + 周池美元）近期使用率均衡取用。
          <b>类型 / 部门 / 许可到期 / 历史用满次数 / 预热验证 / 标签</b>六列 IdentityDto 未提供
          （缺口登记 tasks 1.6，承接 add-seat-pool-scheduling），接线前显示「—」；
          历史用满次数是轮换策略的核心指标，补齐前按「—」对待，不得以备注冒充。
        </div>
      </div>
    </div>
  );
}

// ---------- 冷却中（GET /admin/v1/scheduling/state?state=cooldown） ----------

const cooldownColumns: Column<SchedulingStateRow>[] = [
  { key: 'id', header: '身份', cellClass: 'mono', render: (r) => r.identityId },
  { key: 'cd', header: '冷却截止', render: (r) => (r.cooldownUntil === null ? '—' : timeCell(r.cooldownUntil)) },
  { key: 'state', header: '状态', render: (r) => stateBadge(r.state) },
  { key: 'err', header: '末次错误分类', render: (r) => (r.lastErrorClass === null ? '—' : <span className="mono">{r.lastErrorClass}</span>) },
  // 退出时刻/原因/消耗/CD 来源需 events + 台账关联（design 2 坐席池·冷却中），接线前「—」
  { key: 'exitedAt', header: '退出时间', cellClass: 'mono', render: () => '—' },
  { key: 'reason', header: '退出原因', render: () => '—' },
  { key: 'consumed', header: '本周期消耗', cellClass: 'mono', render: () => '—' },
  { key: 'cdSource', header: 'CD 来源', render: () => '—' },
];

function CooldownSubview() {
  const session = useAdminSession();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(5);
  const result = useDataset(
    (signal) => loadPoolState({ limit: pageSize, offset: (page - 1) * pageSize, state: 'cooldown' }, signal),
    [page, pageSize, session.credentialVersion],
  );
  return (
    <div>
      <div className="card">
        <DatasetGate state={result}>
          {(d) => (
            <>
              {d.rows.length === 0 && <div className="note" role="status">当前没有冷却中的身份</div>}
              <PaginatedTable
                columns={cooldownColumns}
                rows={d.rows}
                getRowKey={(r) => r.identityId}
                emptyText="当前没有冷却中的身份"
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
                ariaLabel="冷却身份分页"
              />
            </>
          )}
        </DatasetGate>
        <div className="note">
          本视图仅适用通道二周池；通道一日池耗尽次日自动恢复，不进本视图。
          <b>退出时间 / 退出原因 / 本周期消耗 / CD 来源</b>需调度事件与台账关联
          （承接 complete-ledger-pipeline），E3 前 reset_time 口径未校准，接线前显示「—」；
          冷却截止后先经一次 <span className="mono">agy -p</span> 预热请求验证额度确已恢复，再回储备。
        </div>
      </div>
    </div>
  );
}

// ---------- 冻结（GET /admin/v1/scheduling/state?state=frozen + tos_frozen / events 关联） ----------

const frozenColumns: Column<SchedulingStateRow & FrozenJoin>[] = [
  { key: 'id', header: '身份', cellClass: 'mono', render: (r) => r.identityId },
  {
    key: 'type',
    header: '冻结类型',
    render: (r) =>
      r.tosFrozen === undefined ? (
        '—'
      ) : r.tosFrozen ? (
        <span className="badge b-locked">条款 403（TOS）</span>
      ) : (
        <span className="badge b-frozen">管理员锁定</span>
      ),
  },
  { key: 'triggeredAt', header: '触发时间', render: (r) => (r.triggeredAt === undefined ? '—' : timeCell(r.triggeredAt)) },
  { key: 'triggerReason', header: '原因', render: (r) => r.triggerReason ?? '—' },
  // 凭据卷与 Google 会话后端永不暴露（design 2 坐席池·冻结），恒「—」，不伪造吊销状态
  { key: 'credentialVolume', header: '凭据卷', render: () => '—' },
  { key: 'googleSession', header: 'Google 会话', render: () => '—' },
  {
    key: 'action',
    header: '动作',
    render: (r) =>
      r.tosFrozen ? (
        // TOS 行恢复语义归告警页 breaker restore（身份不恢复）
        <DisabledAction label="恢复通道（身份不恢复）" primary />
      ) : (
        <>
          <DisabledAction label="解锁" /> <DisabledAction label="回收站" />
        </>
      ),
  },
];

/** 冻结行的关联信息：类型来自 /identities 的 tos_frozen，触发时间/原因来自冻结事件。 */
interface FrozenJoin {
  /** undefined = 身份列表还没关联上（显示「—」）。 */
  tosFrozen?: boolean;
  triggeredAt?: string;
  triggerReason?: string | null;
}

/** 冻结类事件候选：kind 词汇开放，按常见冻结 kind 与 after_state 识别。 */
function isFreezeEvent(e: SchedulingEventRow): boolean {
  return e.afterState === 'frozen' || e.kind.endsWith('_403') || e.kind.includes('frozen') || e.kind === 'admin_locked';
}

/**
 * 该身份最近一次冻结事件：仿 live-scheduling.ts latestEventOfKind 的「探 total
 * 再取末页」取数——事件流按 event_id 升序，身份事件超一页时最新事件只在末页，
 * 从首页往后翻会取到最老的冻结事件。冻结类 kind 是开放词汇（见 isFreezeEvent），
 * 不能单 kind 服务端过滤，末页（至多 SCHEDULING_QUERY_LIMIT_MAX 条）取回后页内挑。
 */
async function latestFreezeEvent(identityId: string, signal?: AbortSignal): Promise<SchedulingEventRow | null> {
  const probe = await loadPoolLifecycleEvents({ limit: 1, offset: 0, identityId }, signal);
  if (probe.total === 0) return null;
  const take = Math.min(probe.total, SCHEDULING_QUERY_LIMIT_MAX);
  const tail = await loadPoolLifecycleEvents({ limit: take, offset: probe.total - take, identityId }, signal);
  const frozen = tail.events.filter(isFreezeEvent);
  return frozen[frozen.length - 1] ?? null;
}

function FrozenSubview() {
  const session = useAdminSession();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(5);
  const result = useDataset(
    (signal) => loadPoolState({ limit: pageSize, offset: (page - 1) * pageSize, state: 'frozen' }, signal),
    [page, pageSize, session.credentialVersion],
  );
  const identitiesState = useDataset((signal) => loadPoolIdentities(signal), [session.credentialVersion]);
  // 冻结行数少：逐行取该身份最近一次冻结事件（探 total 再取末页，identity_id 精确过滤）做触发时间/原因
  const rows = result.status === 'ready' ? result.data.rows : [];
  const eventsStates = useDataset(
    (signal) => Promise.all(rows.map(async (r) => ({ id: r.identityId, latest: await latestFreezeEvent(r.identityId, signal) }))),
    [rows.map((r) => r.identityId).join(','), session.credentialVersion],
  );
  const tosById = new Map<string, boolean>(
    identitiesState.status === 'ready' ? identitiesState.data.map((r) => [r.identityId, r.tosFrozen]) : [],
  );
  const freezeById = new Map<string, SchedulingEventRow>();
  if (eventsStates.status === 'ready') {
    for (const { id, latest } of eventsStates.data) {
      if (latest !== null) freezeById.set(id, latest);
    }
  }
  const joined = rows.map((r) => ({
    ...r,
    tosFrozen: tosById.get(r.identityId),
    triggeredAt: freezeById.get(r.identityId)?.ts,
    triggerReason: freezeById.get(r.identityId)?.reason ?? null,
  }));
  const tosRow = joined.find((r) => r.tosFrozen === true);
  return (
    <div>
      {tosRow !== undefined && tosRow.triggeredAt !== undefined && (
        <div className="critbox">
          <b>整条通道处于熔断状态</b>。{tosRow.identityId} 于 {formatLocalDateTime(tosRow.triggeredAt)} 收到条款类 403
          （{tosRow.triggerReason ?? '原因未知'}）。所有路由返回 503，需值班确认后恢复通道。该身份永久标记，不恢复；
          恢复通道入口在告警与熔断页。
        </div>
      )}
      <div className="card" style={{ marginTop: tosRow !== undefined ? 12 : 0 }}>
        <DatasetGate state={result}>
          {() => (
            <>
              {rows.length === 0 && <div className="note" role="status">当前没有冻结身份</div>}
              <PaginatedTable
                columns={frozenColumns}
                rows={joined}
                getRowKey={(r) => r.identityId}
                emptyText="当前没有冻结身份"
                server={{
                  page,
                  pageSize,
                  total: result.status === 'ready' ? result.data.total : 0,
                  onPageChange: setPage,
                  onPageSizeChange: (size) => {
                    setPageSize(size);
                    setPage(1);
                  },
                }}
                ariaLabel="冻结身份分页"
              />
            </>
          )}
        </DatasetGate>
        <div className="note">
          两种冻结分开建模：条款 403 是自动触发、身份永久标记；管理员锁定是人工触发、跨冷却周期不恢复，可解锁。
          冻结类型按 <span className="mono">/identities</span> 的 <span className="mono">tos_frozen</span> 关联；
          触发时间 / 原因取该身份调度事件里最近的冻结类事件，缺则「—」。
          <b>凭据卷</b>与<b>Google 会话</b>两列后端永不暴露，恒「—」，吊销状态以人工核录为准。
        </div>
      </div>
    </div>
  );
}

// ---------- 生命周期（调度事件分页 + gap loader 的 CD 分布） ----------

const eventColumns: Column<SchedulingEventRow>[] = [
  { key: 'ts', header: '时间', render: (r) => timeCell(r.ts) },
  { key: 'id', header: '事件 ID', cellClass: 'mono', render: (r) => String(r.eventId) },
  { key: 'identity', header: '身份', cellClass: 'mono', render: (r) => r.identityId ?? '—' },
  { key: 'kind', header: '事件类型', cellClass: 'mono', render: (r) => r.kind },
  { key: 'reason', header: '原因', render: (r) => r.reason ?? '—' },
  { key: 'transition', header: '状态迁移', cellClass: 'mono', render: (r) => (r.beforeState === null && r.afterState === null ? '—' : `${r.beforeState ?? '—'} → ${r.afterState ?? '—'}`) },
  // 周期消耗 / 在岗时长需台账周期聚合（承接 complete-ledger-pipeline），详情列显示「—」
  { key: 'details', header: '详情', render: () => '—' },
];

function LifecycleSubview() {
  const session = useAdminSession();
  const [identityDraft, setIdentityDraft] = useState('');
  const [identity, setIdentity] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(5);
  const identityId = identity.trim().length > 0 ? identity.trim() : undefined;
  const result = useDataset(
    (signal) =>
      loadPoolLifecycleEvents(
        { limit: pageSize, offset: (page - 1) * pageSize, ...(identityId !== undefined ? { identityId } : {}) },
        signal,
      ),
    [identity, page, pageSize, session.credentialVersion],
  );
  const cdGapState = useDataset(() => loadPoolCdGap(), [session.credentialVersion]);

  const commitIdentity = () => {
    const next = identityDraft.trim();
    if (next !== identity) {
      setIdentity(next);
      setPage(1);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        单身份生命周期 <span className="ref">调度事件流 · 周期消耗与时长待台账聚合</span>
      </h2>
      <div className="grid g2even">
        <div className="card">
          <div className="toolbar" style={{ marginTop: 0 }}>
            <span style={{ color: 'var(--muted)' }}>按身份过滤</span>
            <input
              aria-label="身份 ID 精确过滤"
              placeholder="精确匹配，留空看全部事件"
              value={identityDraft}
              onChange={(e) => setIdentityDraft(e.target.value)}
              onBlur={commitIdentity}
              onKeyDown={(e) => e.key === 'Enter' && commitIdentity()}
            />
          </div>
          <DatasetGate state={result}>
            {(d) => (
              <>
                {d.events.length === 0 && (
                  <div className="note" role="status">
                    当前筛选下无调度事件
                    {identityId !== undefined && (
                      <button
                        type="button"
                        className="btn sm"
                        style={{ marginLeft: 8 }}
                        onClick={() => {
                          setIdentityDraft('');
                          setIdentity('');
                          setPage(1);
                        }}
                      >
                        清除筛选
                      </button>
                    )}
                  </div>
                )}
                <PaginatedTable
                  columns={eventColumns}
                  rows={d.events}
                  getRowKey={(r) => String(r.eventId)}
                  emptyText="当前筛选下无调度事件"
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
                  ariaLabel="生命周期事件分页"
                />
              </>
            )}
          </DatasetGate>
          <div className="note">
            事件按 <span className="mono">event_id</span> 升序分页；「详情」列的周期消耗 / 在岗时长需台账周期聚合
            （承接 complete-ledger-pipeline），接线前显示「—」。
          </div>
        </div>
        <div className="card">
          <h3>身份群体 · 冷却截止时刻分布</h3>
          <DatasetGate state={cdGapState}>
            {(gap) =>
              gap === null ? (
                <MissingDataSource
                  title="冷却截止时刻分布与按项目算信号"
                  reason="全量 CD 截止分布聚合端点缺失，禁止用单页 state/events 数据计算总体同刻结论"
                  source="seat-router 调度 API（承接 complete-ledger-pipeline / add-seat-pool-scheduling）"
                />
              ) : (
                <>
                  <table>
                    <thead>
                      <tr>
                        <th>冷却截止</th>
                        <th>身份数</th>
                        <th>含义</th>
                      </tr>
                    </thead>
                    <tbody>
                      {gap.cdDistribution.map((r) => (
                        <tr key={r.until}>
                          <td className="mono">{r.until}</td>
                          <td className="mono">{r.count}</td>
                          <td>{r.meaning}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {gap.uniformCdSignal && (
                    <div className="critbox" style={{ marginTop: 10 }}>
                      <b>按项目算的信号</b>：{gap.cdDistribution[0]?.count ?? 0} 个冷却中身份的 CD 全部是同一时刻。
                      若 E3 确认，轮换策略在当前租户不成立。
                    </div>
                  )}
                  <div className="note">试点期这张表是决定推广策略的依据，见调度策略页的决策表。</div>
                </>
              )
            }
          </DatasetGate>
        </div>
      </div>
    </div>
  );
}

/** 坐席池页：状态机图 + 六子视图（在岗、日池、储备、冷却、冻结、生命周期）。 */
export function PoolPage({ view, navigate }: PageProps) {
  const current = view ?? 'active';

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

      <SubviewNav tab="pool" active={current} onSelect={(v) => navigate('pool', v)} />

      {current === 'active' && <ActiveSubview />}
      {current === 'dailypool' && <DailySubview />}
      {current === 'reserve' && <ReserveSubview />}
      {current === 'cooldown' && <CooldownSubview />}
      {current === 'frozen' && <FrozenSubview />}
      {current === 'lifecycle' && <LifecycleSubview />}
    </>
  );
}
