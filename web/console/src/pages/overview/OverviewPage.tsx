// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { usePageData, type OverviewData } from '../../api/index.js';
import { NotReadyPlaceholder } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

const podColumns: Column<OverviewData['podRows'][number]>[] = [
  { key: 'pod', header: 'Pod', cellClass: 'mono' },
  { key: 'slots', header: '槽位', cellClass: 'mono' },
  { key: 'busy', header: '忙' },
  { key: 'warm', header: '暖空闲' },
  { key: 'cold', header: '冷' },
  { key: 'rateLimited', header: '限速冷却' },
  { key: 'memory', header: '内存', cellClass: 'mono' },
];

const admissionColumns: Column<OverviewData['admission'][number]>[] = [
  { key: 'code', header: '实验', cellClass: 'mono' },
  { key: 'content', header: '内容' },
  {
    key: 'status',
    header: '状态',
    render: (r) => <span className={`badge b-${r.tone}`}>{r.status}</span>,
  },
];

/** 总览页：运行形态、关键数字、储备消耗预测、Pod 槽位分布与准入状态。 */
export function OverviewPage() {
  const result = usePageData<OverviewData>('overview');
  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="总览" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  return (
    <>
      <h2>
        运行形态 <span className="ref">生产设计篇 §6.3 · Pod 与槽位常驻，身份按额度消耗流转</span>
      </h2>
      <div className="card">
        <div className="flow">
          <div className="frow">
            <div className="fnode" style={{ flex: 1.2, borderColor: '#a78bfa', background: '#f5f3ff' }}>
              <b>
                储备 <span className="mono">{d.runShape.reserve.toLocaleString()}</span>
              </b>
              <span className="d">已登记未登入，不占槽位</span>
            </div>
            <div className="farrow">
              <span className="lbl">槽位空出 → 登入</span>
            </div>
            <div className="fnode" style={{ flex: 2, borderColor: '#2563eb', background: '#eff6ff' }}>
              <b>
                在岗 <span className="mono">{d.runShape.active}</span> / 物理槽位 {d.runShape.slots}
              </b>
              <span className="d">3 Pod × 12 槽位；每个在岗身份绑一个官方 agy 进程</span>
            </div>
            <div className="farrow">
              <span className="lbl">用完 → 退出</span>
            </div>
            <div className="fnode" style={{ flex: 1.2, borderColor: '#f472b6', background: '#fdf2f8' }}>
              <b>
                冷却中 <span className="mono">{d.runShape.cooldown}</span>
              </b>
              <span className="d">已退出，等冷却截止，不占槽位</span>
            </div>
          </div>
          <div className="frow" style={{ alignItems: 'center' }}>
            <div className="farrow" style={{ minWidth: 'auto', flex: 1, textAlign: 'right', paddingRight: 12 }}>
              <span className="lbl">↺ 冷却截止 + 预热验证通过 → 回储备</span>
            </div>
            <div className="fnode" style={{ flex: '0 0 220px', borderColor: '#fca5a5', background: '#fef2f2' }}>
              <b>
                冻结 <span className="mono">{d.runShape.frozen}</span>
              </b>
              <span className="d">条款 403 / 管理员锁定，需人工介入</span>
            </div>
          </div>
          <div style={{ borderTop: '1px dashed var(--line)', margin: '4px 0' }} />
          <div className="frow">
            <div className="fnode external" style={{ flex: '0 0 150px' }}>
              <b>通道一 · 日池</b>
              <span className="d">按日计次 · 不占槽位</span>
            </div>
            <div className="farrow">
              <span className="lbl">新会话取身份</span>
            </div>
            <div className="fnode" style={{ flex: 1.6, borderColor: '#0d9488', background: '#f0fdfa' }}>
              <b>
                日池活跃 <span className="mono">{d.runShape.dailyActive}</span>
              </b>
              <span className="d">assistant-adapter 按当日余量选身份，活跃集合随需求伸缩</span>
            </div>
            <div className="farrow">
              <span className="lbl">当日累计达 daily_cap</span>
            </div>
            <div className="fnode" style={{ flex: 1.2, borderColor: '#fca5a5', background: '#fef2f2' }}>
              <b>
                当日耗尽 <span className="mono">{d.runShape.dailyExhausted}</span>
              </b>
              <span className="d">停派新会话，次日窗口重置自动恢复，无冷却态</span>
            </div>
          </div>
        </div>
        <div className="note">
          上两行是通道二周池的槽位调度（轮换/常驻），末行是通道一的日池轮换。通道一不占槽位，当日耗尽次日自动恢复。
          两个通道从<b>同一个储备队列</b>取新身份，按跨账（日池次数 + 周池美元）近期使用率<b>均衡出票</b>，
          防止少数身份被两本账同时打满。冻结不占槽位，任一状态都可进入。
        </div>
      </div>

      <h2>关键数字</h2>
      <div className="grid g4">
        {d.keyNumbers.map((s) => (
          <div className="card stat" key={s.sub}>
            <div className="num" style={s.numTone ? { color: s.numTone === 'warn' ? '#b45309' : undefined } : undefined}>
              {s.value}
            </div>
            <div className="sub">{s.sub}</div>
          </div>
        ))}
      </div>

      <h2>
        储备消耗预测 <span className="ref">按近 7 天消耗节奏外推 · 借鉴 cockpit-tools 配额预测</span>
      </h2>
      <div className="card">
        <div className="forecast">
          {d.forecast.map((day) => (
            <div key={day.label} className={`d ${day.covered ? 'covered' : 'gap'}${day.today ? ' today' : ''}`}>
              <span>{day.label}</span>
            </div>
          ))}
        </div>
        <div className="legend" style={{ marginTop: 10 }}>
          <span className="chip" style={{ borderColor: '#10b981' }}>■ 储备可覆盖</span>
          <span className="chip" style={{ borderColor: '#ef4444' }}>■ 缺口：储备耗尽但冷却中的身份还没到期</span>
        </div>
        <div className="note">
          绿色 = 储备够。红色 = 储备耗尽、最早一批冷却身份尚未到期，槽位会空转。
          缺口出现意味着 <b>登入速度跟不上</b> 或 <b>登记的坐席不够一个周期轮转</b>。
          要消除缺口：加快登记、或切到常驻策略降低周转。
        </div>
      </div>

      <div className="grid g2" style={{ marginTop: 14, alignItems: 'start' }}>
        <div className="card">
          <h3>Pod 槽位分布</h3>
          <PaginatedTable columns={podColumns} rows={d.podRows} getRowKey={(r) => r.pod} ariaLabel="Pod 槽位分布分页" />
        </div>
        <div className="card">
          <h3>
            准入状态 <span className="ref">生产设计篇 §8.4</span>
          </h3>
          <PaginatedTable
            columns={admissionColumns}
            rows={d.admission}
            getRowKey={(r) => r.code}
            ariaLabel="准入状态分页"
          />
          <div className="note">E3 决定轮换策略能否成立：重置窗口按身份算则轮换有效，按项目算则转常驻。</div>
        </div>
      </div>
    </>
  );
}
