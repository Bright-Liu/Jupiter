// 总览页：mock fixtures 导入即注册（design D3，页面自持 fixtures 与注册）
import "./data.js";
import { type ReactNode } from 'react';

import {
  AdminTokenPrompt,
  MissingDataSource,
  useAdminSession,
  useDataset,
  type DatasetState,
  type RecommendationItem,
} from '../../api/index.js';
import { PaginatedTable, type Column } from '../../pagination/index.js';
import { ADMISSION_ROWS, RECOMMENDATION_ACTION_LABELS, admissionColumns } from './constants.js';
import {
  loadOverviewForecast,
  loadOverviewPods,
  loadOverviewSnapshot,
  type DailyNodeView,
  type KeyNumberView,
  type OverviewPodRow,
  type RunShapeView,
} from './data.js';

/**
 * 总览页（complete-console-operations tasks 2.1.1-2.1.4）：运行形态、关键数字、
 * 储备消耗预测、Pod 槽位分布与准入状态。
 *
 * 每块一个数据集取数（useDataset）：snapshot 块（运行形态 + 关键数字共用一次
 * 取数）、forecast 块、pods 块；准入状态 E1-E7 是页内常量（constants.ts）。
 * 页面只消费投影后的视图模型与数据集状态，不区分数据源——live 下无端点的块
 * 由数据层标记、页面渲染块级「数据源未提供」占位，缺列显示「—」，不回退
 * fixtures 演示值。
 */

/**
 * 数据集渲染闸门（复用台账页 DatasetView 模式）：块级 loading/error 态。
 * 401 时传输层已清凭证，这里渲染凭证输入组件；其余失败按管理面文案表呈现
 * 原因，不渲染半截数据。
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

/** 日池节点：null 显示「—」；估算口径用角标标注并把口径说明放进 title。 */
function dailyNodeValue(node: DailyNodeView): ReactNode {
  return (
    <>
      <span className="mono" title={node.title || undefined}>
        {node.value === null ? '—' : node.value.toLocaleString()}
      </span>
      {node.estimated && (
        <span className="badge b-cold" style={{ marginLeft: 6 }} title={node.title || undefined}>
          估算
        </span>
      )}
    </>
  );
}

/** 运行形态图：数字全部来自视图模型（live=容量快照，mock=fixtures 演示值）。 */
function RunShapeCard({ d }: { d: RunShapeView }) {
  return (
    <div className="card">
      <div className="flow">
        <div className="frow">
          <div className="fnode" style={{ flex: 1.2, borderColor: '#a78bfa', background: '#f5f3ff' }}>
            <b>
              储备 <span className="mono">{d.reserve.toLocaleString()}</span>
            </b>
            <span className="d">已登记未登入，不占槽位</span>
          </div>
          <div className="farrow">
            <span className="lbl">槽位空出 → 登入</span>
          </div>
          <div className="fnode" style={{ flex: 2, borderColor: '#2563eb', background: '#eff6ff' }}>
            <b>
              在岗 <span className="mono">{d.active}</span> / 物理槽位 {d.slots}
            </b>
            <span className="d">3 Pod × 12 槽位；每个在岗身份绑一个官方 agy 进程</span>
          </div>
          <div className="farrow">
            <span className="lbl">用完 → 退出</span>
          </div>
          <div className="fnode" style={{ flex: 1.2, borderColor: '#f472b6', background: '#fdf2f8' }}>
            <b>
              冷却中 <span className="mono">{d.cooldown}</span>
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
              冻结 <span className="mono">{d.frozen}</span>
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
              日池活跃 {dailyNodeValue(d.dailyActive)}
            </b>
            <span className="d">assistant-adapter 按当日余量选身份，活跃集合随需求伸缩</span>
          </div>
          <div className="farrow">
            <span className="lbl">当日累计达 daily_cap</span>
          </div>
          <div className="fnode" style={{ flex: 1.2, borderColor: '#fca5a5', background: '#fef2f2' }}>
            <b>
              当日耗尽 {dailyNodeValue(d.dailyExhausted)}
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
  );
}

/** 关键数字卡：missing 卡渲染块级「数据源未提供」；带桩注记的卡加角标透传原文。 */
function KeyNumberGrid({ cards }: { cards: readonly KeyNumberView[] }) {
  return (
    <div className="grid g4">
      {cards.map((card, i) =>
        card.missing ? (
          <MissingDataSource
            key={i}
            title={card.missing.title}
            reason={card.missing.reason}
            source={card.missing.source}
          />
        ) : (
          <div className="card stat" key={i}>
            <div
              className="num"
              style={card.numTone === 'warn' ? { color: '#b45309' } : undefined}
              title={card.dashTitle}
            >
              {card.value}
            </div>
            <div className="sub">{card.sub}</div>
            {card.stubNote !== undefined && (
              <div style={{ marginTop: 4 }}>
                <span className="badge b-cold" title={`桩数据/待校准 · data_quality 注记：${card.stubNote}`}>
                  桩数据/待校准
                </span>
              </div>
            )}
          </div>
        ),
      )}
    </div>
  );
}

/** 运行形态与关键数字共用同一次快照取数：一个数据集状态，两段各自渲染。 */
function SnapshotSections() {
  const session = useAdminSession();
  const state = useDataset(loadOverviewSnapshot, [session.credentialVersion]);
  return (
    <DatasetView state={state}>
      {(d) => (
        <>
          <h2>
            运行形态 <span className="ref">生产设计篇 §6.3 · Pod 与槽位常驻，身份按额度消耗流转</span>
          </h2>
          <RunShapeCard d={d.runShape} />
          <h2>关键数字</h2>
          <KeyNumberGrid cards={d.keyNumbers} />
        </>
      )}
    </DatasetView>
  );
}

/** raise 建议的 blocked_by 未通过项文案；全部通过时为空串。 */
function failedChecksText(item: Extract<RecommendationItem, { action: 'raise_active_target' }>): string {
  const failed = item.blockedBy.filter((check) => !check.ok);
  if (failed.length === 0) return '';
  return ` · 未通过上限校验：${failed.map((check) => `${check.code}（${check.reason}）`).join('；')}`;
}

/** 一条建议：action 中文映射 + reason + 分支字段（步长/未通过项、停止条件）。 */
function RecommendationBar({ item }: { item: RecommendationItem }) {
  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: '8px 12px' }}>
      <b>{RECOMMENDATION_ACTION_LABELS[item.action]}</b>
      <div>{item.reason}</div>
      {item.action === 'raise_active_target' && (
        <div>
          建议步长 +{item.suggestedStep}
          {failedChecksText(item)}
        </div>
      )}
      {item.action === 'hold' && item.stopConditions.length > 0 && (
        <div>停止条件：{item.stopConditions.join('、')}</div>
      )}
    </div>
  );
}

/** 建议条列表：off/未初始化时 items 为空，显示「暂无建议」而非占位。 */
function RecommendationList({ mode, items }: { mode: 'off' | 'manual' | 'auto'; items: RecommendationItem[] }) {
  return (
    <div>
      <div className="note" style={{ marginTop: 0 }}>
        建议模式 <b className="mono">{mode}</b>（来自容量建议端点，与容量配置的 mode 同源；off 或未初始化时暂无建议）
      </div>
      {items.length === 0 ? (
        <div className="note">暂无建议</div>
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {items.map((item, i) => (
            <RecommendationBar key={i} item={item} />
          ))}
        </div>
      )}
    </div>
  );
}

/** 储备消耗预测区：live 渲染建议条 + 逐日序列占位；mock 保持 fixtures 演示格。 */
function ForecastSection() {
  const session = useAdminSession();
  const state = useDataset(loadOverviewForecast, [session.credentialVersion]);
  return (
    <>
      <h2>
        储备消耗预测 <span className="ref">按近 7 天消耗节奏外推 · 借鉴 cockpit-tools 配额预测</span>
        {state.status === 'ready' && state.data.source === 'live' && (
          <span
            className="badge b-cool"
            style={{ marginLeft: 8 }}
            title="建议为规则输出，不是精确预测；逐日序列与校准归 complete-capacity-runtime（E4/E7）"
          >
            估算 · 待 E4/E7 校准
          </span>
        )}
      </h2>
      <div className="card">
        <DatasetView state={state}>
          {(d) =>
            d.source === 'fixtures' ? (
              <>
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
              </>
            ) : (
              <>
                <RecommendationList mode={d.mode} items={d.items} />
                <MissingDataSource
                  title="逐日储备消耗序列"
                  reason="容量快照与建议端点没有逐日覆盖序列，无法外推储备耗尽日"
                  source="complete-capacity-runtime（E4/E7 校准后提供）"
                />
                <div className="note">
                  逐日覆盖格需要 14 天储备消耗序列，端点就绪前不渲染演示预测；上方建议是当前规则输出。
                </div>
              </>
            )
          }
        </DatasetView>
      </div>
    </>
  );
}

/** 无值单元格（live 缺列）：显示「—」并把口径说明放进 title。 */
function nullableCell(value: number | string | null): ReactNode {
  if (value === null) return <span title="逐 Pod 聚合端点未提供">—</span>;
  return String(value);
}

const podColumns: readonly Column<OverviewPodRow>[] = [
  { key: 'pod', header: 'Pod', cellClass: 'mono' },
  { key: 'slots', header: '槽位', cellClass: 'mono' },
  { key: 'busy', header: '忙', render: (r) => nullableCell(r.busy) },
  { key: 'warm', header: '暖空闲', render: (r) => nullableCell(r.warm) },
  { key: 'cold', header: '冷', render: (r) => nullableCell(r.cold) },
  { key: 'rateLimited', header: '限速冷却', render: (r) => nullableCell(r.rateLimited) },
  { key: 'memory', header: '内存', cellClass: 'mono', render: (r) => nullableCell(r.memory) },
];

/** Pod 槽位分布 + 准入状态：前者按数据集取数，后者是页内常量（两模式同一份）。 */
function PodsAndAdmission() {
  const session = useAdminSession();
  const state = useDataset(loadOverviewPods, [session.credentialVersion]);
  return (
    <div className="grid g2" style={{ marginTop: 14, alignItems: 'start' }}>
      <div className="card">
        <h3>Pod 槽位分布</h3>
        <DatasetView state={state}>
          {(d) => (
            <>
              <PaginatedTable
                columns={podColumns}
                rows={d.rows}
                getRowKey={(r) => r.pod}
                ariaLabel="Pod 槽位分布分页"
              />
              {d.source === 'live' && (
                <div className="note">
                  忙/暖空闲/冷/限速冷却与内存需要逐 Pod 状态聚合端点，当前后端未提供
                  （承接 complete-capacity-runtime、add-agy-runtime），这些列显示「—」。
                </div>
              )}
            </>
          )}
        </DatasetView>
      </div>
      <div className="card">
        <h3>
          准入状态 <span className="ref">生产设计篇 §8.4</span>
        </h3>
        <PaginatedTable
          columns={admissionColumns}
          rows={[...ADMISSION_ROWS]}
          getRowKey={(r) => r.code}
          ariaLabel="准入状态分页"
        />
        <div className="note">E3 决定轮换策略能否成立：重置窗口按身份算则轮换有效，按项目算则转常驻。</div>
      </div>
    </div>
  );
}

/** 总览页骨架：三段各自取数，互不阻塞（一段失败不拖垮其余块）。 */
export function OverviewPage() {
  return (
    <>
      <SnapshotSections />
      <ForecastSection />
      <PodsAndAdmission />
    </>
  );
}
