// mock fixtures 与数据集模拟器：导入即注册（design D3，页面自持 fixtures 与注册；gap loader 见 data.ts）
import './data.js';
import { useEffect, useState, type ReactNode } from 'react';

import {
  AdminTokenPrompt,
  MissingDataSource,
  describeAdminError,
  formatLocalDateTime,
  loadAlertsBreaker,
  loadAlertsEvents,
  restoreBreaker,
  useAdminSession,
  useDataset,
  type AlertLevel,
  type DatasetState,
  type SchedulingEventRow,
} from '../../api/index.js';
import { loadAlertsF403, loadAlertRules, loadObservabilityStats, type AlertsF403Row, type AlertsRuleRow } from './data.js';
import { PaginatedTable, type Column, type PageSize } from '../../pagination/index.js';

/**
 * 告警与熔断页（complete-console-operations tasks 2.5.1-2.5.5）。
 *
 * - 熔断横幅与「恢复通道」：alerts:breaker 数据集——由三类调度事件重建当前态
 *   （无状态 GET 端点前的过渡方案，见 api/live-scheduling.ts）；恢复接
 *   POST /admin/v1/scheduling/breakers/:scope/restore，两段式确认复用
 *   pages/callers/KeyTables.tsx 的 REVOKE_CONFIRM_RESET_MS 模式。
 * - 事件流：alerts:events 数据集服务端分页；服务端按 event_id 升序返回，
 *   流视图在页内反序（最新在上）。
 * - 403 四分类是页内常量（weekly 在 live 无来源显示「—」）；告警规则与
 *   可观测 SLO 卡 live 无数据源，经 data.ts 的 gap loader 返回 null 后渲染
 *   MissingDataSource，mock 模式继续渲染 fixtures。
 */

const LEVEL_CLASS = { info: 'lv-info', warn: 'lv-warn', high: 'lv-high', crit: 'lv-crit' } as const;
const LEVEL_LABEL = { info: '信息', warn: '中', high: '高', crit: '最高' } as const;

/** 恢复通道两段式确认的自动复位时长；与 KeyTables.tsx 的 REVOKE_CONFIRM_RESET_MS 同款。 */
const RESTORE_CONFIRM_RESET_MS = 5000;

/**
 * 事件 kind → 展示级别（design 4.5）：整池熔断/通道冻结 crit，配额退出/
 * 限速冷却/派单不可用/排空超时 warn，其余（含未知 kind）info——未知 kind
 * 不丢行，按信息级渲染。
 */
const CRIT_KINDS: ReadonlySet<string> = new Set(['pool_breaked', 'channel_frozen']);
const WARN_KINDS: ReadonlySet<string> = new Set([
  'quota_exhausted',
  'rate_limited_cooldown',
  'dispatch_unavailable',
  'drain_timeout',
]);

function levelOfKind(kind: string): AlertLevel {
  if (CRIT_KINDS.has(kind)) return 'crit';
  if (WARN_KINDS.has(kind)) return 'warn';
  return 'info';
}

/** 熔断范围展示名（design 4.5：pool→整池熔断、channel:channel2→通道二熔断；其余 scope 原样展示）。 */
function scopeLabel(scope: string): string {
  if (scope === 'pool') return '整池熔断';
  if (scope === 'channel:channel2') return '通道二熔断';
  return `${scope} 熔断`;
}

/** 时间单元格：本地时区渲染，title 保留原始时刻串（mock 行是原型文案，formatLocal* 回退原串）。 */
function timeCell(ts: string): ReactNode {
  return (
    <span className="mono" title={ts}>
      {formatLocalDateTime(ts)}
    </span>
  );
}

/** 事件行文案：identity_id + kind + reason 组合（design 4.5），缺身份只拼后两段。 */
function eventText(row: SchedulingEventRow): string {
  return [row.identityId, row.kind, row.reason]
    .filter((part) => part !== null && part.length > 0)
    .join(' · ');
}

/** 动作列：优先取 details 的处置字段（scope、note），缺则「—」（design 4.5）。 */
function actionCell(row: SchedulingEventRow): ReactNode {
  const scope = row.details.scope;
  if (typeof scope === 'string' && scope.length > 0) return <span className="mono">{scope}</span>;
  const note = row.details.note;
  if (typeof note === 'string' && note.length > 0) return note;
  return '—';
}

const eventColumns: Column<SchedulingEventRow>[] = [
  { key: 'time', header: '时间', render: (r) => timeCell(r.ts) },
  {
    key: 'level',
    header: '级别',
    render: (r) => {
      const level = levelOfKind(r.kind);
      return <span className={`lvl ${LEVEL_CLASS[level]}`}>{LEVEL_LABEL[level]}</span>;
    },
  },
  { key: 'text', header: '事件', render: (r) => <span className="mono">{eventText(r)}</span> },
  { key: 'action', header: '已执行动作', render: actionCell },
];

type RuleRow = AlertsRuleRow;
const ruleColumns: Column<RuleRow>[] = [
  { key: 'name', header: '告警' },
  { key: 'condition', header: '条件' },
  { key: 'level', header: '级别', render: (r) => <span className={`lvl ${LEVEL_CLASS[r.level]}`}>{LEVEL_LABEL[r.level]}</span> },
  { key: 'action', header: '动作' },
  { key: 'mode', header: '模式', render: (r) => <span className={`badge b-${r.modeTone}`}>{r.mode}</span> },
];

/** 403 四分类表行；weekly 为 null（live 无统计来源）显示「—」。固定参照表直接写 table，不走通用分页器。 */
function f403Row(row: AlertsF403Row): ReactNode {
  return (
    <tr key={row.type}>
      <td><b>{row.type}</b></td>
      <td className="mono">{row.identify}</td>
      <td>{row.handling}</td>
      <td>{row.recovery}</td>
      <td className="mono">{row.weekly ?? '—'}</td>
    </tr>
  );
}

/** 数据集渲染闸门：loading 与请求失败态（auth 已在页级拦截）。 */
function DatasetView<T>({ state, children }: { state: DatasetState<T>; children: (data: T) => ReactNode }) {
  if (state.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  if (state.status === 'error') {
    return <div className="critbox" role="alert">{state.reason}</div>;
  }
  return <>{children(state.data)}</>;
}

/** 告警与熔断页：熔断状态、403 四分类、告警规则、事件流、可观测指标。 */
export function AlertsPage() {
  const session = useAdminSession();
  const [reloadKey, setReloadKey] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(5);
  // 恢复通道两段式确认：confirming 为待确认态（5 秒复位），restoring 为请求进行中
  const [confirming, setConfirming] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const breakerState = useDataset((signal) => loadAlertsBreaker(signal), [reloadKey, session.credentialVersion]);
  const eventsState = useDataset(
    (signal) => loadAlertsEvents({ limit: pageSize, offset: (page - 1) * pageSize }, signal),
    [page, pageSize, reloadKey, session.credentialVersion],
  );
  const f403State = useDataset(() => loadAlertsF403(), []);
  const rulesState = useDataset(() => loadAlertRules(), []);
  const observabilityState = useDataset(() => loadObservabilityStats(), []);

  // 待确认 5 秒无操作自动退回普通态（KeyTables 同款计时复位）
  useEffect(() => {
    if (!confirming) return;
    const timer = window.setTimeout(() => setConfirming(false), RESTORE_CONFIRM_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [confirming]);

  // 横幅重取（恢复成功、凭证变化）后退回普通态，不携带旧待确认
  useEffect(() => {
    setConfirming(false);
  }, [breakerState]);

  const canWrite = session.role === 'admin';
  const activeBreaker = breakerState.status === 'ready' && breakerState.data.active ? breakerState.data : null;

  const performRestore = async (scope: string) => {
    setRestoring(true);
    setRestoreError(null);
    try {
      await restoreBreaker(scope as 'pool' | 'channel:channel2');
      // 成功后重拉横幅与事件流：channel_restored 事件入列，重建结果应回到「无熔断」
      setReloadKey((k) => k + 1);
    } catch (err) {
      setRestoreError(describeAdminError(err));
    } finally {
      setRestoring(false);
    }
  };

  /** 两段式确认：第一次点击只进入待确认态，第二次点击才发起恢复。 */
  const handleRestoreClick = () => {
    if (activeBreaker === null || restoring) return;
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    void performRestore(activeBreaker.scope);
  };

  // 401 清凭证后（传输层已清 token）整页回到凭证输入，与 CallersPage 同门槛
  const authReason =
    breakerState.status === 'error' && breakerState.cause === 'auth'
      ? breakerState.reason
      : eventsState.status === 'error' && eventsState.cause === 'auth'
        ? eventsState.reason
        : null;
  if (authReason !== null) {
    return <AdminTokenPrompt reason={session.rejection ?? authReason} />;
  }

  // 恢复按钮簇：admin 两段式（pending 整簇禁用防连点），ops 恒禁用
  const restoreControls = !canWrite ? (
    <button type="button" className="btn sm pri" disabled title="ops 只读角色，无权执行恢复操作">
      恢复通道
    </button>
  ) : restoring ? (
    <button type="button" className="btn sm pri" disabled>
      恢复中…
    </button>
  ) : confirming ? (
    <>
      <button type="button" className="btn sm pri" onClick={handleRestoreClick}>
        确认恢复
      </button>
      <button type="button" className="btn sm" onClick={() => setConfirming(false)}>
        取消
      </button>
    </>
  ) : (
    <button type="button" className="btn sm pri" onClick={handleRestoreClick}>
      恢复通道
    </button>
  );

  return (
    <>
      <h2 style={{ marginTop: 0 }}>当前熔断状态</h2>
      <DatasetView state={breakerState}>
        {(status) =>
          status.active ? (
            <div className="critbox" data-testid="breaker-banner">
              <b>{scopeLabel(status.scope)}中</b> · 触发原因：
              <span className="mono">{status.event.reason ?? '—'}</span> · 触发身份：
              <span className="mono">{status.event.identityId ?? '—'}</span> · 时间：{timeCell(status.event.ts)}
              {' '}· 所有路由返回 503，需值班确认后 {restoreControls} · 该身份永久标记，不恢复
            </div>
          ) : (
            <div className="card" data-testid="no-breaker">
              <span className="badge b-warm">无熔断</span> 各通道正常路由。{' '}
              <button type="button" className="btn sm" disabled title="当前无熔断，无需恢复">
                恢复通道
              </button>
            </div>
          )
        }
      </DatasetView>
      {restoreError !== null && (
        <div className="critbox" role="alert" style={{ marginTop: 10 }}>
          {restoreError}
        </div>
      )}

      <h2>
        403 四分类 <span className="ref">生产设计篇 §6.2 · 借鉴 agy-acp-gateway</span>
      </h2>
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>403 类型</th>
              <th>识别依据</th>
              <th>处理</th>
              <th>恢复</th>
              <th>本周次数</th>
            </tr>
          </thead>
          <tbody>{f403State.status === 'ready' ? f403State.data.map(f403Row) : null}</tbody>
        </table>
        <div className="note">
          认证类第一次只换身份不隔离，防网络抖动误杀。Google 侧 5xx 不触发换身份，那是上游故障。
          本周次数无统计来源：live 模式恒显示「—」，mock 模式为原型演示值。
        </div>
      </div>

      <h2>
        告警规则 <span className="ref">生产设计篇 §12.3</span>
      </h2>
      <DatasetView state={rulesState}>
        {(rules) =>
          rules === null ? (
            <MissingDataSource
              title="告警规则与通知"
              reason="规则求值、通知渠道与影子运行模式由告警栈承担，该栈尚未部署。"
              source="Alertmanager/Prometheus（add-observability-stack）"
            />
          ) : (
            <div className="card">
              <PaginatedTable columns={ruleColumns} rows={rules} getRowKey={(r) => r.name} ariaLabel="告警规则分页" />
              <div className="note">
                <b>影子运行</b>：新规则先只记录不执行，观察一周无误伤后切强制。借鉴 ai-control-plane 的 DRY_RUN 到 ENFORCED 两段上线。
              </div>
            </div>
          )
        }
      </DatasetView>

      <h2>事件流</h2>
      <div className="card">
        <div className="toolbar">
          <span className="sp" />
          <button type="button" className="btn" onClick={() => setReloadKey((k) => k + 1)}>
            刷新
          </button>
        </div>
        <DatasetView state={eventsState}>
          {(d) => (
            <PaginatedTable
              columns={eventColumns}
              // 服务端 event_id 升序（等价时间序），流视图页内反序：最新在上
              rows={[...d.events].reverse()}
              getRowKey={(r) => String(r.eventId)}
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
              ariaLabel="事件流分页"
              emptyText="暂无调度事件"
            />
          )}
        </DatasetView>
        <div className="note">
          事件按 event_id 升序分页取回、页内倒序展示；级别按 kind 映射，未知 kind 按信息级展示、不丢行。
          演练注入的熔断事件（SIMULATE_TOS_403 场景）用于验证「条款类 403 到熔断生效 &lt; 1 分钟」的 SLO。
        </div>
      </div>

      <h2>
        可观测指标 <span className="ref">§12.1 质量属性目标</span>
      </h2>
      <DatasetView state={observabilityState}>
        {(stats) =>
          stats === null ? (
            <MissingDataSource
              title="可观测 SLO 指标"
              reason="可用性、延迟与告警触达指标来自 metrics 端点，metrics 栈尚未部署。"
              source="Alertmanager/Prometheus（add-observability-stack）"
            />
          ) : (
            <div className="grid g4">
              {stats.map((s) => (
                <div className="card stat" key={s.sub}>
                  <div className="num">{s.value}</div>
                  <div className="sub">{s.sub}</div>
                </div>
              ))}
            </div>
          )
        }
      </DatasetView>
    </>
  );
}
