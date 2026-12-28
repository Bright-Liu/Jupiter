/**
 * 总览页数据层（complete-console-operations tasks 2.1.1-2.1.3）。
 *
 * OVERVIEW fixtures 保持 mock 演示值不变（App.test.tsx 探测词「Pod 槽位分布」
 * 与数值回归依赖它）。live 投影按块组装，每块一个页面本地 loader：
 * - snapshot 块（运行形态 + 关键数字共用一次取数）：GET /admin/v1/capacity 快照、
 *   /admin/v1/identities 登记身份总数、/admin/v1/callers 接入方数（数组长度）、
 *   台账 daily 聚合的日池两节点估算（design 第 2 节「总览」两行）；
 * - forecast 块：GET /admin/v1/capacity/recommendations 建议条；14 格逐日序列
 *   无端点（承接 complete-capacity-runtime），live 不返回演示格，页面渲染占位；
 * - pods 块：只投影 slot_capacity.per_pod 的 pod/slots 两列；
 * - 准入状态 E1-E7 是页内常量（constants.ts），不经取数。
 *
 * 模式分支经 api/ledger-data.ts 的 loadDataset 骨架完成（getApiMode 只在
 * api/ 数据层）；页面组件只消费投影后的视图模型与 useDataset 状态，不出现
 * 数据源分支（design 3.1）。
 */
import {
  AdminApiError,
  AdminTokenRequiredError,
  loadCapacityRecommendations,
  loadCapacitySummary,
  loadPoolDaily,
  loadPoolIdentities,
  registerMock,
  type IdentityAggregateRow,
  type OverviewData,
  type RecommendationItem,
  type RecommendationsResponse,
} from '../../api/index.js';
import { listCallers } from '../../api/admin-client.js';
import { loadDataset } from '../../api/ledger-data.js';

/**
 * 总览页 fixtures（假数据，形态对齐原型 tab-overview）。
 * 数字为演示值；live 接线后运行形态/关键数字/Pod 表由容量快照提供，
 * 预测格与当日美元估算无对应端点，live 下由页面渲染块级占位。
 */
export const OVERVIEW: OverviewData = {
  runShape: {
    reserve: 3842,
    active: 32,
    slots: 36,
    cooldown: 118,
    frozen: 1,
    dailyActive: 24,
    dailyExhausted: 6,
  },
  keyNumbers: [
    { value: '32 / 36', sub: '激活身份 / 物理槽位，当前建议 +4' },
    { value: '3,842', sub: '储备身份数，按当前消耗可撑 6.2 天', numTone: 'warn' },
    { value: '5.8 次/天', sub: '槽位周转率，每槽位每天换 5.8 个身份' },
    { value: '2.4 小时', sub: '身份平均在岗时长（用满一周额度所需）' },
  ],
  forecast: [
    { label: '今', covered: true, today: true },
    { label: '+1', covered: true, today: false },
    { label: '+2', covered: true, today: false },
    { label: '+3', covered: true, today: false },
    { label: '+4', covered: true, today: false },
    { label: '+5', covered: true, today: false },
    { label: '+6', covered: true, today: false },
    { label: '+7', covered: false, today: false },
    { label: '+8', covered: false, today: false },
    { label: '+9', covered: false, today: false },
    { label: '+10', covered: false, today: false },
    { label: '+11', covered: false, today: false },
    { label: '+12', covered: false, today: false },
    { label: '+13', covered: false, today: false },
  ],
  podRows: [
    { pod: 'seat-agent-7c9f', slots: 12, busy: 6, warm: 4, cold: 2, rateLimited: 0, memory: '5.1 / 8 GB' },
    { pod: 'seat-agent-7d2k', slots: 12, busy: 5, warm: 5, cold: 1, rateLimited: 1, memory: '5.4 / 8 GB' },
    { pod: 'seat-agent-7m4x', slots: 12, busy: 7, warm: 3, cold: 2, rateLimited: 0, memory: '5.8 / 8 GB' },
  ],
  admission: [
    { code: 'E1', content: 'Linux 容器跑 agy：登录 / 隔离 / 代理', status: '无账号部分完成', tone: 'cool' },
    { code: 'E2', content: '通道一身份归因', status: '已完成', tone: 'warm' },
    { code: 'E3', content: '配额口径与 agy -p /usage，调度策略前置', status: '待执行 · 最高优先', tone: 'busy' },
    { code: 'E5', content: 'streamAssist v1 与 v1alpha 对照', status: '已完成', tone: 'warm' },
    { code: 'E4, E6, E7', content: '限速 / New API 渠道接入 / 协议一致性', status: '待执行', tone: 'cold' },
  ],
};

// ---------- 视图模型（页面只认这些形状，不认数据源） ----------

/** 日池节点取值与口径标识：null 显示「—」；estimated=true 时节点带「估算」角标与口径 title。 */
export interface DailyNodeView {
  value: number | null;
  estimated: boolean;
  /** 口径说明（原生 title，悬停可见）；mock 演示值为空串。 */
  title: string;
}

/** 运行形态图数字（design 4.1）：capacity 快照主数字 + 日池两节点估算。 */
export interface RunShapeView {
  reserve: number;
  active: number;
  slots: number;
  cooldown: number;
  frozen: number;
  dailyActive: DailyNodeView;
  dailyExhausted: DailyNodeView;
}

/**
 * 关键数字卡。missing 卡整卡渲染块级「数据源未提供」；stubNote 非空加
 * 「桩数据/待校准」角标并透传 data_quality 注记原文；dashTitle 是「—」
 * 占位的口径说明。
 */
export interface KeyNumberView {
  value: string;
  sub: string;
  numTone?: 'ok' | 'warn' | 'bad';
  /** 桩源键（snapshot.data_quality 的键名）。 */
  stubOf?: 'queue' | 'logins' | 'cache';
  /** 桩注记原文（data_quality 注记），角标 title 展示。 */
  stubNote?: string;
  dashTitle?: string;
  /** 整卡无数据源：渲染 MissingDataSource（title/reason/source）。 */
  missing?: { title: string; reason: string; source: string };
}

/** 快照块：运行形态与关键数字共用同一次取数（同源：capacity + identities + callers + daily）。 */
export interface OverviewSnapshotData {
  runShape: RunShapeView;
  keyNumbers: KeyNumberView[];
}

/** 预测区数据：mock 是 fixtures 演示格；live 是规则建议（逐日序列无端点，不返回演示格）。 */
export type OverviewForecastData =
  | { source: 'fixtures'; forecast: OverviewData['forecast'] }
  | { source: 'live'; mode: RecommendationsResponse['mode']; items: RecommendationItem[] };

/** Pod 表行：live 只有 pod/slots 有值，其余列 null 显示「—」（逐 Pod 聚合端点缺）。 */
export interface OverviewPodRow {
  pod: string;
  slots: number;
  busy: number | null;
  warm: number | null;
  cold: number | null;
  rateLimited: number | null;
  memory: string | null;
}

export interface OverviewPodsData {
  source: 'fixtures' | 'live';
  rows: OverviewPodRow[];
}

// ---------- fixtures → 视图模型（mock 模拟器返回值，保证 mock 渲染与现状一致） ----------

function fixturesRunShape(): RunShapeView {
  const r = OVERVIEW.runShape;
  return {
    reserve: r.reserve,
    active: r.active,
    slots: r.slots,
    cooldown: r.cooldown,
    frozen: r.frozen,
    dailyActive: { value: r.dailyActive, estimated: false, title: '' },
    dailyExhausted: { value: r.dailyExhausted, estimated: false, title: '' },
  };
}

function fixturesPodRow(row: OverviewData['podRows'][number]): OverviewPodRow {
  return { ...row };
}

// ---------- live 投影 ----------

/** 日池口径注记（E8 未定，见 add-seat-pool-scheduling 5.5）。 */
const DAILY_E8_NOTE = '日池口径待 E8（add-seat-pool-scheduling 5.5）';

/**
 * 日池估算的容错：台账聚合不可达/未部署时返回 null，日池两节点显示「—」，
 * 不拖垮同一次取数的运行形态与关键数字。401 不容错——凭证被拒必须交给
 * 闸门的 auth 分支回 token 输入。
 */
function tolerateDailyFailure(err: unknown): IdentityAggregateRow[] | null {
  if (err instanceof AdminTokenRequiredError || (err instanceof AdminApiError && err.status === 401)) throw err;
  return null;
}

async function loadLiveSnapshot(signal?: AbortSignal): Promise<OverviewSnapshotData> {
  const [capacity, identities, callers, daily] = await Promise.all([
    loadCapacitySummary(signal),
    loadPoolIdentities(signal),
    listCallers(signal),
    loadPoolDaily(signal).catch(tolerateDailyFailure),
  ]);
  // /capacity 响应是 { snapshot, config, dataQuality } 包装，运行形态与关键数字只用快照
  const summary = capacity.snapshot;

  const runShape: RunShapeView = {
    // reserve/actual_active/slot_capacity.total/state_counts 都指向快照字段
    reserve: summary.reserve,
    active: summary.actualActive,
    slots: summary.slotCapacity.total,
    cooldown: summary.stateCounts.cooldown,
    frozen: summary.stateCounts.frozen,
    dailyActive:
      daily === null
        ? { value: null, estimated: true, title: `台账聚合不可用，无法估算；${DAILY_E8_NOTE}` }
        : {
            // 估算口径：daily 聚合中有消耗（有尝试）的身份行数；聚合缺省近 7 天
            value: daily.filter((row) => row.attemptsCount > 0).length,
            estimated: true,
            title: `估算：台账 daily 聚合（缺省近 7 天）中有消耗的身份行数；${DAILY_E8_NOTE}`,
          },
    // 当日耗尽无可靠口径（E8 未定），显示「—」不估算
    dailyExhausted: { value: null, estimated: true, title: `当日耗尽无可靠口径；${DAILY_E8_NOTE}` },
  };

  const dq = summary.dataQuality;
  const keyNumbers: KeyNumberView[] = [
    {
      value: `${summary.actualActive} / ${summary.slotCapacity.total}`,
      sub:
        summary.activeTarget === null
          ? '激活身份 / 物理槽位'
          : `激活身份 / 物理槽位 · 激活目标 ${summary.activeTarget}`,
    },
    { value: summary.reserve.toLocaleString(), sub: `储备身份数 · 登记身份共 ${identities.length} 个` },
    { value: String(callers.length), sub: '接入方（New API 实例）' },
    {
      value: String(summary.queueDepth),
      sub: `队列深度 · 派单等待 p95 ${
        summary.dispatchWaitP95Ms === null ? '—' : `${summary.dispatchWaitP95Ms} ms`
      }`,
      stubOf: 'queue',
      stubNote: dq.queue,
    },
    { value: String(summary.loginsLastHour), sub: '近一小时登入身份数', stubOf: 'logins', stubNote: dq.logins },
    { value: String(summary.stickyBindings), sub: '粘滞绑定（会话钉住身份）' },
    { value: String(summary.rebindsLastHour), sub: '近一小时重绑次数' },
    {
      value: '—',
      sub: '槽位周转率（无数据源）',
      dashTitle: '周转率需要按槽位的逐日换身份序列，容量快照未提供（E7 · complete-capacity-runtime）',
    },
    {
      value: '—',
      sub: '身份平均在岗时长（无数据源）',
      dashTitle: '在岗时长需要登入/退出事件序列，容量快照未提供（complete-capacity-runtime）',
    },
    {
      value: '',
      sub: '',
      missing: {
        title: '当日消耗估算',
        reason: '台账只有 token 与查询次数，没有金额端点',
        source: 'seat-ledger 台账 API（complete-ledger-pipeline）',
      },
    },
  ];
  // data_quality.cache 注记对应缓存 token 基线（E7）：快照没有缓存类数字卡，
  // 无处挂角标，注记在容量页压力卡透出，这里不重复。
  return { runShape, keyNumbers };
}

async function loadLiveForecast(signal?: AbortSignal): Promise<OverviewForecastData> {
  const rec = await loadCapacityRecommendations(signal);
  return { source: 'live', mode: rec.mode, items: rec.items };
}

async function loadLivePods(signal?: AbortSignal): Promise<OverviewPodsData> {
  const { snapshot } = await loadCapacitySummary(signal);
  // per_pod 是 { pod: 槽位数 }：只投影 pod/slots 两列，逐 Pod 状态与内存无端点（tasks 1.6）
  const rows: OverviewPodRow[] = Object.entries(snapshot.slotCapacity.perPod)
    .map(([pod, slots]) => ({ pod, slots, busy: null, warm: null, cold: null, rateLimited: null, memory: null }))
    .sort((a, b) => (a.pod < b.pod ? -1 : a.pod > b.pod ? 1 : 0));
  return { source: 'live', rows };
}

// ---------- 页面取数入口（mock 走注册表，live 走上面投影） ----------

/** 运行形态 + 关键数字块：一次取 capacity/identities/callers/daily 四源。 */
export async function loadOverviewSnapshot(signal?: AbortSignal): Promise<OverviewSnapshotData> {
  return loadDataset('overview:snapshot', 'overview', (sig) => loadLiveSnapshot(sig), undefined, signal);
}

/** 储备消耗预测块：live 接建议端点；mock 返回 fixtures 演示格。 */
export async function loadOverviewForecast(signal?: AbortSignal): Promise<OverviewForecastData> {
  return loadDataset('overview:forecast', 'overview', (sig) => loadLiveForecast(sig), undefined, signal);
}

/** Pod 槽位分布块：mock 整行 fixtures；live 只投影 pod/slots 两列。 */
export async function loadOverviewPods(signal?: AbortSignal): Promise<OverviewPodsData> {
  return loadDataset('overview:pods', 'overview', (sig) => loadLivePods(sig), undefined, signal);
}

// ---------- mock 注册 ----------

// 本页块大多不分页，模拟器直接返回 fixtures 投影（数值与现状一致）。
// 原 'overview' 整页键随 usePageData 移除而退役：页面改经上述数据集键取数。
registerMock('overview:snapshot', async () => ({
  runShape: fixturesRunShape(),
  keyNumbers: OVERVIEW.keyNumbers.map((s) => ({ value: s.value, sub: s.sub, numTone: s.numTone })),
}));
registerMock('overview:forecast', async () => ({
  source: 'fixtures' as const,
  forecast: OVERVIEW.forecast,
}));
registerMock('overview:pods', async () => ({
  source: 'fixtures' as const,
  rows: OVERVIEW.podRows.map(fixturesPodRow),
}));
