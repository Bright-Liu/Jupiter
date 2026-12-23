import { TABS, type PageKey } from './route.js';

/** 页面组件统一 props：子视图键与跳转函数。 */
export interface PageProps {
  /** 当前子视图键（仅 pool / ledger / callers 三页使用）。 */
  view?: string;
  navigate: (tab: PageKey, view?: string) => void;
}

/**
 * 页签内子视图导航（对应原型 .subnav；深链 view 参数与原型 data-v 一致）。
 * counts 提供时在标签后附数量徽标（.n），与原型一致。
 */
export function SubviewNav({
  tab,
  active,
  counts,
  onSelect,
}: {
  tab: PageKey;
  active?: string;
  counts?: Record<string, number>;
  onSelect: (view: string) => void;
}) {
  const cfg = TABS.find((t) => t.key === tab);
  if (!cfg || cfg.subviews.length === 0) return null;
  const current = active ?? cfg.subviews[0].key;
  return (
    <div className="subnav">
      {cfg.subviews.map((s) => (
        <button
          key={s.key}
          type="button"
          className={s.key === current ? 'active' : ''}
          onClick={() => onSelect(s.key)}
        >
          {s.label}
          {counts?.[s.key] !== undefined && <span className="n" aria-hidden="true">{counts[s.key].toLocaleString()}</span>}
        </button>
      ))}
    </div>
  );
}
