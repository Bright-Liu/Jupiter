// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { NotReadyPlaceholder, usePageData, type PolicyData } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

type DispatchRow = PolicyData['dispatchReasons'][number];

const CARD_TONES = { warn: '#fffbeb|#fde68a|#92400e', ok: '#f0fdf4|#bbf7d0|#166534', bad: '#fef2f2|#fecaca|#991b1b' } as const;

function kvTable(rows: readonly [string, string][]) {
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

const dispatchColumns: Column<DispatchRow>[] = [
  { key: 'time', header: '时间', cellClass: 'mono' },
  { key: 'session', header: '会话', cellClass: 'mono' },
  { key: 'identity', header: '选中身份', cellClass: 'mono' },
  { key: 'score', header: '打分明细' },
  { key: 'rejected', header: '落选原因（前 2）' },
];

/** 调度策略页：当前策略卡、统一规划、三叠加判据、两类 429、冷却截止、试点结论、派单理由。 */
export function PolicyPage() {
  const result = usePageData<PolicyData>('policy');
  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="调度策略" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  return (
    <>
      <h2>
        当前策略 <span className="ref">生产设计篇 §6.3 · ADR-008</span>
      </h2>
      <div className="card">
        <div className="toolbar" style={{ marginBottom: 6 }}>
          <div className="seg">
            <button type="button" className={d.mode === 'rotation' ? 'active' : ''}>轮换（试点）</button>
            <button type="button" disabled title="试点结论出来后启用">常驻</button>
          </div>
          <span className="chip on">生效中</span>
          <span className="sp" />
          <span className="note" style={{ margin: 0 }}>切换策略不改代码，只改打分函数与换票时机</span>
        </div>
        <div className="grid g2even">
          <div className="card" style={{ background: '#fffbeb', borderColor: '#fde68a' }}>
            <h3 style={{ color: '#b45309' }}>轮换策略 · 填充优先</h3>
            {kvTable(d.rotationParams)}
          </div>
          <div className="card" style={{ background: '#f9fafb' }}>
            <h3>
              常驻策略 · 均衡 <span className="badge b-cold">未启用</span>
            </h3>
            {kvTable(d.residentParams)}
          </div>
        </div>
      </div>

      <h2>
        通道一与两通道统一规划 <span className="ref">生产设计篇 §6.3 · ADR-010</span>
      </h2>
      <div className="card">
        <div className="grid g2even">
          <div className="card" style={{ background: '#f0fdfa', borderColor: '#99f6e4' }}>
            <h3 style={{ color: '#0f766e' }}>通道一 · 日池轮换</h3>
            {kvTable(d.channel1Params)}
          </div>
          <div className="card" style={{ background: '#eff6ff', borderColor: '#bfdbfe' }}>
            <h3 style={{ color: '#1d4ed8' }}>统一规划 · 共享储备与均衡出票</h3>
            {kvTable(d.unifiedParams)}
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
          {d.signals.map((s) => {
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
            {d.rate429Rows.map((r) => (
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
          {d.cooldownRules.map(([k, v]) => (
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
            {d.e3Decisions.map((r, i) => (
              <tr key={i}>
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
      <div className="card">
        <PaginatedTable columns={dispatchColumns} rows={d.dispatchReasons} getRowKey={(r) => r.time + r.session} ariaLabel="派单理由分页" />
      </div>
    </>
  );
}
