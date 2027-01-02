import { describe, expect, it } from 'vitest';

import {
  FORBIDDEN_ERROR_CLASSES,
  RATE_LIMITED_ERROR_CLASSES,
} from '@jupiter/contracts';

import { deriveLedgerKind, recomputeAggregates, windowStartFor } from '../../src/aggregate.js';
import type { AffectedKey, TransactionRunner } from '../../src/writer.js';

/**
 * 聚合维度纯函数与重算 SQL 用例（tasks 3.1）。
 *
 * deriveLedgerKind 按通道映射账种；windowStartFor 用固定 ISO 时间断言
 * UTC 日/周边界：跨日零点、周日与周一的周起点、weekly 起点恒为周一。
 * recomputeAggregates 用 fake runner 捕获 SQL 参数：429/403 计数必须走
 * contracts 桶成员数组 ANY($5)/ANY($6)，禁止 '429'/'403' 字面量。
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

describe('recomputeAggregates 分类桶参数', () => {
  /** 记录每条 SQL 与参数的 fake runner（仅重算路径，无事务边界）。 */
  function makeFakeRunner() {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const runner: TransactionRunner = {
      query: async (sql: string, params: unknown[]) => {
        executed.push({ sql, params });
        return { rowCount: 1, rows: [] };
      },
    };
    return { runner, executed };
  }

  const KEY: AffectedKey = {
    identity_id: 'agy-pool-001',
    ledger_kind: 'daily',
    window_start: new Date('2026-12-28T00:00:00Z'),
    model: 'gemini-3.8-flash',
  };

  it('429/403 计数以 ANY($5)/ANY($6) 消费 contracts 桶数组，SQL 无字面量', async () => {
    const { runner, executed } = makeFakeRunner();

    await recomputeAggregates(runner, [KEY]);

    expect(executed.length).toBe(2); // DELETE + INSERT ... SELECT
    const insert = executed[1]!;
    expect(insert.sql).toContain('= ANY($5::text[])');
    expect(insert.sql).toContain('= ANY($6::text[])');
    expect(insert.sql).not.toContain("= '429'");
    expect(insert.sql).not.toContain("= '403'");
    expect(insert.params[4]).toEqual([...RATE_LIMITED_ERROR_CLASSES]);
    expect(insert.params[5]).toEqual([...FORBIDDEN_ERROR_CLASSES]);
  });

  it('分组键四参数位置不变：$1 身份、$2 账种、$3 窗口起点、$4 模型', async () => {
    const { runner, executed } = makeFakeRunner();

    await recomputeAggregates(runner, [KEY]);

    const insert = executed[1]!;
    expect(insert.params[0]).toBe('agy-pool-001');
    expect(insert.params[1]).toBe('daily');
    expect(insert.params[2]).toBe(KEY.window_start);
    expect(insert.params[3]).toBe('gemini-3.8-flash');
  });

  it('DELETE 与 INSERT 重算都按 model = $4 过滤，避免跨模型混算聚合行', async () => {
    const { runner, executed } = makeFakeRunner();

    await recomputeAggregates(runner, [KEY]);

    const [del, insert] = executed;
    expect(del!.sql).toContain('model = $4');
    expect(insert!.sql).toMatch(/\bAND\s+model\s*=\s*\$4\b/);
  });
});
