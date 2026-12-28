import type { PolicyData, SchedulingEventRow } from '../../api/index.js';
import { registerMock } from '../../api/index.js';
import {
  CHANNEL1_PARAMS,
  COOLDOWN_RULES,
  E3_DECISIONS,
  RATE429_ROWS,
  RESIDENT_PARAMS,
  ROTATION_PARAMS,
  SIGNALS,
  UNIFIED_PARAMS,
} from './policyReference.js';

/**
 * 调度策略页 fixtures 与 mock 模拟器（complete-console-operations task 2.3.5）。
 *
 * 页面改数据集取数后，本文件登记两个数据集键的模拟器（api/console-data.ts
 * 的 loadPolicyRecord / loadPolicyEvents 在 mock 模式走到这里）：
 * - policy:record：自造最小策略对象（classification/dispatch 已消费键形状），
 *   语义与派单理由 fixtures 一致，让 mock 的策略卡能渲染结构化视图；
 * - policy:events：在 POLICY.dispatchReasons 上实现与服务端相同的
 *   kind/identity_id 过滤、limit/offset 切片、total 与空结果，行投影成
 *   SchedulingEventRow（details 形状与 testing/fakeAdminApi.ts 的
 *   dispatch_finished 种子一致，保证 mock/live 同构渲染）。
 *
 * POLICY 本身保留为整页 mock 组合根（api/types.ts 的 PolicyData 类型不变）：
 * 方法论文案字段引用 policyReference.ts 的页内常量，避免两份文案漂移；
 * dispatchReasons 数值原样保留，是 mock 派单理由表的唯一数据源。
 */

/** 调度策略页 fixtures：固定参照表 + 派单理由记录列表。 */
export const POLICY: PolicyData = {
  mode: 'rotation',
  rotationParams: [...ROTATION_PARAMS],
  residentParams: [...RESIDENT_PARAMS],
  channel1Params: [...CHANNEL1_PARAMS],
  unifiedParams: [...UNIFIED_PARAMS],
  signals: [...SIGNALS],
  rate429Rows: [...RATE429_ROWS],
  cooldownRules: [...COOLDOWN_RULES],
  e3Decisions: [...E3_DECISIONS],
  dispatchReasons: [
    { time: '14:02:11', session: 'sess-8f3a…', identity: 'seat-0211', score: '已在岗 +50 · 余量 32% +8 · 并发 2/2 −5', rejected: 'seat-0187：预警 B 停派 · seat-0203：用完 A' },
    { time: '14:01:47', session: 'sess-2c91…', identity: 'seat-0240', score: '已在岗 +50 · 余量 100% +20 · 并发 0/2 +5 · 周窗口将重置 +15', rejected: 'seat-0234：限速冷却 · seat-0219：并发满' },
    { time: '13:58:03', session: 'sess-77b2…', identity: 'seat-0187', score: '已在岗 +50 · 余量 8% +2 · 并发 1/2 0', rejected: 'seat-0234：限速冷却 · seat-0240：模型不可用' },
    { time: '13:57:41', session: 'sess-5d0e…', identity: 'seat-0203', score: '已在岗 +50 · 余量 100% +20 · 并发 0/2 +5', rejected: 'seat-0187：余量不足 · seat-0211：并发满' },
    { time: '13:55:29', session: 'sess-9c4a…', identity: 'seat-0203', score: '已在岗 +50 · 余量 92% +18 · 并发 1/2 +2', rejected: 'seat-0219：在岗时长不足 · seat-0240：限速冷却' },
    { time: '13:52:10', session: 'sess-b1f8…', identity: 'seat-0219', score: '已在岗 +50 · 余量 64% +12 · 并发 0/2 +5', rejected: 'seat-0187：预警 B 停派 · seat-0203：用完 A' },
    { time: '13:49:33', session: 'sess-e2c7…', identity: 'seat-0240', score: '已在岗 +50 · 余量 88% +16 · 并发 2/2 −5', rejected: 'seat-0234：限速冷却 · seat-0219：模型不可用' },
  ],
};

// ---------- mock：policy:record（当前策略卡） ----------

/**
 * 自造最小策略对象：只造服务端已消费的 classification/dispatch 两键。
 * 打分键与派单理由 fixtures 的语义一致（已在岗 50、余量、并发、周窗口将重置）。
 */
const MOCK_POLICY_RECORD = {
  policyData: {
    classification: { strategy: 'rotation', windowReset: 'weekly', rotationTrigger: 'quota_exhausted' },
    dispatch: {
      scoreWeights: { alreadyActive: 50, headroom: 20, concurrency: 5, weekWindowReset: 15 },
      rejectedReasonsTop: 2,
    },
  },
  version: 3,
  updatedBy: 'admin:0a1b2c3d',
  updatedAt: '2026-12-27T13:40:00.000Z',
};

registerMock('policy:record', async () => MOCK_POLICY_RECORD);

// ---------- mock：policy:events（派单理由表） ----------

/** mock 派单事件的统一 kind；与 live 候选一致（fakeAdminApi dispatch_finished 种子）。 */
const DISPATCH_EVENT_KIND = 'dispatch_finished';

/** 派单事件 details 的打分对象（键与 fakeAdminApi 种子一致，缺列由页面显示「—」）。 */
type MockScore = { alreadyActive: number; headroom: number; concurrency: number; weekWindowReset?: number };

/** fixtures 行的打分/落选结构化转录：数值从 POLICY.dispatchReasons 的展示串抄写。 */
const MOCK_DISPATCH_DETAILS: { score: MockScore; rejected: { identityId: string; reason: string }[] }[] = [
  {
    score: { alreadyActive: 50, headroom: 8, concurrency: -5 },
    rejected: [
      { identityId: 'seat-0187', reason: '预警 B 停派' },
      { identityId: 'seat-0203', reason: '用完 A' },
    ],
  },
  {
    score: { alreadyActive: 50, headroom: 20, concurrency: 5, weekWindowReset: 15 },
    rejected: [
      { identityId: 'seat-0234', reason: '限速冷却' },
      { identityId: 'seat-0219', reason: '并发满' },
    ],
  },
  {
    score: { alreadyActive: 50, headroom: 2, concurrency: 0 },
    rejected: [
      { identityId: 'seat-0234', reason: '限速冷却' },
      { identityId: 'seat-0240', reason: '模型不可用' },
    ],
  },
  {
    score: { alreadyActive: 50, headroom: 20, concurrency: 5 },
    rejected: [
      { identityId: 'seat-0187', reason: '余量不足' },
      { identityId: 'seat-0211', reason: '并发满' },
    ],
  },
  {
    score: { alreadyActive: 50, headroom: 18, concurrency: 2 },
    rejected: [
      { identityId: 'seat-0219', reason: '在岗时长不足' },
      { identityId: 'seat-0240', reason: '限速冷却' },
    ],
  },
  {
    score: { alreadyActive: 50, headroom: 12, concurrency: 5 },
    rejected: [
      { identityId: 'seat-0187', reason: '预警 B 停派' },
      { identityId: 'seat-0203', reason: '用完 A' },
    ],
  },
  {
    score: { alreadyActive: 50, headroom: 16, concurrency: -5 },
    rejected: [
      { identityId: 'seat-0234', reason: '限速冷却' },
      { identityId: 'seat-0219', reason: '模型不可用' },
    ],
  },
];

/**
 * dispatchReasons → SchedulingEventRow：fixtures 新事件在前，event_id 升序
 * 与之相反（服务端 ORDER BY event_id）；ts 用当日 UTC 时刻合成（仅 mock 展示）。
 * 行集按 event_id 升序排列后再参与分页，与 fakeAdminApi/真实服务的顺序一致。
 */
const MOCK_DISPATCH_EVENTS: SchedulingEventRow[] = POLICY.dispatchReasons
  .map((row, index) => ({
    eventId: POLICY.dispatchReasons.length - index,
    ts: `2026-12-27T${row.time}.000Z`,
    identityId: row.identity,
    callerId: 'caller-alpha',
    kind: DISPATCH_EVENT_KIND,
    reason: `会话 ${row.session} 派单完成`,
    correlationId: `req_mock_disp_${index + 1}`,
    actor: null,
    sourceIp: null,
    beforeState: 'warm_idle',
    afterState: 'busy',
    details: { session: row.session, ...MOCK_DISPATCH_DETAILS[index] },
  }))
  .sort((a, b) => a.eventId - b.eventId);

/** mock 模拟器查询（api/console-data.ts 的 SchedulingEventsQuery 子集）。 */
interface MockEventsQuery {
  limit?: number;
  offset?: number;
  identityId?: string;
  kind?: string;
}

registerMock('policy:events', async (rawQuery) => {
  const query = (rawQuery ?? {}) as MockEventsQuery;
  const limit = Math.min(Math.max(1, Math.trunc(query.limit ?? 50)), 200);
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));
  const filtered = MOCK_DISPATCH_EVENTS.filter((row) => {
    if (query.identityId !== undefined && row.identityId !== query.identityId) return false;
    if (query.kind !== undefined && row.kind !== query.kind) return false;
    return true;
  });
  return { events: filtered.slice(offset, offset + limit), total: filtered.length };
});
