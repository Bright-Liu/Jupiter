import type {
  AlertsData,
  AlertLevel,
  BreakerStatus,
  SchedulingEventRow,
  SchedulingEventsQuery,
} from '../../api/index.js';
import { getApiMode, registerMock } from '../../api/index.js';

/**
 * 告警与熔断页数据层（complete-console-operations tasks 2.5.1-2.5.4）。
 *
 * 两类取数：
 * - 数据集块（熔断横幅、事件流）：页面经 api/console-data.ts 的
 *   loadAlertsBreaker / loadAlertsEvents 取数，live 走调度事件端点，mock 走
 *   本文件注册的模拟器——在 fixtures 上复刻服务端 identity_id/kind 过滤、
 *   event_id 升序、limit/offset 切片与 total（对齐 ledger-mock.ts 做法）。
 * - 本地 gap loader（403 四分类、告警规则、可观测 SLO）：无后端数据源，
 *   live 返回常量行（weekly=null）或 null（页面渲染 MissingDataSource），
 *   mock 返回 fixtures，原型评审不丢内容。getApiMode 只在本数据层出现。
 */

/** 告警与熔断页 fixtures：熔断状态、403 四分类、告警规则、事件流、可观测指标。 */
export const ALERTS: AlertsData = {
  breaker: {
    active: true,
    channel: '通道二整池',
    reason: 'tos_violation',
    identity: 'seat-0031',
    time: '昨日 22:31（演练注入）',
  },
  f403: [
    { type: '条款类', identify: 'TOS_VIOLATION / appeal / banned / suspended', handling: '身份永久标记，整池熔断，所有路由 503', recovery: '人工确认后恢复通道，身份不恢复', weekly: '1（演练）' },
    { type: '认证类', identify: '登录态失效、许可、OAuth 错误码', handling: '30 秒宽限后异步复探。两次确认才隔离', recovery: '复探通过即恢复，否则转冷却中重新登入', weekly: '3' },
    { type: '模型白名单拒绝', identify: '请求的模型不在该身份可用范围', handling: '忽略，不算健康问题', recovery: '该模型对此身份禁用', weekly: '17' },
    { type: '人机验证', identify: '响应要求完成验证挑战', handling: '身份隔离 10 分钟。24 小时内两个身份触发即整池熔断', recovery: '隔离期满复探', weekly: '0' },
  ],
  rules: [
    { name: '条款类 403', condition: '任一身份出现一次', level: 'crit', action: '整池熔断，呼叫值班', mode: '强制', modeTone: 'frozen' },
    { name: '接入方鉴权失败', condition: '同一 caller 5 分钟内 401 或 403 超阈值', level: 'high', action: '检查轮换遗漏或授权变更，必要时只停用该 caller', mode: '强制', modeTone: 'frozen' },
    { name: '人机验证连发', condition: '24 小时内两个身份触发', level: 'crit', action: '整池熔断', mode: '强制', modeTone: 'frozen' },
    { name: '储备不足', condition: '储备可撑天数 < 3 天', level: 'high', action: '告警，提示加快登记或切常驻', mode: '强制', modeTone: 'frozen' },
    { name: 'CD 来源为兜底', condition: '当日退出身份中兜底占比 > 20%', level: 'warn', action: '提示 agy -p /usage 可能不可用', mode: '强制', modeTone: 'frozen' },
    { name: '限速类 429 频率', condition: '单身份 10 分钟内两次', level: 'high', action: '该身份进限速冷却', mode: '强制', modeTone: 'frozen' },
    { name: '槽位空转', condition: '有空槽但无可登入储备，持续 10 分钟', level: 'high', action: '告警，登入速度或储备不够', mode: '影子运行', modeTone: 'cool' },
    { name: '用完判据过敏', condition: '身份消耗 < 50% 上限即退出，日超 5 个', level: 'warn', action: '人工核对判据阈值', mode: '影子运行', modeTone: 'cool' },
    { name: 'quotatype 出现按量', condition: '任一请求的 quotatype 为 PAYG', level: 'crit', action: '排查身份登录模式，可能是 ADC 模式', mode: '强制', modeTone: 'frozen' },
    { name: '对账偏差', condition: '台账与官方日志差超阈值', level: 'warn', action: '人工核对', mode: '强制', modeTone: 'frozen' },
    { name: 'agy 版本变化', condition: '金丝雀版本与基线不一致', level: 'warn', action: '暂停通道二，跑回归', mode: '强制', modeTone: 'frozen' },
    { name: 'PAYG 开关', condition: '超额按量付费被打开', level: 'high', action: '关闭并排查', mode: '强制', modeTone: 'frozen' },
  ],
  events: [
    { time: '14:02', level: 'warn', text: 'seat-0234 收到限速 429 #1（窗口计数 1/2）', action: '继续观察，无动作' },
    { time: '13:55', level: 'warn', text: 'seat-0203 收到配额 429', action: '判用完 C → 进冷却中，CD 取官方 reset_time 12-29 09:14' },
    { time: '13:47', level: 'info', text: 'agy 1.6.1 金丝雀回归 48h 通过', action: '版本进镜像白名单' },
    { time: '11:20', level: 'info', text: 'seat-0067 冷却截止，预热通过', action: '回储备队列' },
    { time: '09:15', level: 'high', text: '储备可撑天数降至 6.2 天，第 7 天起有缺口', action: '告警已发；建议：加快登记 200 个坐席' },
    { time: '09:14', level: 'warn', text: 'seat-0061 冷却截止，预热中', action: '经 agy -p 发预热请求' },
    { time: '昨日 22:31', level: 'crit', text: '【演练】seat-0031 注入 TOS_VIOLATION', action: '整池熔断 → 值班确认 → 解除；全流程 42 秒' },
  ],
  observability: [
    { value: '99.7%', sub: '月度可用性（目标 ≥ 99.5%）' },
    { value: '1.9s', sub: '首分片延迟 p95（目标 < 3s）' },
    { value: '42s', sub: '403 到熔断生效（目标 < 1 分钟）' },
    { value: '2.1min', sub: '告警触达（目标 < 3 分钟）' },
  ],
};

// ---------- alerts:events 数据集模拟器（mock/live 同构） ----------

/**
 * mock 事件行的 level → 真实调度事件 kind 反查表（design 4.5 正向映射的逆）。
 * kind 全部取服务端真实词汇（seat-router 事件表）。正向映射不产生 high 级别
 * （live 只有 crit/warn/info），high 行反查取 warn 类的 dispatch_unavailable，
 * 该行在事件流里按「中」渲染——mock 行经页面同一 kind→级别投影的显示差异，
 * fixtures 本体数值不改。
 */
const LEVEL_TO_KIND: Record<AlertLevel, string> = {
  crit: 'channel_frozen',
  high: 'dispatch_unavailable',
  warn: 'quota_exhausted',
  info: 'dispatch_finished',
};

/** 原型事件文案里的坐席身份号；无身份的行（金丝雀回归、储备天数）取 null。 */
const IDENTITY_IN_TEXT = /seat-\d+/;

/** 原型事件行（展示形状）→ 调度事件行（SchedulingEventRow）。 */
function fixtureEventToRow(row: AlertsData['events'][number], eventId: number): SchedulingEventRow {
  return {
    eventId,
    // 原型 time 是展示文案（'14:02'、'昨日 22:31'）不是 ISO；formatLocalClock/
    // formatLocalDateTime 对无效日期回退原串，事件流时间列按原文案展示。
    ts: row.time,
    identityId: IDENTITY_IN_TEXT.exec(row.text)?.[0] ?? null,
    callerId: null,
    kind: LEVEL_TO_KIND[row.level],
    reason: row.text,
    correlationId: null,
    actor: null,
    sourceIp: null,
    beforeState: null,
    afterState: null,
    // 已执行动作放 details.note：页面动作列优先取 details 处置字段（design 4.5）。
    details: { note: row.action },
  };
}

/**
 * mock 调度事件行集。fixtures 数组是「最新在前」的展示序；event_id 升序等价
 * 时间序（bigserial），与服务端一致，故 id 从数组尾部起编——同一 limit/offset
 * 查询在 mock 与 fake live 上得到语义相同的页。
 */
const MOCK_EVENT_ROWS: SchedulingEventRow[] = ALERTS.events.map((row, i) =>
  fixtureEventToRow(row, ALERTS.events.length - i),
);

registerMock('alerts:events', async (query) => {
  const q = (query ?? {}) as Partial<SchedulingEventsQuery>;
  const limit = q.limit ?? 50;
  const offset = q.offset ?? 0;
  const filtered = MOCK_EVENT_ROWS.filter((row) => {
    if (q.identityId !== undefined && row.identityId !== q.identityId) return false;
    if (q.kind !== undefined && row.kind !== q.kind) return false;
    return true;
  });
  return {
    events: filtered.slice(offset, offset + limit),
    total: filtered.length,
  };
});

// ---------- alerts:breaker 数据集模拟器 ----------

registerMock('alerts:breaker', async () => {
  // 语义对齐 ALERTS.breaker fixture：通道二整池熔断、tos_violation、seat-0031；
  // 行形状与 live 的事件重建结果（BreakerStatus）一致。before/after 取熔断器
  // 自身的 active/inactive 文本（services/seat-router breaker-store.ts 头注释）。
  const event: SchedulingEventRow = {
    eventId: 1001,
    ts: ALERTS.breaker.time,
    identityId: ALERTS.breaker.identity,
    callerId: null,
    kind: 'channel_frozen',
    reason: ALERTS.breaker.reason,
    correlationId: null,
    actor: 'fault-handler',
    sourceIp: null,
    beforeState: 'active',
    afterState: 'inactive',
    details: { scope: 'channel:channel2' },
  };
  const status: BreakerStatus = { active: true, scope: 'channel:channel2', kind: 'channel_frozen', event };
  return status;
});

// ---------- 本地 gap loader（无后端数据源的块，live/mock 分叉只在这里） ----------

/** 403 四分类行： weekly 在 live 无来源（null → 页面显示「—」），mock 用 fixtures 文案。 */
export interface AlertsF403Row {
  type: string;
  identify: string;
  handling: string;
  recovery: string;
  weekly: string | null;
}

/**
 * 403 四分类表（页内常量，design 第 2 节「告警 · 403 四分类表」行）：
 * 参照内容两模式一致；本周次数无数据源，live 返回 null 计数。
 */
export async function loadAlertsF403(): Promise<AlertsF403Row[]> {
  if (getApiMode() === 'live') {
    return ALERTS.f403.map((row) => ({ ...row, weekly: null }));
  }
  return ALERTS.f403.map((row) => ({ ...row }));
}

/** 告警规则行（fixtures 形状；Alertmanager 规则求值端点缺，live 返回 null）。 */
export type AlertsRuleRow = AlertsData['rules'][number];

/**
 * 告警规则与通知区（design 4.5）：live 无数据源返回 null，页面渲染
 * MissingDataSource（承接 add-observability-stack）；mock 返回 fixtures。
 */
export async function loadAlertRules(): Promise<AlertsRuleRow[] | null> {
  return getApiMode() === 'live' ? null : ALERTS.rules.map((row) => ({ ...row }));
}

/** 可观测 SLO 卡行（fixtures 形状；metrics 端点未接，live 返回 null）。 */
export type ObservabilityStat = AlertsData['observability'][number];

/**
 * 可观测 SLO 指标卡（design 4.5）：live 无数据源返回 null，页面渲染
 * MissingDataSource（承接 add-observability-stack）；mock 返回 fixtures。
 */
export async function loadObservabilityStats(): Promise<ObservabilityStat[] | null> {
  return getApiMode() === 'live' ? null : ALERTS.observability.map((row) => ({ ...row }));
}

// 整页 mock 保留（design D3 组合根）：不再被页面消费，但维持注册表完整，
// 避免外部把 'alerts' 当页面键取数时得到接线缺口。
registerMock('alerts', async () => ALERTS);
