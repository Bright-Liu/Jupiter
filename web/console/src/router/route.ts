/**
 * 手写 hash 路由（design.md D1）。
 *
 * 深链格式与原型一致：`#tab=pool&view=reserve`。tab 为九页签键，
 * view 为该页签内的子视图键（仅 pool / ledger / callers 三页有子视图）。
 * 用 URLSearchParams 解析，保持与原型 `#tab=pool&view=reserve` 完全同构。
 */

/** 九个页签键，与原型 data-t 取值一致。 */
export type PageKey =
  | 'overview'
  | 'pool'
  | 'policy'
  | 'capacity'
  | 'channels'
  | 'ledger'
  | 'requests'
  | 'alerts'
  | 'callers';

/** 页签内子视图键（子视图键在各页内唯一）。 */
export type SubviewKey = string;

/** 子视图清单：键与原型 data-v 一致，保证既有深链不失效。 */
export interface TabConfig {
  key: PageKey;
  label: string;
  subviews: { key: SubviewKey; label: string }[];
}

export const TABS: readonly TabConfig[] = [
  { key: 'overview', label: '总览', subviews: [] },
  {
    key: 'pool',
    label: '坐席池',
    subviews: [
      { key: 'active', label: '在岗（周池）' },
      { key: 'dailypool', label: '通道一日池' },
      { key: 'reserve', label: '储备' },
      { key: 'cooldown', label: '冷却中' },
      { key: 'frozen', label: '冻结' },
      { key: 'lifecycle', label: '生命周期' },
    ],
  },
  { key: 'policy', label: '调度策略', subviews: [] },
  { key: 'capacity', label: '容量与弹性', subviews: [] },
  { key: 'channels', label: '通道与模型', subviews: [] },
  {
    key: 'ledger',
    label: '台账',
    subviews: [
      { key: 'turns', label: '上游请求台账' },
      { key: 'bymodel', label: '按模型' },
      { key: 'byseat', label: '按坐席身份' },
      { key: 'reconcile', label: '坐席额度核对' },
      { key: 'pricing', label: '坐席额度系数' },
    ],
  },
  { key: 'requests', label: '请求监控', subviews: [] },
  { key: 'alerts', label: '告警与熔断', subviews: [] },
  {
    key: 'callers',
    label: '接入方与 APIKey',
    subviews: [
      { key: 'me', label: '接入方列表' },
      { key: 'request', label: '创建与轮换 APIKey' },
      { key: 'onboard', label: 'New API 接入说明' },
    ],
  },
];

export const DEFAULT_TAB: PageKey = 'overview';

/** 解析后的路由：激活页签与可选子视图。 */
export interface Route {
  tab: PageKey;
  view?: SubviewKey;
}

const PAGE_KEYS = new Set(TABS.map((t) => t.key));

/** 解析 hash（含或不含 `#` 均可）；未知页签回退 overview，未知子视图丢弃。 */
export function parseHash(hash: string): Route {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(raw);
  const tabParam = params.get('tab');
  const tab: PageKey = tabParam && PAGE_KEYS.has(tabParam as PageKey) ? (tabParam as PageKey) : DEFAULT_TAB;
  const viewParam = params.get('view');
  const cfg = TABS.find((t) => t.key === tab);
  const view =
    viewParam && cfg && cfg.subviews.some((s) => s.key === viewParam) ? viewParam : undefined;
  return view ? { tab, view } : { tab };
}

/** 生成 hash 字符串；无子视图时只含 tab。 */
export function formatHash(tab: PageKey, view?: SubviewKey): string {
  const params = new URLSearchParams();
  params.set('tab', tab);
  if (view) params.set('view', view);
  return `#${params.toString()}`;
}

export function currentHash(): string {
  return typeof window === 'undefined' ? '' : window.location.hash;
}
