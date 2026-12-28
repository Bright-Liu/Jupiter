// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { useEffect, useState, type ReactNode } from 'react';

import { IDENTITY_STATE_LABELS, type IdentityState } from '@jupiter/contracts';
import {
  AdminTokenPrompt,
  CAPACITY_EVENT_KINDS,
  describeAdminError,
  formatLocalClock,
  formatLocalDateTime,
  getApiMode,
  loadCapacityEventPage,
  loadCapacityRecommendations,
  loadCapacitySummary,
  loadDrains,
  loadPoolDaily,
  patchCapacityConfig,
  submitDrain,
  submitPodScaleEvent,
  useAdminSession,
  useDataset,
  type CapacityConfig,
  type CapacityConfigPatch,
  type CapacityEvent,
  type CapacityEventsQuery,
  type CapacitySummary,
  type CapacitySummaryResponse,
  type DatasetState,
  type DrainRequestBody,
  type DrainTask,
  type IdentityAggregateRow,
  type RecommendationItem,
} from '../../api/index.js';
import { PaginatedTable, type Column, type PageSize } from '../../pagination/index.js';

import { mockCapacityActions, type CapacityActions } from './data.js';

/**
 * 容量与弹性页（complete-console-operations task 2.4，design 4.4 / 5.4）。
 *
 * 数据块全部走数据集式取数（api/console-data.ts），页面只认投影行类型与
 * useDataset 状态，不区分数据源：控制卡与压力卡接 GET /admin/v1/capacity
 * （capacity:summary），建议条接 /capacity/recommendations，排空表接
 * /capacity/drain，变更记录接 /capacity/events 服务端分页，日池卡复用台账
 * daily 聚合（pool:daily）。快照没有的指标（TTFT、缓存占比、重建率、周转率）
 * 显示「—」并注明待 E7，不回退 fixtures 演示值。
 *
 * 写操作集（无数据集机制）与 CallersPage 的 CallersActions 同款按数据源选用：
 * live 直接包 api/live-capacity.ts 的三个写端点，mock 用 data.ts 的
 * mockCapacityActions（类型见 data.ts CapacityActions）。
 */
const liveCapacityActions: CapacityActions = {
  applyConfig: (patch) => patchCapacityConfig(patch),
  submitDrain: (body) => submitDrain(body),
  submitPodScale: (reason) => submitPodScaleEvent(reason),
};

/** 两段式确认待确认态无后续操作时的自动复位时长。 */
const CONFIRM_RESET_MS = 5000;

/** Pod 排空默认时限（毫秒），与服务端 zod 缺省一致。 */
const DEFAULT_DRAIN_TIMEOUT_MS = 60000;

/** auto 分段按钮的门控说明：只写后端现状与错误码，不硬编码放开日期。 */
const AUTO_GATED_TITLE = 'E4/E7 校准未完成：后端对 mode=auto 返回 400 invalid_capacity_params，校准完成后按服务端能力放开';
/** off/manual 分段按钮的回显说明。 */
const MODE_READBACK_TITLE = '模式由服务端容量配置决定，此处仅回显 config.mode';
/** 取消排空的禁用原因：端点缺失（design 4.4 / tasks 1.6）。 */
const CANCEL_DRAIN_TITLE = '后端尚未提供取消排空端点（承接 complete-capacity-runtime）';

/** 七态徽标配色（与坐席池页一致）。 */
const STATE_TONES: Record<IdentityState, string> = {
  reserve: 'b-reserve',
  cold: 'b-cold',
  warm_idle: 'b-warm',
  busy: 'b-busy',
  rate_limited: 'b-cool',
  cooldown: 'b-cd',
  frozen: 'b-frozen',
};

/** 容量事件五类 kind 的中文文案与徽标色调（design 4.4 变更记录）。 */
const CAPACITY_KIND_META: Record<string, { label: string; tone: string }> = {
  capacity_config_updated: { label: '配置调整', tone: 'b-cool' },
  pod_scale_requested: { label: 'Pod 扩容申请', tone: 'b-warm' },
  drain_requested: { label: '排空受理', tone: 'b-busy' },
  drain_finished: { label: '排空完成', tone: 'b-warm' },
  drain_timeout: { label: '排空超时', tone: 'b-frozen' },
};

/** 排空任务状态词 → 中文与色调（状态机：draining/completed/timeout）。 */
const DRAIN_STATUS_META: Record<string, { label: string; tone: string }> = {
  draining: { label: '排空中', tone: 'b-busy' },
  completed: { label: '已完成', tone: 'b-warm' },
  timeout: { label: '已超时', tone: 'b-frozen' },
};

/** 调整判定表：页内常量（design 第 2 节「容量 · 调整判定表」），mock/live 一致。 */
const ADJUST_RULES: {
  signal: string;
  scaleUp: string;
  scaleDown: string;
  duration: string;
  action: string;
  actionTone: string;
}[] = [
  { signal: '排队深度', scaleUp: '> 0', scaleDown: '= 0', duration: '扩容 3m / 缩容 20m', action: '触发扩容', actionTone: 'b-cool' },
  { signal: '派单等待 p95', scaleUp: '> 5s', scaleDown: '正常', duration: '3m / 20m', action: '触发扩容', actionTone: 'b-cool' },
  { signal: '槽位并发利用率', scaleUp: '> 80% 且暖空闲不足', scaleDown: '< 30%', duration: '3m / 20m', action: '辅助证据', actionTone: 'b-cool' },
  { signal: '首分片 TTFT p95', scaleUp: '恶化时辅助判断', scaleDown: '正常', duration: '同上', action: '未越线', actionTone: 'b-warm' },
  { signal: '上游 5xx / 配额 429', scaleUp: '异常升高时停止扩缩容，先按上游故障处理', scaleDown: '—', duration: '5m', action: '正常', actionTone: 'b-warm' },
  { signal: '粘滞保持率', scaleUp: '—', scaleDown: '< 99.5% 停止缩容', duration: '15m', action: '低于目标，禁止缩容', actionTone: 'b-cool' },
  { signal: '缓存 token 占比', scaleUp: '—', scaleDown: '较基线下降 > 5pp 停止缩容', duration: '15m', action: '未触发', actionTone: 'b-warm' },
  { signal: '可登入储备', scaleUp: '不足一个步长时停止', scaleDown: '—', duration: '实时', action: '充足', actionTone: 'b-warm' },
];

/**
 * 数据集渲染闸门（与 RequestsPage 同款）：loading/error 态。401 时传输层已清
 * 凭证，这里渲染凭证输入组件；其余失败按管理面文案表呈现，不渲染半截数据。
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

/** 时间单元格：本地时区时钟，悬停 title 保留原始 ISO（task 3.3）。 */
function clockCell(iso: string): ReactNode {
  return (
    <span className="mono" title={iso}>
      {formatLocalClock(iso)}
    </span>
  );
}

/** 日期时间单元格：本地时区，悬停 title 保留原始 ISO。 */
function dateTimeCell(iso: string): ReactNode {
  return (
    <span className="mono" title={iso}>
      {formatLocalDateTime(iso)}
    </span>
  );
}

/** 统计卡：value 为「—」时 dashTitle 说明缺源原因（悬停可见）。 */
function StatCard({
  value,
  sub,
  tone,
  dashTitle,
  badge,
  badgeTitle,
}: {
  value: string;
  sub: string;
  tone?: 'ok' | 'warn' | 'bad';
  dashTitle?: string;
  badge?: string;
  badgeTitle?: string;
}) {
  const color = tone === 'warn' ? '#b45309' : tone === 'bad' ? '#b91c1c' : tone === 'ok' ? '#15803d' : undefined;
  return (
    <div className="card stat">
      <div className="num" style={color ? { color } : undefined} title={dashTitle}>
        {value}
      </div>
      <div className="sub">
        {sub}
        {badge !== undefined && (
          <span className="badge b-cd" style={{ marginLeft: 6 }} title={badgeTitle}>
            {badge}
          </span>
        )}
      </div>
    </div>
  );
}

/** 毫秒 → 分钟文案（冷却/评估间隔展示）。 */
function minutesOf(ms: number): string {
  return `${Math.round(ms / 60000)} 分钟`;
}

/** 桩源注记角标：data_quality 值非 ok 时给出「桩数据」徽标，title 放原始注记。 */
function stubBadge(annotation: string): { badge?: string; badgeTitle?: string } {
  return annotation === 'ok' ? {} : { badge: '桩数据', badgeTitle: annotation };
}

/** 控制卡：config 十五字段 + 快照当前值；config=null 显示初始化空态不回退假数字。 */
function ControlCard({
  data,
  canWrite,
  busy,
  targetText,
  onTargetChange,
  applyReason,
  onApplyReasonChange,
  canApply,
  hint,
  onApply,
  error,
}: {
  data: CapacitySummaryResponse;
  canWrite: boolean;
  busy: boolean;
  targetText: string | null;
  onTargetChange: (value: string) => void;
  applyReason: string;
  onApplyReasonChange: (value: string) => void;
  canApply: boolean;
  hint: string | null;
  onApply: () => void;
  error: string | null;
}) {
  const { snapshot, config } = data;
  if (config === null) {
    return (
      <div className="warnbox" data-testid="config-unset" role="status">
        <b>容量配置未初始化</b>
        <div className="note" style={{ margin: 0 }}>
          服务端尚未写入容量配置（config=null），激活目标、上限与步长没有可显示的值；
          下方快照数字仍是实测读数。不回退任何演示数字。
        </div>
      </div>
    );
  }
  return (
    <div className="card">
      <div className="toolbar" style={{ marginBottom: 10 }}>
        <span style={{ color: 'var(--muted)' }}>调整模式</span>
        <div className="seg" role="group" aria-label="调整模式">
          <button type="button" disabled className={config.mode === 'off' ? 'active' : ''} title={MODE_READBACK_TITLE}>
            关闭自动
          </button>
          <button type="button" disabled className={config.mode === 'manual' ? 'active' : ''} title={MODE_READBACK_TITLE}>
            人工
          </button>
          <button type="button" disabled className={config.mode === 'auto' ? 'active' : ''} title={AUTO_GATED_TITLE} data-testid="mode-auto">
            自动
          </button>
        </div>
        <span className="chip on">只调整激活身份数</span>
        <span className="sp" />
        <span className="note" style={{ margin: 0 }}>
          配置 v{config.version} · {config.updatedBy} 更新于 {dateTimeCell(config.updatedAt)}
        </span>
      </div>
      <div className="note" style={{ margin: '0 0 10px' }}>
        自动模式在 E4/E7 校准完成前被后端拒绝（400 invalid_capacity_params），「自动」按钮恒禁用；Pod 副本由 HPA / SRE 管理。
      </div>
      <div className="grid g4">
        <div>
          <h3>激活身份目标</h3>
          <input
            className="chip"
            style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }}
            value={targetText ?? String(config.activeTarget)}
            onChange={(e) => onTargetChange(e.target.value)}
            placeholder={String(config.activeTarget)}
            aria-label="激活身份目标"
            disabled={!canWrite}
          />
          <div className="note">
            当前实际在岗 {snapshot.actualActive} / 物理槽位 {snapshot.slotCapacity.total} · 上限 {config.maxActiveIdentities}
          </div>
        </div>
        <div>
          <h3>坐席号硬上限</h3>
          <input
            className="chip"
            style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }}
            value={String(config.maxActiveIdentities)}
            readOnly
            aria-label="坐席号硬上限"
          />
          <div className="note">
            <b>不会自动突破</b>，防止一次使用过多坐席
          </div>
        </div>
        <div>
          <h3>每小时新登入上限</h3>
          <input
            className="chip"
            style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }}
            value={String(config.maxNewLoginsPerHour)}
            readOnly
            aria-label="每小时新登入上限"
          />
          <div className="note">
            本小时已登入 {snapshot.loginsLastHour}
            {stubBadge(snapshot.dataQuality.logins) && (
              <span className="badge b-cd" style={{ marginLeft: 6 }} title={snapshot.dataQuality.logins}>
                桩数据
              </span>
            )}
            ，登入失败率{' '}
            {snapshot.loginFailureRate === null ? '—' : `${(snapshot.loginFailureRate * 100).toFixed(1)}%`}
          </div>
        </div>
        <div>
          <h3>单次扩容步长 / 冷却</h3>
          <input
            className="chip"
            style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }}
            value={`+${config.scaleUpStepMax} / -${config.scaleDownStepMax}`}
            readOnly
            aria-label="单次扩容步长与冷却"
          />
          <div className="note">
            扩容冷却 {minutesOf(config.scaleUpCooldownMs)} · 缩容冷却 {minutesOf(config.scaleDownCooldownMs)} · 评估间隔{' '}
            {minutesOf(config.evaluationIntervalMs)}
          </div>
        </div>
      </div>
      <div className="toolbar" style={{ marginTop: 12, flexWrap: 'wrap' }}>
        <input
          className="chip"
          style={{ padding: '6px 10px', width: 240 }}
          value={applyReason}
          onChange={(e) => onApplyReasonChange(e.target.value)}
          placeholder="调整原因（必填，进变更记录）"
          aria-label="调整原因"
          disabled={!canWrite}
        />
        <button
          type="button"
          className="btn pri"
          disabled={!canWrite || busy || !canApply}
          title={canWrite ? undefined : '当前凭证是 ops 只读角色，无权修改容量配置'}
          onClick={onApply}
        >
          {busy ? '提交中…' : '应用激活目标'}
        </button>
        <span className="note" style={{ margin: 0 }}>
          {hint ?? '变更记录操作人、原因、前后值与触发指标'}
        </span>
      </div>
      {error !== null && (
        <div className="critbox" role="alert" style={{ marginTop: 10 }}>
          {error}
        </div>
      )}
      <div className="toolbar" style={{ marginTop: 12, flexWrap: 'wrap' }}>
        <span style={{ color: 'var(--muted)' }}>七态分布</span>
        {(Object.keys(IDENTITY_STATE_LABELS) as IdentityState[]).map((state) => (
          <span key={state} className={`badge ${STATE_TONES[state]}`} title={`state=${state}`}>
            {IDENTITY_STATE_LABELS[state]} {snapshot.stateCounts[state]}
          </span>
        ))}
      </div>
    </div>
  );
}

/** 建议条：action/reason/blocked_by/stop_conditions；「采纳并调到 N」只填输入框。 */
function SuggestionBar({
  item,
  adoptTarget,
  onAdopt,
}: {
  item: RecommendationItem;
  /** 当前目标 + suggested_step；容量配置未加载时为 null（按钮禁用）。 */
  adoptTarget: number | null;
  onAdopt: (target: number) => void;
}) {
  if (item.action === 'hold') {
    return (
      <div className="warnbox" data-testid="suggestion-hold">
        <b>建议：保持当前容量（hold）</b>
        <div>{item.reason}</div>
        {item.stopConditions.length > 0 && (
          <div className="note" style={{ margin: 0 }}>
            停止条件：{item.stopConditions.join('、')}
          </div>
        )}
      </div>
    );
  }
  if (item.action === 'raise_active_target') {
    const blocked = item.blockedBy.filter((check) => !check.ok);
    return (
      <div className="warnbox" data-testid="suggestion-raise">
        <b>建议：激活目标 +{item.suggestedStep}</b>
        <div>{item.reason}</div>
        {blocked.length > 0 ? (
          <div className="note" style={{ margin: 0 }}>
            未通过检查：
            {blocked.map((check) => `${check.code}（${check.reason}）`).join('、')}
          </div>
        ) : (
          <div className="note" style={{ margin: 0 }}>上限检查全部通过。</div>
        )}
        <div style={{ marginTop: 8 }}>
          <button
            type="button"
            className="btn pri sm"
            disabled={adoptTarget === null}
            title={adoptTarget === null ? '容量配置尚未加载，无法计算建议目标' : '仅把建议值填入目标输入框，仍需点「应用激活目标」提交'}
            onClick={() => {
              if (adoptTarget !== null) onAdopt(adoptTarget);
            }}
          >
            {adoptTarget === null ? '采纳建议' : `采纳并调到 ${adoptTarget}`}
          </button>{' '}
          <span className="note">采纳只填入输入框，不直接发写请求；自动模式下由策略执行并受步长与冷却限制</span>
        </div>
      </div>
    );
  }
  const headline =
    item.action === 'use_existing_capacity' ? '建议：沿用现有容量' : '建议：申请 Pod 扩容';
  return (
    <div className="warnbox" data-testid="suggestion-generic">
      <b>{headline}</b>
      <div>{item.reason}</div>
    </div>
  );
}

/** 快照压力与 SLA 卡：只投影快照可得字段，缺失指标恒「—」。 */
function PressureCards({ snapshot }: { snapshot: CapacitySummary }) {
  const utilization =
    snapshot.slotUtilization === null ? '—' : `${Math.round(snapshot.slotUtilization * 100)}%`;
  const cards = [
    <StatCard
      key="queue"
      value={String(snapshot.queueDepth)}
      sub="排队中的新会话"
      tone={snapshot.queueDepth > 0 ? 'warn' : undefined}
      {...stubBadge(snapshot.dataQuality.queue)}
    />,
    <StatCard
      key="dispatch-p95"
      value={snapshot.dispatchWaitP95Ms === null ? '—' : `${(snapshot.dispatchWaitP95Ms / 1000).toFixed(1)}s`}
      sub="派单等待 p95 · 阈值 5s"
      tone={snapshot.dispatchWaitP95Ms !== null && snapshot.dispatchWaitP95Ms > 5000 ? 'warn' : undefined}
    />,
    <StatCard key="util" value={utilization} sub={`槽位并发利用率 · 在途 ${snapshot.inflightTotal}`} tone={snapshot.slotUtilization !== null && snapshot.slotUtilization > 0.8 ? 'warn' : undefined} />,
    <StatCard key="inflight" value={String(snapshot.inflightTotal)} sub="在途回合总数" />,
    <StatCard key="sticky" value={String(snapshot.stickyBindings)} sub="未过期粘滞绑定" />,
    <StatCard key="rebind" value={String(snapshot.rebindsLastHour)} sub="最近一小时重绑次数" />,
    <StatCard key="reserve" value={String(snapshot.reserve)} sub="可登入储备" />,
    <StatCard
      key="login-fail"
      value={snapshot.loginFailureRate === null ? '—' : `${(snapshot.loginFailureRate * 100).toFixed(1)}%`}
      sub="登入失败率（本小时）"
      {...stubBadge(snapshot.dataQuality.logins)}
    />,
    <StatCard
      key="ttft"
      value="—"
      sub="首分片 TTFT p95 · 待 E7 校准"
      dashTitle="TTFT 需要 E7 观测序列，容量快照未提供（complete-capacity-runtime）"
    />,
    <StatCard
      key="cache"
      value="—"
      sub="缓存 token 占比 · 待 E7 基线"
      dashTitle={snapshot.dataQuality.cache}
    />,
    <StatCard
      key="rebuild"
      value="—"
      sub="会话重建率 · 待 E7"
      dashTitle="会话重建率未在快照提供（E7 · complete-capacity-runtime）"
    />,
    <StatCard
      key="turnover"
      value="—"
      sub="身份周转率 · 待 E7"
      dashTitle="周转率需要按槽位的逐日换身份序列（complete-capacity-runtime）"
    />,
  ];
  return (
    <>
      <div className="grid g4">{cards.slice(0, 4)}</div>
      <div className="grid g4" style={{ marginTop: 12 }}>{cards.slice(4, 8)}</div>
      <div className="grid g4" style={{ marginTop: 12 }}>{cards.slice(8)}</div>
      <div className="note">
        数据质量注记——队列：{snapshot.dataQuality.queue} · 登入：{snapshot.dataQuality.logins} · 缓存：
        {snapshot.dataQuality.cache}。快照采集于 {dateTimeCell(snapshot.collectedAt)}。
      </div>
    </>
  );
}

/** 日池统计卡：台账 daily 聚合 + config.daily_pool 可得字段，E8 缺口注明。 */
function DailyPoolCards({
  rows,
  config,
}: {
  rows: IdentityAggregateRow[];
  config: CapacityConfig | null;
}) {
  const activeIdentities = new Set(rows.map((row) => row.identityId)).size;
  const totalQueries = rows.reduce((sum, row) => sum + row.queryCount, 0);
  const pool = config?.dailyPool ?? null;
  return (
    <>
      <div className="grid g4">
        <StatCard value={String(activeIdentities)} sub={`日池活跃身份 · 台账聚合 ${rows.length} 行`} />
        <StatCard value={totalQueries.toLocaleString()} sub="今日查询次数 · 台账 query_count 合计" />
        <StatCard
          value={pool === null ? '—' : String(pool.dailyCap)}
          sub="单身份日上限 · 口径待 E8"
          dashTitle={pool === null ? 'config.daily_pool 未设置（E8 校准前语义，add-seat-pool-scheduling 5.5）' : undefined}
        />
        <StatCard
          value={pool === null ? '—' : `${Math.round(pool.targetRatio * 100)}%`}
          sub="目标使用率 r · 口径待 E8"
          dashTitle={pool === null ? 'config.daily_pool 未设置（E8 校准前语义）' : undefined}
        />
      </div>
      <div className="card" style={{ marginTop: 12 }}>
        <div className="note" style={{ margin: 0 }}>
          活跃身份下限 = 需求 ÷（daily_cap × r）。今日需求{' '}
          {pool === null ? '—' : pool.demand.toLocaleString()} 次（config.daily_pool）。低谷时把闲置身份回收回共享储备，
          出票按跨账使用率均衡取用；cap 与恢复时刻口径待 E8（add-seat-pool-scheduling 5.5/5.6），聚合补全承接
          complete-ledger-pipeline。
        </div>
      </div>
    </>
  );
}

/** 排空表行：任务九字段 + Pod 行的粘滞清单。 */
function drainPendingCell(row: DrainTask): ReactNode {
  if (row.pending === null) return <span className="mono">—</span>;
  return (
    <span>
      {row.pending.map((entry) => (
        <div key={entry.identityId} className="mono">
          {entry.identityId}（在途 {entry.inflight} · 粘滞 {entry.stickyCount}）
        </div>
      ))}
    </span>
  );
}

const drainColumns: Column<DrainTask>[] = [
  { key: 'drainId', header: 'ID', cellClass: 'mono' },
  { key: 'scope', header: '范围', render: (r) => (r.scope === 'pod' ? 'Pod' : '身份') },
  { key: 'targetId', header: '目标', cellClass: 'mono' },
  { key: 'reason', header: '原因' },
  {
    key: 'status',
    header: '状态',
    render: (r) => {
      const meta = DRAIN_STATUS_META[r.status];
      return meta ? <span className={`badge ${meta.tone}`}>{meta.label}</span> : <span className="badge b-cold">{r.status}</span>;
    },
  },
  { key: 'requestedAt', header: '受理时刻', render: (r) => clockCell(r.requestedAt) },
  { key: 'deadlineAt', header: '截止时刻', render: (r) => (r.deadlineAt === null ? <span className="mono">—</span> : dateTimeCell(r.deadlineAt)) },
  { key: 'pending', header: '待释放粘滞', render: drainPendingCell },
];

/** 变更记录行：kind 徽标 + 原因 + 操作者 + 详情摘要。 */
function eventDetailsSummary(row: CapacityEvent): string {
  const scope = typeof row.details.scope === 'string' ? row.details.scope : null;
  const target = typeof row.details.target === 'string' ? row.details.target : null;
  if (row.kind === 'capacity_config_updated') {
    const before = (row.details.before as { activeTarget?: unknown } | undefined)?.activeTarget;
    const after = (row.details.after as { activeTarget?: unknown } | undefined)?.activeTarget;
    if (typeof before === 'number' && typeof after === 'number') return `active ${before} → ${after} · v${String(row.details.version ?? '')}`;
  }
  if (scope !== null) return `scope=${scope}${target !== null ? ` · target=${target}` : ''}`;
  if (row.kind === 'pod_scale_requested') return '只登记扩容事件，Pod 副本由 SRE 执行';
  return '—';
}

const eventColumns: Column<CapacityEvent>[] = [
  { key: 'ts', header: '时间', render: (row) => clockCell(row.ts) },
  {
    key: 'kind',
    header: '事件',
    render: (row) => {
      const meta = CAPACITY_KIND_META[row.kind];
      return meta ? <span className={`badge ${meta.tone}`}>{meta.label}</span> : <span className="badge b-cold">{row.kind}</span>;
    },
  },
  { key: 'reason', header: '原因', render: (row) => row.reason ?? '—' },
  { key: 'details', header: '详情', render: (row) => <span className="mono">{eventDetailsSummary(row)}</span> },
  { key: 'actor', header: '操作者', render: (row) => row.actor ?? '—', cellClass: 'mono' },
];

/** 事件 kind 筛选 chip 集合（全部 + 五类封闭集）。 */
const KIND_FILTERS: readonly (readonly ['all' | (typeof CAPACITY_EVENT_KINDS)[number], string])[] = [
  ['all', '全部'],
  ['capacity_config_updated', '配置调整'],
  ['pod_scale_requested', 'Pod 扩容申请'],
  ['drain_requested', '排空受理'],
  ['drain_finished', '排空完成'],
  ['drain_timeout', '排空超时'],
];

/** 可点筛选 chip（与台账/请求监控同形态）。 */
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

/** 容量与弹性页：控制卡、建议条、压力与 SLA、日池统计、调整判定表、排空与变更记录。 */
export function CapacityPage() {
  const session = useAdminSession();
  const isMock = getApiMode() === 'mock';
  // ops 只读演示（mock 无真实角色）；live 以服务端 403 降级后的会话角色为准。
  const [mockRole, setMockRole] = useState<'admin' | 'ops'>('admin');
  const canWrite = isMock ? mockRole === 'admin' : session.role === 'admin';

  const actions = isMock ? mockCapacityActions : liveCapacityActions;

  const [reloadKey, setReloadKey] = useState(0);
  const [drainsKey, setDrainsKey] = useState(0);
  const [eventsKey, setEventsKey] = useState(0);

  const summaryState = useDataset((signal) => loadCapacitySummary(signal), [reloadKey, session.credentialVersion]);
  const recsState = useDataset((signal) => loadCapacityRecommendations(signal), [reloadKey, session.credentialVersion]);
  const dailyState = useDataset((signal) => loadPoolDaily(signal), [reloadKey, session.credentialVersion]);
  const drainsState = useDataset((signal) => loadDrains(signal), [drainsKey, session.credentialVersion]);

  const [eventPage, setEventPage] = useState(1);
  const [eventPageSize, setEventPageSize] = useState<PageSize>(10);
  const [kindFilter, setKindFilter] = useState<'all' | (typeof CAPACITY_EVENT_KINDS)[number]>('all');
  const eventQuery: CapacityEventsQuery = {
    limit: eventPageSize,
    offset: (eventPage - 1) * eventPageSize,
    ...(kindFilter === 'all' ? {} : { kind: kindFilter }),
  };
  const eventsState = useDataset(
    (signal) => loadCapacityEventPage(eventQuery, signal),
    [eventPage, eventPageSize, kindFilter, eventsKey, session.credentialVersion],
  );

  // ---- 应用激活目标 ----
  const [targetText, setTargetText] = useState<string | null>(null);
  const [applyReason, setApplyReason] = useState('');
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [appliedNote, setAppliedNote] = useState<string | null>(null);

  const config = summaryState.status === 'ready' ? summaryState.data.config : null;
  const changeTarget = (value: string) => {
    setTargetText(value);
    setAppliedNote(null);
  };
  const trimmedTarget = targetText === null ? '' : targetText.trim();
  const parsedTarget = trimmedTarget === '' ? null : Number(trimmedTarget);
  const targetDirty = parsedTarget !== null && config !== null && parsedTarget !== config.activeTarget;
  const targetValid =
    parsedTarget !== null && Number.isInteger(parsedTarget) && parsedTarget >= 0 && (config === null || parsedTarget <= config.maxActiveIdentities);
  const targetHint =
    config === null || !targetDirty
      ? null
      : targetValid
        ? null
        : `目标需为 0 到 ${config.maxActiveIdentities} 的整数（不超过 max_active_identities）`;
  const canApply = config !== null && targetDirty && targetValid && applyReason.trim().length > 0;

  const applyTarget = () => {
    if (!canApply || applying || config === null) return;
    setApplyError(null);
    setApplying(true);
    const target = parsedTarget;
    const patch: CapacityConfigPatch = { reason: applyReason.trim(), ...(target === null ? {} : { activeTarget: target }) };
    actions
      .applyConfig(patch)
      .then(() => {
        setApplying(false);
        setTargetText(null);
        setAppliedNote(`已提交：目标调整为 ${String(target)}，配置与建议已重新拉取`);
        setReloadKey((key) => key + 1);
        // 配置调整会追加 capacity_config_updated 事件：变更记录回到首页并重拉
        setEventPage(1);
        setEventsKey((key) => key + 1);
      })
      .catch((err: unknown) => {
        setApplying(false);
        setApplyError(describeAdminError(err));
      });
  };

  // ---- 新建排空（两段式确认） ----
  const [drainScope, setDrainScope] = useState<'identity' | 'pod'>('identity');
  const [drainTarget, setDrainTarget] = useState('');
  const [drainTimeoutText, setDrainTimeoutText] = useState(String(DEFAULT_DRAIN_TIMEOUT_MS));
  const [drainReason, setDrainReason] = useState('');
  const [drainArmed, setDrainArmed] = useState(false);
  const [draining, setDraining] = useState(false);
  const [drainError, setDrainError] = useState<string | null>(null);

  // 待确认 5 秒无操作自动复位（复用 KeyTables 吊销确认模式；跨页共享只允许
  // router/pagination/api，故按同值本地定义 CONFIRM_RESET_MS）。
  useEffect(() => {
    if (!drainArmed) return undefined;
    const timer = window.setTimeout(() => setDrainArmed(false), CONFIRM_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [drainArmed]);

  const parsedTimeout = Number(drainTimeoutText.trim());
  const drainInputValid =
    drainTarget.trim().length > 0 &&
    drainReason.trim().length > 0 &&
    (drainScope === 'identity' || (Number.isInteger(parsedTimeout) && parsedTimeout > 0));
  const canSubmitDrain = canWrite && drainInputValid && !draining;

  const drains = drainsState.status === 'ready' ? drainsState.data : [];
  const hasDrainingRow = drains.some((row) => row.status === 'draining');
  const cancelDrainTitle = hasDrainingRow ? CANCEL_DRAIN_TITLE : `${CANCEL_DRAIN_TITLE}；当前也没有进行中的排空任务`;

  const submitDrainRequest = () => {
    if (!drainArmed) {
      setDrainArmed(true);
      return;
    }
    // 发起前先退回待确认态，busy 与刷新不携带旧确认
    setDrainArmed(false);
    setDrainError(null);
    setDraining(true);
    const timeoutMs = drainScope === 'pod' ? parsedTimeout : undefined;
    if (drainScope === 'pod' && (!Number.isInteger(timeoutMs) || (timeoutMs ?? 0) <= 0)) {
      setDraining(false);
      setDrainError('排空时限需为正整数毫秒');
      return;
    }
    const body: DrainRequestBody =
      drainScope === 'pod'
        ? { scope: 'pod', podId: drainTarget.trim(), reason: drainReason.trim(), timeoutMs: timeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS }
        : { scope: 'identity', identityId: drainTarget.trim(), reason: drainReason.trim() };
    actions
      .submitDrain(body)
      .then(() => {
        setDraining(false);
        setDrainTarget('');
        setDrainReason('');
        setDrainTimeoutText(String(DEFAULT_DRAIN_TIMEOUT_MS));
        setDrainsKey((key) => key + 1);
        setEventPage(1);
        setEventsKey((key) => key + 1);
      })
      .catch((err: unknown) => {
        setDraining(false);
        setDrainError(describeAdminError(err));
      });
  };

  // ---- 提交 Pod 扩容申请（只留痕） ----
  const [podScaleReason, setPodScaleReason] = useState('');
  const [podScaleBusy, setPodScaleBusy] = useState(false);
  const [podScaleError, setPodScaleError] = useState<string | null>(null);
  const [podScaleNote, setPodScaleNote] = useState<string | null>(null);

  const submitPodScale = () => {
    if (podScaleBusy || podScaleReason.trim().length === 0) return;
    setPodScaleError(null);
    setPodScaleBusy(true);
    actions
      .submitPodScale(podScaleReason.trim())
      .then((event) => {
        setPodScaleBusy(false);
        setPodScaleReason('');
        setPodScaleNote(`已登记扩容事件 #${event.eventId}，等待 SRE 执行`);
        setEventPage(1);
        setEventsKey((key) => key + 1);
      })
      .catch((err: unknown) => {
        setPodScaleBusy(false);
        setPodScaleError(describeAdminError(err));
      });
  };

  return (
    <>
      <h2 style={{ marginTop: 0 }}>
        容量控制 <span className="ref">生产设计篇 §8.3 · 物理槽位与激活身份数分开管理</span>
      </h2>
      <div className="toolbar" style={{ marginBottom: 10 }}>
        {isMock && (
          <>
            <span style={{ color: 'var(--muted)' }}>角色（mock 演示）</span>
            <div className="seg" role="group" aria-label="角色切换">
              <button type="button" className={mockRole === 'admin' ? 'active' : ''} onClick={() => setMockRole('admin')}>
                admin
              </button>
              <button type="button" className={mockRole === 'ops' ? 'active' : ''} onClick={() => setMockRole('ops')}>
                ops
              </button>
            </div>
          </>
        )}
        <span className="sp" />
        <button type="button" className="btn" onClick={() => setReloadKey((key) => key + 1)}>
          刷新
        </button>
      </div>
      <DatasetView state={summaryState}>
        {(data) => (
          <ControlCard
            data={data}
            canWrite={canWrite}
            busy={applying}
            targetText={targetText}
            onTargetChange={changeTarget}
            applyReason={applyReason}
            onApplyReasonChange={setApplyReason}
            canApply={canApply}
            hint={targetHint ?? appliedNote}
            onApply={applyTarget}
            error={applyError}
          />
        )}
      </DatasetView>

      <h2>
        扩容建议 <span className="ref">规则输出 · 待 E4/E7 校准，不是精确预测</span>
      </h2>
      <DatasetView state={recsState}>
        {(recs) => {
          // 采纳目标 = 当前配置目标 + suggested_step；容量配置未加载时按钮禁用
          const adoptTargetOf = (step: number) => (config === null ? null : config.activeTarget + step);
          const adopt = (target: number) => setTargetText(String(target));
          if (recs.items.length === 0) {
            return (
              <div className="note" data-testid="no-recommendations">
                暂无建议（mode={recs.mode}；off 或未初始化时服务端不出建议）
              </div>
            );
          }
          return recs.items.map((item, index) => (
            <SuggestionBar key={index} item={item} adoptTarget={item.action === 'raise_active_target' ? adoptTargetOf(item.suggestedStep) : null} onAdopt={adopt} />
          ));
        }}
      </DatasetView>

      <h2>当前压力与 SLA</h2>
      <DatasetView state={summaryState}>
        {(data) => <PressureCards snapshot={data.snapshot} />}
      </DatasetView>

      <h2>
        通道一 · 日池活跃集合 <span className="ref">不占槽位 · 与通道二共享储备 · ADR-010</span>
      </h2>
      <DatasetView state={dailyState}>
        {(rows) => <DailyPoolCards rows={rows} config={config} />}
      </DatasetView>

      <h2>
        调整判定表 <span className="ref">阈值为初始值，E4 / E7 后校准 · 生产设计篇 §8.3</span>
      </h2>
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>信号</th>
              <th>扩容条件</th>
              <th>缩容条件</th>
              <th>持续时间</th>
              <th>动作</th>
            </tr>
          </thead>
          <tbody>
            {ADJUST_RULES.map((rule) => (
              <tr key={rule.signal}>
                <td>{rule.signal}</td>
                <td className="mono">{rule.scaleUp}</td>
                <td className="mono">{rule.scaleDown}</td>
                <td>{rule.duration}</td>
                <td>
                  <span className={`badge ${rule.actionTone}`}>{rule.action}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note">
          CPU 只用于判断 Pod 资源瓶颈，不单独作为槽位扩缩容依据。agy 大量时间等待上游，CPU 低不代表还有并发容量。
        </div>
      </div>

      <div className="grid g2even" style={{ marginTop: 14, alignItems: 'start' }}>
        <div className="card">
          <h3>
            缩容排空 <span className="ref">不迁移活跃会话</span>
          </h3>
          <DatasetView state={drainsState}>
            {(rows) => (
              <PaginatedTable
                columns={drainColumns}
                rows={rows}
                getRowKey={(row) => String(row.drainId)}
                ariaLabel="缩容排空分页"
                emptyText="暂无排空任务"
              />
            )}
          </DatasetView>
          <div className="toolbar" style={{ marginTop: 10, flexWrap: 'wrap' }}>
            <FilterChip label="身份" on={drainScope === 'identity'} onSelect={() => setDrainScope('identity')} />
            <FilterChip label="Pod" on={drainScope === 'pod'} onSelect={() => setDrainScope('pod')} />
            <input
              className="chip"
              style={{ padding: '6px 10px', width: 150 }}
              value={drainTarget}
              onChange={(e) => setDrainTarget(e.target.value)}
              placeholder={drainScope === 'pod' ? 'Pod 名，如 seat-agent-7c9f' : '身份 ID，如 seat-0162'}
              aria-label="排空目标"
              disabled={!canWrite}
            />
            {drainScope === 'pod' && (
              <input
                className="chip"
                style={{ padding: '6px 10px', width: 130 }}
                value={drainTimeoutText}
                onChange={(e) => setDrainTimeoutText(e.target.value)}
                placeholder="时限（毫秒）"
                aria-label="排空时限（毫秒）"
                disabled={!canWrite}
              />
            )}
            <input
              className="chip"
              style={{ padding: '6px 10px', width: 200 }}
              value={drainReason}
              onChange={(e) => setDrainReason(e.target.value)}
              placeholder="排空原因（必填）"
              aria-label="排空原因"
              disabled={!canWrite}
            />
            <button
              type="button"
              className="btn pri"
              disabled={!canSubmitDrain}
              title={canWrite ? undefined : '当前凭证是 ops 只读角色，无权提交排空'}
              onClick={submitDrainRequest}
            >
              {draining ? '提交中…' : drainArmed ? '确认排空' : '排空'}
            </button>
            {drainArmed && (
              <button type="button" className="btn" onClick={() => setDrainArmed(false)}>
                取消
              </button>
            )}
            <span className="sp" />
            <button type="button" className="btn" disabled title={cancelDrainTitle}>
              取消排空
            </button>
          </div>
          {drainError !== null && (
            <div className="critbox" role="alert" style={{ marginTop: 10 }}>
              {drainError}
            </div>
          )}
          <div className="note">
            两段式确认：首次点「排空」进入「确认排空」，5 秒无操作自动复位。身份退出只选无在途回合且无未过期绑定的对象；
            Pod 排空时仍有绑定的身份可漂移到其他 Pod，身份与会话归属不变，超过排空时限只告警不强杀。
          </div>
        </div>

        <div className="card">
          <h3>容量变更记录</h3>
          <DatasetView state={eventsState}>
            {(result) => (
              <PaginatedTable
                columns={eventColumns}
                rows={result.events}
                getRowKey={(row) => String(row.eventId)}
                ariaLabel="容量变更记录分页"
                emptyText="暂无容量事件"
                server={{
                  page: eventPage,
                  pageSize: eventPageSize,
                  total: result.total,
                  onPageChange: setEventPage,
                  onPageSizeChange: (size) => {
                    setEventPageSize(size);
                    setEventPage(1);
                  },
                }}
              />
            )}
          </DatasetView>
          <div className="toolbar" style={{ marginTop: 10, flexWrap: 'wrap' }}>
            {KIND_FILTERS.map(([key, label]) => (
              <FilterChip
                key={key}
                label={label}
                on={kindFilter === key}
                onSelect={() => {
                  setKindFilter(key);
                  setEventPage(1);
                }}
              />
            ))}
          </div>
          <div className="toolbar" style={{ marginTop: 8, flexWrap: 'wrap' }}>
            <input
              className="chip"
              style={{ padding: '6px 10px', width: 220 }}
              value={podScaleReason}
              onChange={(e) => setPodScaleReason(e.target.value)}
              placeholder="扩容原因（必填）"
              aria-label="扩容原因"
              disabled={!canWrite}
            />
            <button
              type="button"
              className="btn"
              disabled={!canWrite || podScaleBusy || podScaleReason.trim().length === 0}
              title={canWrite ? undefined : '当前凭证是 ops 只读角色，无权提交扩容申请'}
              onClick={submitPodScale}
            >
              {podScaleBusy ? '提交中…' : '提交 Pod 扩容申请'}
            </button>
            <span className="note" style={{ margin: 0 }}>只登记扩容事件，不改变 Pod 副本（由 SRE 执行）</span>
          </div>
          {podScaleNote !== null && (
            <div className="note" role="status">
              {podScaleNote}
            </div>
          )}
          {podScaleError !== null && (
            <div className="critbox" role="alert" style={{ marginTop: 10 }}>
              {podScaleError}
            </div>
          )}
          <div className="note">每次记录触发指标、前后值、步长、操作人或策略版本；自动执行也要能回放原因。服务端按事件 id 倒序分页。</div>
        </div>
      </div>
    </>
  );
}
