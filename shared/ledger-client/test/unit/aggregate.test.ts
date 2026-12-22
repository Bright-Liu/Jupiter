import { describe, expect, it } from 'vitest';

import { deriveLedgerKind, windowStartFor } from '../../src/aggregate.js';

/**
 * 聚合维度纯函数用例（tasks 3.1）。
 *
 * deriveLedgerKind 按通道映射账种；windowStartFor 用固定 ISO 时间断言
 * UTC 日/周边界：跨日零点、周日与周一的周起点、weekly 起点恒为周一。
 */

describe('deriveLedgerKind', () => {
  it('channel1 映射为 daily、channel2 映射为 weekly，model 不参与推导', () => {
    expect(deriveLedgerKind('channel1', 'gemini-3-pro')).toBe('daily');
    expect(deriveLedgerKind('channel2', 'agy-gemini-4-carbon')).toBe('weekly');
  });
});

describe('windowStartFor', () => {
  it('daily：日内时刻与当日零点都归到当日 UTC 零点', () => {
    expect(windowStartFor('daily', new Date('2026-12-22T09:00:00Z')).toISOString()).toBe(
      '2026-12-22T00:00:00.000Z',
    );
    expect(windowStartFor('daily', new Date('2026-12-22T00:00:00Z')).toISOString()).toBe(
      '2026-12-22T00:00:00.000Z',
    );
  });

  it('daily 跨日边界：23:59:59.999 归当日，次日零点归次日', () => {
    expect(windowStartFor('daily', new Date('2026-12-22T23:59:59.999Z')).toISOString()).toBe(
      '2026-12-22T00:00:00.000Z',
    );
    expect(windowStartFor('daily', new Date('2026-12-23T00:00:00Z')).toISOString()).toBe(
      '2026-12-23T00:00:00.000Z',
    );
  });

  it('weekly 跨周边界：周日归上一周一，周一零点归本周一', () => {
    // 2026-12-20 是周日；weekly 起点是本周一（2026-12-14）零点。
    expect(windowStartFor('weekly', new Date('2026-12-20T15:30:00Z')).toISOString()).toBe(
      '2026-12-14T00:00:00.000Z',
    );
    // 2026-12-21 是周一：零点即窗口起点，周六深夜同理属于本窗口。
    expect(windowStartFor('weekly', new Date('2026-12-21T00:00:00Z')).toISOString()).toBe(
      '2026-12-21T00:00:00.000Z',
    );
    expect(windowStartFor('weekly', new Date('2026-12-26T23:59:59Z')).toISOString()).toBe(
      '2026-12-21T00:00:00.000Z',
    );
  });
});
