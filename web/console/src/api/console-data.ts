import {
  fetchBreakerStatus,
  fetchIdentities,
  fetchSchedulingEvents,
  fetchSchedulingPolicy,
  fetchSchedulingState,
} from './live-scheduling.js';
import {
  fetchCapacity,
  fetchCapacityEvents,
  fetchCapacityRecommendations,
  fetchDrains,
} from './live-capacity.js';
import { loadDataset, loadIdentityUsage } from './ledger-data.js';
import type {
  BreakerStatus,
  CapacityEvent,
  CapacityEventsQuery,
  CapacitySummaryResponse,
  DrainTask,
  IdentityAdminRow,
  PolicyRecord,
  RecommendationsResponse,
  SchedulingEventRow,
  SchedulingEventsQuery,
  SchedulingStateQuery,
  SchedulingStateRow,
} from './types.js';

/**
 * 调度/容量数据集的模式切换与取数（complete-console-operations task 1.3）。
 *
 * 与 ledger-data.ts 同款骨架：数据集键带页面前缀，live 走 live-scheduling /
 * live-capacity 客户端，mock 走各页 data.ts 注册的模拟器（fixtures 上实现
 * 与服务端相同的过滤、limit/offset 切片、total 与空结果）。页面只依赖投影
 * 行类型与 useDataset 状态，不出现数据源分支；live 下无数据源的块由页面
 * 渲染 MissingDataSource，mock 模式仍由 fixtures 供数。
 *
 * 同一底层端点可挂多个数据集键（policy:events / pool:events / alerts:events
 * 都读 /admin/v1/scheduling/events）：键表达「页面哪块在用」，mock 模拟器
 * 按键各喂各的 fixtures，互不串扰。
 */

/** 调度/容量五页的分页数据集键（tasks 1.3 清单 + pool:events 供生命周期块）。 */
export type ConsoleDatasetKey =
  | 'pool:state'
  | 'pool:identities'
  | 'pool:daily'
  | 'pool:events'
  | 'policy:record'
  | 'policy:events'
  | 'capacity:summary'
  | 'capacity:recommendations'
  | 'capacity:drains'
  | 'capacity:events'
  | 'alerts:events'
  | 'alerts:breaker';

/** 坐席池 · 在岗/冷却/冻结三子视图共用：服务端分页的调度状态查询。 */
export async function loadPoolState(
  query: SchedulingStateQuery,
  signal?: AbortSignal,
): Promise<{ rows: SchedulingStateRow[]; total: number }> {
  return loadDataset('pool:state', 'pool', (sig) => fetchSchedulingState(query, sig), query, signal);
}

/** 坐席池 · 储备子视图与总览储备计数：身份全量列表（端点无分页，缺口见 tasks 1.6）。 */
export async function loadPoolIdentities(signal?: AbortSignal): Promise<IdentityAdminRow[]> {
  return loadDataset('pool:identities', 'pool', (sig) => fetchIdentities(sig), undefined, signal);
}

/** 坐席池 · 通道一日池（总览日池节点共用）：台账身份聚合 daily 维度。 */
export async function loadPoolDaily(signal?: AbortSignal): Promise<Awaited<ReturnType<typeof loadIdentityUsage>>> {
  return loadDataset('pool:daily', 'pool', (sig) => loadIdentityUsage({ kinds: ['daily'] }, sig), undefined, signal);
}

/** 坐席池 · 生命周期子视图：按身份过滤的调度事件分页。 */
export async function loadPoolLifecycleEvents(
  query: SchedulingEventsQuery,
  signal?: AbortSignal,
): Promise<{ events: SchedulingEventRow[]; total: number }> {
  return loadDataset('pool:events', 'pool', (sig) => fetchSchedulingEvents(query, sig), query, signal);
}

/** 调度策略 · 当前策略卡：policy 为 null 表示服务端尚未写入策略（空态而非报错）。 */
export async function loadPolicyRecord(signal?: AbortSignal): Promise<PolicyRecord | null> {
  return loadDataset('policy:record', 'policy', (sig) => fetchSchedulingPolicy(sig), undefined, signal);
}

/** 调度策略 · 派单理由表：调度事件分页（联调确认真实 kind，候选 dispatch_finished）。 */
export async function loadPolicyEvents(
  query: SchedulingEventsQuery,
  signal?: AbortSignal,
): Promise<{ events: SchedulingEventRow[]; total: number }> {
  return loadDataset('policy:events', 'policy', (sig) => fetchSchedulingEvents(query, sig), query, signal);
}

/** 容量 · 控制卡/压力卡与总览运行形态共用：快照 + 配置 + 数据质量注记。 */
export async function loadCapacitySummary(signal?: AbortSignal): Promise<CapacitySummaryResponse> {
  return loadDataset('capacity:summary', 'capacity', (sig) => fetchCapacity(sig), undefined, signal);
}

/** 容量 · 建议条与总览预测区共用：规则输出建议，不是精确预测。 */
export async function loadCapacityRecommendations(signal?: AbortSignal): Promise<RecommendationsResponse> {
  return loadDataset(
    'capacity:recommendations',
    'capacity',
    (sig) => fetchCapacityRecommendations(sig),
    undefined,
    signal,
  );
}

/** 容量 · 排空表：无分页；identity 行 pending=null，Pod 行带粘滞清单。 */
export async function loadDrains(signal?: AbortSignal): Promise<DrainTask[]> {
  return loadDataset('capacity:drains', 'capacity', (sig) => fetchDrains(sig), undefined, signal);
}

/** 容量 · 变更记录：服务端分页，事件 id 倒序（最新在前）。 */
export async function loadCapacityEventPage(
  query: CapacityEventsQuery,
  signal?: AbortSignal,
): Promise<{ events: CapacityEvent[]; total: number }> {
  return loadDataset('capacity:events', 'capacity', (sig) => fetchCapacityEvents(query, sig), query, signal);
}

/** 告警 · 事件流：调度事件分页。 */
export async function loadAlertsEvents(
  query: SchedulingEventsQuery,
  signal?: AbortSignal,
): Promise<{ events: SchedulingEventRow[]; total: number }> {
  return loadDataset('alerts:events', 'alerts', (sig) => fetchSchedulingEvents(query, sig), query, signal);
}

/**
 * 告警 · 熔断横幅：由三类事件按 event_id 重建当前态（每 kind 两次请求：
 * limit=1 读 total，再取末页 1 条）。无「查询熔断器当前状态」GET 端点前的
 * 过渡方案，后端补状态端点后替换（tasks 1.6）。
 */
export async function loadAlertsBreaker(signal?: AbortSignal): Promise<BreakerStatus> {
  return loadDataset('alerts:breaker', 'alerts', (sig) => fetchBreakerStatus(sig), undefined, signal);
}
