// mock fixtures：导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { useState } from 'react';

import { NotReadyPlaceholder, usePageData, type CapacityData, type StatItem } from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';

function StatCard({ s }: { s: StatItem }) {
  const color = s.numTone === 'warn' ? '#b45309' : s.numTone === 'bad' ? '#b91c1c' : s.numTone === 'ok' ? '#15803d' : undefined;
  return (
    <div className="card stat">
      <div className="num" style={color ? { color } : undefined}>{s.value}</div>
      <div className="sub">{s.sub}</div>
    </div>
  );
}

type DrainRow = CapacityData['draining'][number];
const drainColumns: Column<DrainRow>[] = [
  { key: 'identity', header: '身份', cellClass: 'mono' },
  { key: 'inflight', header: '在途回合', cellClass: 'mono' },
  { key: 'stickyBindings', header: '未过期粘滞绑定', cellClass: 'mono' },
  { key: 'status', header: '排空状态', render: (r) => <span className={`badge b-${r.statusTone}`}>{r.status}</span> },
  { key: 'canExit', header: '可退出', render: (r) => (r.canExit ? '是' : '否') },
];

type LogRow = CapacityData['changeLog'][number];
const logColumns: Column<LogRow>[] = [
  { key: 'time', header: '时间', cellClass: 'mono' },
  { key: 'trigger', header: '触发' },
  { key: 'change', header: '调整', cellClass: 'mono' },
  { key: 'sessionImpact', header: '会话影响' },
  { key: 'result', header: '结果', render: (r) => <span className={`badge b-${r.resultTone}`}>{r.result}</span> },
];

/** 容量与弹性页：容量控制卡、当前压力与 SLA、日池活跃集合、调整判定表。 */
export function CapacityPage() {
  const result = usePageData<CapacityData>('capacity');
  const [target, setTarget] = useState<string | null>(null);

  if (result.status === 'not_ready') {
    return <NotReadyPlaceholder page="容量与弹性" reason={result.reason} />;
  }
  if (result.status === 'loading') {
    return <div className="note">加载中…</div>;
  }
  const d = result.data;
  const c = d.controls;
  return (
    <>
      <h2 style={{ marginTop: 0 }}>
        容量控制 <span className="ref">生产设计篇 §8.3 · 物理槽位与激活身份数分开管理</span>
      </h2>
      <div className="card">
        <div className="toolbar" style={{ marginBottom: 10 }}>
          <span style={{ color: 'var(--muted)' }}>调整模式</span>
          <div className="seg">
            <button type="button">关闭自动</button>
            <button type="button" className="active">人工</button>
            <button type="button" disabled title="E4/E7 校准后开放">自动</button>
          </div>
          <span className="chip on">只调整激活身份数</span>
          <span className="sp" />
          <span className="note" style={{ margin: 0 }}>Pod 副本由 HPA / SRE 管理</span>
        </div>
        <div className="grid g4">
          <div>
            <h3>激活身份目标</h3>
            <input
              className="chip"
              style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }}
              value={target ?? String(c.activeTarget)}
              onChange={(e) => setTarget(e.target.value)}
              aria-label="激活身份目标"
            />
            <div className="note">当前实际在岗 {c.activeTarget} / 物理槽位 36</div>
          </div>
          <div>
            <h3>坐席号硬上限</h3>
            <input className="chip" style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }} value={String(c.hardCap)} readOnly aria-label="坐席号硬上限" />
            <div className="note"><b>不会自动突破</b>，防止一次使用过多坐席</div>
          </div>
          <div>
            <h3>每小时新登入上限</h3>
            <input className="chip" style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }} value={String(c.hourlyLoginLimit)} readOnly aria-label="每小时新登入上限" />
            <div className="note">本小时已登入 {c.loggedInThisHour}，登入失败 {c.loginFailed}</div>
          </div>
          <div>
            <h3>单次扩容步长 / 冷却</h3>
            <input className="chip" style={{ padding: '6px 10px', width: '100%', fontSize: 18, fontWeight: 700 }} value={c.stepAndCooldown} readOnly aria-label="单次扩容步长与冷却" />
            <div className="note">缩容每次 ≤2，冷却 30m</div>
          </div>
        </div>
        <div style={{ marginTop: 12 }}>
          <button type="button" className="btn pri">应用激活目标</button>{' '}
          <button type="button" className="btn">提交 Pod 扩容申请</button>{' '}
          <span className="note" style={{ marginLeft: 8 }}>变更记录操作人、原因、前后值与触发指标</span>
        </div>
      </div>

      <div className="warnbox" style={{ marginTop: 14 }}>
        <b>{d.suggestion.headline}</b>
        <br />
        {d.suggestion.basis}
        <div style={{ marginTop: 8 }}>
          <button type="button" className="btn pri sm">采纳并调到 36</button>{' '}
          <button type="button" className="btn sm">保持观察</button>{' '}
          <span className="note">自动模式下将按策略执行，并受步长与冷却限制</span>
        </div>
      </div>

      <h2>当前压力与 SLA</h2>
      <div className="grid g4">
        {d.pressure.slice(0, 4).map((s) => <StatCard key={s.sub} s={s} />)}
      </div>
      <div className="grid g4" style={{ marginTop: 12 }}>
        {d.pressure.slice(4).map((s) => <StatCard key={s.sub} s={s} />)}
      </div>

      <h2>
        通道一 · 日池活跃集合 <span className="ref">不占槽位 · 与通道二共享储备 · ADR-010</span>
      </h2>
      <div className="grid g4">
        {d.dailyPoolStats.map((s) => <StatCard key={s.sub} s={s} />)}
      </div>
      <div className="card" style={{ marginTop: 12 }}>
        <div className="toolbar" style={{ marginBottom: 4 }}>
          <span style={{ color: 'var(--muted)' }}>单身份日上限口径</span>
          <div className="seg">
            <button type="button" className="active">均衡目标 120</button>
            <button type="button">上游硬限 200</button>
          </div>
          <span style={{ color: 'var(--muted)' }}>目标使用率 r</span>
          <input className="chip" style={{ padding: '4px 10px', width: 70 }} value="60%" readOnly aria-label="目标使用率" />
          <span className="sp" />
          <span className="note" style={{ margin: 0 }}>口径切换待 E8 定案；变更记录操作人与审计</span>
        </div>
        <div className="note">
          活跃身份下限 = 需求 ÷（daily_cap × r）。低谷时把闲置身份回收回共享储备，出票按跨账使用率均衡取用。
          日池耗尽异常与均衡度偏离进告警。
        </div>
      </div>

      <h2>
        调整判定表 <span className="ref">阈值为初始值，E4 / E7 后校准 · 生产设计篇 §8.3</span>
      </h2>
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>信号</th>
              <th>当前值</th>
              <th>扩容条件</th>
              <th>缩容条件</th>
              <th>持续时间</th>
              <th>动作</th>
            </tr>
          </thead>
          <tbody>
            {d.adjustRules.map((r) => (
              <tr key={r.signal}>
                <td>{r.signal}</td>
                <td className="mono" style={r.currentTone === 'warn' ? { color: '#b45309' } : undefined}>{r.current}</td>
                <td className="mono">{r.scaleUp}</td>
                <td className="mono">{r.scaleDown}</td>
                <td>{r.duration}</td>
                <td><span className={`badge b-${r.actionTone}`}>{r.action}</span></td>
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
          <PaginatedTable columns={drainColumns} rows={d.draining} getRowKey={(r) => r.identity} ariaLabel="缩容排空分页" />
          <div className="note">
            身份退出只选无在途回合且无未过期绑定的对象。Pod 排空时，仍有绑定的身份可漂移到其他 Pod，身份与会话归属不变；
            超过排空时限只告警，不强杀。
          </div>
        </div>
        <div className="card">
          <h3>容量变更记录</h3>
          <PaginatedTable columns={logColumns} rows={d.changeLog} getRowKey={(r) => r.time + r.trigger} ariaLabel="容量变更记录分页" />
          <div className="note">每次记录触发指标、前后值、步长、操作人或策略版本。自动执行也要能回放原因。</div>
        </div>
      </div>
    </>
  );
}
