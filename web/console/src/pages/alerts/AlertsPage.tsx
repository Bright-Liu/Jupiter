// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { NotReadyPlaceholder, usePageData, type AlertsData } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

const LEVEL_CLASS = { info: 'lv-info', warn: 'lv-warn', high: 'lv-high', crit: 'lv-crit' } as const;
const LEVEL_LABEL = { info: '信息', warn: '中', high: '高', crit: '最高' } as const;

type RuleRow = AlertsData['rules'][number];
const ruleColumns: Column<RuleRow>[] = [
  { key: 'name', header: '告警' },
  { key: 'condition', header: '条件' },
  { key: 'level', header: '级别', render: (r) => <span className={`lvl ${LEVEL_CLASS[r.level]}`}>{LEVEL_LABEL[r.level]}</span> },
  { key: 'action', header: '动作' },
  { key: 'mode', header: '模式', render: (r) => <span className={`badge b-${r.modeTone}`}>{r.mode}</span> },
];

type EventRow = AlertsData['events'][number];
const eventColumns: Column<EventRow>[] = [
  { key: 'time', header: '时间', cellClass: 'mono' },
  { key: 'level', header: '级别', render: (r) => <span className={`lvl ${LEVEL_CLASS[r.level]}`}>{LEVEL_LABEL[r.level]}</span> },
  { key: 'text', header: '事件', cellClass: 'mono' },
  { key: 'action', header: '已执行动作' },
];

/** 告警与熔断页：熔断状态、403 四分类、告警规则、事件流、可观测指标。 */
export function AlertsPage() {
  const result = usePageData<AlertsData>('alerts');
  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="告警与熔断" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  return (
    <>
      <h2 style={{ marginTop: 0 }}>当前熔断状态</h2>
      {d.breaker.active ? (
        <div className="critbox">
          <b>{d.breaker.channel}熔断中</b> · 触发原因：<span className="mono">{d.breaker.reason}</span> · 触发身份：
          <span className="mono">{d.breaker.identity}</span> · 时间：{d.breaker.time}
          {' '}· 所有路由返回 503，需值班确认后{' '}
          <button type="button" className="btn sm pri">恢复通道</button> · 该身份永久标记，不恢复
        </div>
      ) : (
        <div className="card">
          <span className="badge b-warm">无熔断</span> 各通道正常路由。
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
          <tbody>
            {d.f403.map((r) => (
              <tr key={r.type}>
                <td><b>{r.type}</b></td>
                <td className="mono">{r.identify}</td>
                <td>{r.handling}</td>
                <td>{r.recovery}</td>
                <td className="mono">{r.weekly}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note">
          认证类第一次只换身份不隔离，防网络抖动误杀。Google 侧 5xx 不触发换身份，那是上游故障。
        </div>
      </div>

      <h2>
        告警规则 <span className="ref">生产设计篇 §12.3</span>
      </h2>
      <div className="card">
        <PaginatedTable columns={ruleColumns} rows={d.rules} getRowKey={(r) => r.name} ariaLabel="告警规则分页" />
        <div className="note">
          <b>影子运行</b>：新规则先只记录不执行，观察一周无误伤后切强制。借鉴 ai-control-plane 的 DRY_RUN 到 ENFORCED 两段上线。
        </div>
      </div>

      <h2>事件流</h2>
      <div className="card">
        <PaginatedTable columns={eventColumns} rows={d.events} getRowKey={(r) => r.time + r.text} ariaLabel="事件流分页" />
        <div className="note">演练事件由假上游注入（POC 03 的 SIMULATE_TOS_403 场景），验证「条款类 403 到熔断生效 &lt; 1 分钟」的 SLO。</div>
      </div>

      <h2>
        可观测指标 <span className="ref">§12.1 质量属性目标</span>
      </h2>
      <div className="grid g4">
        {d.observability.map((s) => (
          <div className="card stat" key={s.sub}>
            <div className="num">{s.value}</div>
            <div className="sub">{s.sub}</div>
          </div>
        ))}
      </div>
    </>
  );
}
