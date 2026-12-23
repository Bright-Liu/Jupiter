import { describe, expect, it } from 'vitest';

import { DEFAULT_TAB, TABS, formatHash, parseHash } from './route.js';

describe('hash 路由解析（深链 #tab=…&view=…）', () => {
  it('空 hash 回退总览', () => {
    expect(parseHash('')).toEqual({ tab: DEFAULT_TAB });
    expect(parseHash('#')).toEqual({ tab: DEFAULT_TAB });
  });

  it('解析九页签深链', () => {
    for (const t of TABS) {
      expect(parseHash(`#tab=${t.key}`)).toEqual({ tab: t.key });
    }
  });

  it('解析子视图深链：#tab=pool&view=reserve', () => {
    expect(parseHash('#tab=pool&view=reserve')).toEqual({ tab: 'pool', view: 'reserve' });
    expect(parseHash('#tab=ledger&view=pricing')).toEqual({ tab: 'ledger', view: 'pricing' });
    expect(parseHash('#tab=callers&view=request')).toEqual({ tab: 'callers', view: 'request' });
  });

  it('未知页签回退总览，未知子视图丢弃', () => {
    expect(parseHash('#tab=nope')).toEqual({ tab: DEFAULT_TAB });
    expect(parseHash('#tab=pool&view=nope')).toEqual({ tab: 'pool' });
    // overview 无子视图，view 即便合法也不生效
    expect(parseHash('#tab=overview&view=reserve')).toEqual({ tab: 'overview' });
  });

  it('formatHash 与解析互逆', () => {
    expect(formatHash('pool', 'reserve')).toBe('#tab=pool&view=reserve');
    expect(formatHash('overview')).toBe('#tab=overview');
    expect(parseHash(formatHash('ledger', 'byseat'))).toEqual({ tab: 'ledger', view: 'byseat' });
  });

  it('九页签齐全且子视图清单与原型一致', () => {
    expect(TABS.map((t) => t.key)).toEqual([
      'overview', 'pool', 'policy', 'capacity', 'channels',
      'ledger', 'requests', 'alerts', 'callers',
    ]);
    const subviews = Object.fromEntries(TABS.map((t) => [t.key, t.subviews.map((s) => s.key)]));
    expect(subviews.pool).toEqual(['active', 'dailypool', 'reserve', 'cooldown', 'frozen', 'lifecycle']);
    expect(subviews.ledger).toEqual(['turns', 'bymodel', 'byseat', 'reconcile', 'pricing']);
    expect(subviews.callers).toEqual(['me', 'request', 'onboard']);
    expect(subviews.overview).toEqual([]);
  });
});
