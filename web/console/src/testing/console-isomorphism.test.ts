import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 五页 data.ts 的导入即注册 mock 模拟器（registerMock 副作用）
import '../pages/alerts/data.js';
import '../pages/capacity/data.js';
import '../pages/policy/data.js';
import '../pages/pool/data.js';

import { ADMIN_TOKEN, installFakeAdminApi, type FakeAdminApi } from './fakeAdminApi.js';
import { resetAdminSession, setAdminToken } from '../api/admin-session.js';
import {
  loadAlertsEvents,
  loadCapacityEventPage,
  loadDrains,
  loadPolicyEvents,
  loadPoolState,
} from '../api/console-data.js';
import { submitDrain } from '../api/live-capacity.js';
import type { CapacityEventsQuery, SchedulingEventRow, SchedulingStateRow } from '../api/types.js';

/**
 * mock/live 分页同构测试（complete-console-operations task 4.2）。
 *
 * 对服务端分页的数据集键，用同一「筛选-翻页-改页长-空态」序列分别驱动
 * mock 模拟器（fixtures）与 fake live（fakeAdminApi），逐模式断言：
 * 任一页的行 id 序列都等于该模式全量行集按 limit/offset 的切片、total 在
 * 序列内不变、空筛选得到空行集与 total=0。两个模式的种子值刻意不同
 * （mock 是原型演示值、fake 是调度种子），因此行 id 集合不跨模式比较，
 * 一致性断言落在分页/过滤/排序语义上。
 *
 * 筛选值取自各模式自己全量加载的首行（自举），避免把断言绑死在某一侧
 * 的种子枚举上；空态用必然无匹配的筛选拉平。
 */

type Paged<T> = { rows: T[]; total: number };

/** 从一页结果取行 id 序列。 */
function idsOfState(page: Paged<SchedulingStateRow>): string[] {
  return page.rows.map((row) => row.identityId);
}
function idsOfEvents(page: { events: SchedulingEventRow[]; total: number }): string[] {
  return page.events.map((event) => String(event.eventId));
}

/** 断言一个分页模式内的「翻页-改页长-空态」序列切片自洽。 */
function assertSliceConsistency(input: {
  label: string;
  page1: { ids: string[]; total: number };
  page2: { ids: string[]; total: number };
  resized: { ids: string[]; total: number };
  full: { ids: string[]; total: number };
  empty: { ids: string[]; total: number };
}): void {
  const { label, page1, page2, resized, full, empty } = input;
  // total 在整个序列内不变（过滤条件未变，只动分页）
  expect(page1.total, `${label} 第 1 页 total`).toBe(full.total);
  expect(page2.total, `${label} 第 2 页 total`).toBe(full.total);
  expect(resized.total, `${label} 改页长 total`).toBe(full.total);
  // 每页都是全量行集按 offset/limit 的切片（顺序敏感）
  expect(page1.ids, `${label} 第 1 页切片`).toEqual(full.ids.slice(0, Math.min(5, full.total)));
  expect(page2.ids, `${label} 第 2 页切片`).toEqual(full.ids.slice(5, Math.min(10, full.total)));
  expect(resized.ids, `${label} 页长 10 切片`).toEqual(full.ids.slice(0, Math.min(10, full.total)));
  // 第 1/2 页互不重叠（offset 步进语义）
  expect(page1.ids.filter((id) => page2.ids.includes(id)), `${label} 翻页不重叠`).toEqual([]);
  // 空筛选：空行集 + total 0
  expect(empty.ids, `${label} 空态行集`).toEqual([]);
  expect(empty.total, `${label} 空态 total`).toBe(0);
}

let fake: FakeAdminApi;

beforeEach(() => {
  resetAdminSession();
});

afterEach(() => {
  fake?.uninstall();
  vi.unstubAllEnvs();
  resetAdminSession();
});

describe('pool:state 分页同构（state/identity_id 过滤 + limit/offset）', () => {
  it('同一筛选-翻页-改页长序列在 mock 与 live 语义一致', async () => {
    // ---- mock 模式 ----
    vi.stubEnv('VITE_API_MODE', 'mock');
    const filterStateMock = (await loadPoolState({ limit: 200, offset: 0 })).rows[0]?.state;
    const mockPage1 = await loadPoolState({ limit: 5, offset: 0 });
    const mockPage2 = await loadPoolState({ limit: 5, offset: 5 });
    const mockResized = await loadPoolState({ limit: 10, offset: 0 });
    const mockFull = await loadPoolState({ limit: 200, offset: 0 });
    const mockFiltered = await loadPoolState({ state: filterStateMock, limit: 200, offset: 0 });
    const mockEmpty = await loadPoolState({ identityId: 'seat-no-such', limit: 50, offset: 0 });
    // 自举筛选：过滤结果必须是全量中该 state 行的切片
    expect(mockFiltered.rows.map((row) => row.state)).toEqual(
      mockFull.rows.filter((row) => row.state === filterStateMock).map((row) => row.state),
    );

    // ---- live 模式（fakeAdminApi）----
    vi.stubEnv('VITE_API_MODE', 'live');
    setAdminToken(ADMIN_TOKEN);
    fake = installFakeAdminApi();
    const filterStateLive = (await loadPoolState({ limit: 200, offset: 0 })).rows[0]?.state;
    const livePage1 = await loadPoolState({ limit: 5, offset: 0 });
    const livePage2 = await loadPoolState({ limit: 5, offset: 5 });
    const liveResized = await loadPoolState({ limit: 10, offset: 0 });
    const liveFull = await loadPoolState({ limit: 200, offset: 0 });
    const liveFiltered = await loadPoolState({ state: filterStateLive, limit: 200, offset: 0 });
    const liveEmpty = await loadPoolState({ identityId: 'seat-no-such', limit: 50, offset: 0 });
    expect(liveFiltered.rows.map((row) => row.state)).toEqual(
      liveFull.rows.filter((row) => row.state === filterStateLive).map((row) => row.state),
    );

    assertSliceConsistency({
      label: 'mock',
      page1: { ids: idsOfState(mockPage1), total: mockPage1.total },
      page2: { ids: idsOfState(mockPage2), total: mockPage2.total },
      resized: { ids: idsOfState(mockResized), total: mockResized.total },
      full: { ids: idsOfState(mockFull), total: mockFull.total },
      empty: { ids: idsOfState(mockEmpty), total: mockEmpty.total },
    });
    assertSliceConsistency({
      label: 'live',
      page1: { ids: idsOfState(livePage1), total: livePage1.total },
      page2: { ids: idsOfState(livePage2), total: livePage2.total },
      resized: { ids: idsOfState(liveResized), total: liveResized.total },
      full: { ids: idsOfState(liveFull), total: liveFull.total },
      empty: { ids: idsOfState(liveEmpty), total: liveEmpty.total },
    });
  });
});

describe('policy:events 分页同构（identity_id 过滤 + limit/offset，event_id 升序）', () => {
  it('同一筛选-翻页-改页长序列在 mock 与 live 语义一致', async () => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    const mockFull = await loadPolicyEvents({ limit: 200, offset: 0 });
    const mockIdentity = mockFull.events[0]?.identityId ?? undefined;
    const mockPage1 = await loadPolicyEvents({ limit: 5, offset: 0 });
    const mockPage2 = await loadPolicyEvents({ limit: 5, offset: 5 });
    const mockResized = await loadPolicyEvents({ limit: 10, offset: 0 });
    const mockFiltered = mockIdentity ? await loadPolicyEvents({ identityId: mockIdentity, limit: 200, offset: 0 }) : null;
    const mockEmpty = await loadPolicyEvents({ identityId: 'seat-no-such', limit: 50, offset: 0 });
    // 升序钉：全量 eventId 单调不减
    const mockIds = idsOfEvents(mockFull).map(Number);
    expect([...mockIds].sort((a, b) => a - b)).toEqual(mockIds);

    vi.stubEnv('VITE_API_MODE', 'live');
    setAdminToken(ADMIN_TOKEN);
    fake = installFakeAdminApi();
    const liveFull = await loadPolicyEvents({ limit: 200, offset: 0 });
    const liveIdentity = liveFull.events[0]?.identityId ?? undefined;
    const livePage1 = await loadPolicyEvents({ limit: 5, offset: 0 });
    const livePage2 = await loadPolicyEvents({ limit: 5, offset: 5 });
    const liveResized = await loadPolicyEvents({ limit: 10, offset: 0 });
    const liveFiltered = liveIdentity ? await loadPolicyEvents({ identityId: liveIdentity, limit: 200, offset: 0 }) : null;
    const liveEmpty = await loadPolicyEvents({ identityId: 'seat-no-such', limit: 50, offset: 0 });
    const liveIds = idsOfEvents(liveFull).map(Number);
    expect([...liveIds].sort((a, b) => a - b)).toEqual(liveIds);

    const toIds = (page: { events: SchedulingEventRow[]; total: number }) => ({ ids: idsOfEvents(page), total: page.total });
    assertSliceConsistency({
      label: 'mock',
      page1: toIds(mockPage1),
      page2: toIds(mockPage2),
      resized: toIds(mockResized),
      full: toIds(mockFull),
      empty: toIds(mockEmpty),
    });
    assertSliceConsistency({
      label: 'live',
      page1: toIds(livePage1),
      page2: toIds(livePage2),
      resized: toIds(liveResized),
      full: toIds(liveFull),
      empty: toIds(liveEmpty),
    });
    // 自举过滤：命中行都属于该身份
    if (mockFiltered) {
      expect(mockFiltered.events.every((event) => event.identityId === mockIdentity)).toBe(true);
    }
    if (liveFiltered) {
      expect(liveFiltered.events.every((event) => event.identityId === liveIdentity)).toBe(true);
    }
  });
});

describe('capacity:events 分页同构（kind 过滤 + limit/offset，event_id 倒序）', () => {
  it('同一筛选-翻页-改页长序列在 mock 与 live 语义一致', async () => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    const mockFull = await loadCapacityEventPage({ limit: 200, offset: 0 });
    // toCapacityEvent 已把行 kind 收窄到封闭五类，此处断言收窄安全
    const mockKind = mockFull.events[0]?.kind as CapacityEventsQuery['kind'] | undefined;
    const mockPage1 = await loadCapacityEventPage({ limit: 5, offset: 0 });
    const mockPage2 = await loadCapacityEventPage({ limit: 5, offset: 5 });
    const mockResized = await loadCapacityEventPage({ limit: 10, offset: 0 });
    const mockFiltered = await loadCapacityEventPage({ kind: mockKind, limit: 200, offset: 0 });
    // 封闭五类里初始种子都不含 drain_timeout（排空只有 requested/finished 流转）：
    // 用它当空态筛选，保持 kind 类型闭合（真实服务端对未知 kind 会 400，不用杜撰值）
    const mockEmpty = await loadCapacityEventPage({ kind: 'drain_timeout', limit: 50, offset: 0 });
    // 倒序钉：全量 eventId 单调不增
    const mockIds = idsOfEvents(mockFull).map(Number);
    expect([...mockIds].sort((a, b) => b - a)).toEqual(mockIds);

    vi.stubEnv('VITE_API_MODE', 'live');
    setAdminToken(ADMIN_TOKEN);
    fake = installFakeAdminApi();
    const liveFull = await loadCapacityEventPage({ limit: 200, offset: 0 });
    const liveKind = liveFull.events[0]?.kind as CapacityEventsQuery['kind'] | undefined;
    const livePage1 = await loadCapacityEventPage({ limit: 5, offset: 0 });
    const livePage2 = await loadCapacityEventPage({ limit: 5, offset: 5 });
    const liveResized = await loadCapacityEventPage({ limit: 10, offset: 0 });
    const liveFiltered = await loadCapacityEventPage({ kind: liveKind, limit: 200, offset: 0 });
    const liveEmpty = await loadCapacityEventPage({ kind: 'drain_timeout', limit: 50, offset: 0 });
    const liveIds = idsOfEvents(liveFull).map(Number);
    expect([...liveIds].sort((a, b) => b - a)).toEqual(liveIds);

    const toIds = (page: { events: SchedulingEventRow[]; total: number }) => ({ ids: idsOfEvents(page), total: page.total });
    assertSliceConsistency({
      label: 'mock',
      page1: toIds(mockPage1),
      page2: toIds(mockPage2),
      resized: toIds(mockResized),
      full: toIds(mockFull),
      empty: toIds(mockEmpty),
    });
    assertSliceConsistency({
      label: 'live',
      page1: toIds(livePage1),
      page2: toIds(livePage2),
      resized: toIds(liveResized),
      full: toIds(liveFull),
      empty: toIds(liveEmpty),
    });
    expect(mockFiltered.events.every((event) => event.kind === mockKind)).toBe(true);
    expect(liveFiltered.events.every((event) => event.kind === liveKind)).toBe(true);
  });
});

describe('alerts:events 分页同构（identity_id/kind 过滤 + limit/offset，event_id 升序）', () => {
  it('同一筛选-翻页-改页长序列在 mock 与 live 语义一致', async () => {
    vi.stubEnv('VITE_API_MODE', 'mock');
    const mockFull = await loadAlertsEvents({ limit: 200, offset: 0 });
    const mockIdentity = mockFull.events[0]?.identityId ?? undefined;
    const mockPage1 = await loadAlertsEvents({ limit: 5, offset: 0 });
    const mockPage2 = await loadAlertsEvents({ limit: 5, offset: 5 });
    const mockResized = await loadAlertsEvents({ limit: 10, offset: 0 });
    const mockFiltered = mockIdentity ? await loadAlertsEvents({ identityId: mockIdentity, limit: 200, offset: 0 }) : null;
    const mockEmpty = await loadAlertsEvents({ identityId: 'seat-no-such', limit: 50, offset: 0 });

    vi.stubEnv('VITE_API_MODE', 'live');
    setAdminToken(ADMIN_TOKEN);
    fake = installFakeAdminApi();
    const liveFull = await loadAlertsEvents({ limit: 200, offset: 0 });
    const liveIdentity = liveFull.events[0]?.identityId ?? undefined;
    const livePage1 = await loadAlertsEvents({ limit: 5, offset: 0 });
    const livePage2 = await loadAlertsEvents({ limit: 5, offset: 5 });
    const liveResized = await loadAlertsEvents({ limit: 10, offset: 0 });
    const liveFiltered = liveIdentity ? await loadAlertsEvents({ identityId: liveIdentity, limit: 200, offset: 0 }) : null;
    const liveEmpty = await loadAlertsEvents({ identityId: 'seat-no-such', limit: 50, offset: 0 });

    const toIds = (page: { events: SchedulingEventRow[]; total: number }) => ({ ids: idsOfEvents(page), total: page.total });
    assertSliceConsistency({
      label: 'mock',
      page1: toIds(mockPage1),
      page2: toIds(mockPage2),
      resized: toIds(mockResized),
      full: toIds(mockFull),
      empty: toIds(mockEmpty),
    });
    assertSliceConsistency({
      label: 'live',
      page1: toIds(livePage1),
      page2: toIds(livePage2),
      resized: toIds(liveResized),
      full: toIds(liveFull),
      empty: toIds(liveEmpty),
    });
    if (mockFiltered) {
      expect(mockFiltered.events.every((event) => event.identityId === mockIdentity)).toBe(true);
    }
    if (liveFiltered) {
      expect(liveFiltered.events.every((event) => event.identityId === liveIdentity)).toBe(true);
    }
  });
});

describe('capacity:drains 双驱动（无分页，投影形状一致）', () => {
  it('mock 与 live 返回同一 DrainTask 投影形状：identity 行 pending=null，Pod 行带粘滞清单', async () => {
    const assertShape = (label: string, drains: Awaited<ReturnType<typeof loadDrains>>) => {
      expect(drains.length, `${label} 排空种子非空`).toBeGreaterThan(0);
      for (const drain of drains) {
        expect(['identity', 'pod']).toContain(drain.scope);
        expect(typeof drain.drainId).toBe('number');
        expect(typeof drain.status).toBe('string');
        if (drain.scope === 'pod') {
          expect(Array.isArray(drain.pending)).toBe(true);
        } else {
          expect(drain.pending).toBeNull();
        }
      }
    };

    vi.stubEnv('VITE_API_MODE', 'mock');
    assertShape('mock', await loadDrains());

    // live 的 fake 排空表初始为空：先提交一个 Pod 排空（对齐页面写路径），再取列表
    vi.stubEnv('VITE_API_MODE', 'live');
    setAdminToken(ADMIN_TOKEN);
    fake = installFakeAdminApi();
    await submitDrain({ scope: 'pod', podId: 'seat-agent-7m4x', reason: '同构测试：节点回收', timeoutMs: 1_800_000 });
    assertShape('live', await loadDrains());
  });
});
