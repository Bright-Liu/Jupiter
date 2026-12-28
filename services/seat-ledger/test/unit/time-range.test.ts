/**
 * 查询时间范围收敛单测（tasks 3.4 / design.md D10）。
 *
 * resolveTimeRange 纯函数：缺省窗口、单端补齐、跨度等于上限、超一天 400、
 * 自定义参数名（identities 的 since/until）；assertWindowSpan 对账窗口跨度。
 * 路由注入断言：四个 GET 路由超跨度 400 invalid_parameter、错误消息含参数名
 * 不含提交值。真实 SQL 时间过滤数值 DEFERRED-九江。
 */

import { describe, expect, it } from 'vitest';

import { assertWindowSpan, resolveTimeRange } from '../../src/time-range.js';
import { buildApp } from '../../src/app.js';
import { makeConfig } from './helpers/config.js';
import { createRecordingPool } from './helpers/fake-pool.js';

const DAY_MS = 24 * 3600 * 1000;

describe('resolveTimeRange', () => {
  const opts = { defaultDays: 7, maxDays: 31 };

  it('两端都缺省：近 defaultDays（to=now，from=to-defaultDays）', () => {
    const before = new Date();
    const range = resolveTimeRange({}, opts);
    const after = new Date();
    expect(range.to.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(range.to.getTime()).toBeLessThanOrEqual(after.getTime());
    expect(range.to.getTime() - range.from.getTime()).toBe(7 * DAY_MS);
  });

  it('两端显式且跨度等于上限：原样通过（边界不收紧）', () => {
    const from = new Date('2026-12-01T00:00:00Z');
    const to = new Date(from.getTime() + 31 * DAY_MS);
    const range = resolveTimeRange(
      { from: from.toISOString(), to: to.toISOString() },
      opts
    );
    expect(range.from.toISOString()).toBe(from.toISOString());
    expect(range.to.toISOString()).toBe(to.toISOString());
  });

  it('两端显式且超上限一天：400 invalid_parameter，消息含参数名不含提交值', () => {
    const from = '2026-12-01T00:00:00Z';
    const to = new Date(new Date(from).getTime() + 32 * DAY_MS).toISOString();
    try {
      resolveTimeRange({ from, to }, opts);
      expect.unreachable();
    } catch (error) {
      const appError = error as { code?: string; message?: string };
      expect(appError.code).toBe('invalid_parameter');
      expect(appError.message).toContain('from/to');
      expect(appError.message).toContain('LEDGER_QUERY_MAX_RANGE_DAYS');
      expect(appError.message).not.toContain(from);
      expect(appError.message).not.toContain(to);
    }
  });

  it('只给上界：from=to-maxDays 补齐；只给下界：to=from+maxDays 补齐', () => {
    const to = new Date('2026-12-20T00:00:00Z');
    const onlyTo = resolveTimeRange({ to: to.toISOString() }, opts);
    expect(onlyTo.to.toISOString()).toBe(to.toISOString());
    expect(onlyTo.to.getTime() - onlyTo.from.getTime()).toBe(31 * DAY_MS);

    const from = new Date('2026-12-01T00:00:00Z');
    const onlyFrom = resolveTimeRange({ from: from.toISOString() }, opts);
    expect(onlyFrom.from.toISOString()).toBe(from.toISOString());
    expect(onlyFrom.to.getTime() - onlyFrom.from.getTime()).toBe(31 * DAY_MS);
  });

  it('自定义参数名（since/until）：identities 语义接管', () => {
    const since = new Date('2026-11-01T00:00:00Z');
    const until = new Date(since.getTime() + 40 * DAY_MS);
    try {
      resolveTimeRange(
        { since: since.toISOString(), until: until.toISOString() },
        { ...opts, fromName: 'since', toName: 'until' }
      );
      expect.unreachable();
    } catch (error) {
      expect((error as { message?: string }).message).toContain('since/until');
    }
    // 合法跨度正常收敛
    const ok = resolveTimeRange(
      { until: until.toISOString() },
      { ...opts, fromName: 'since', toName: 'until' }
    );
    expect(ok.to.toISOString()).toBe(until.toISOString());
  });

  it('时间串不可解析：400 invalid_parameter（沿用 parseTimestamp 语义）', () => {
    expect(() => resolveTimeRange({ from: 'not-a-time' }, opts)).toThrow();
  });
});

describe('assertWindowSpan', () => {
  it('对账 run/导入窗口超 maxDays 抛 invalid_parameter，等于上限通过', () => {
    const start = new Date('2026-12-01T00:00:00Z');
    expect(() => assertWindowSpan(start, new Date(start.getTime() + 31 * DAY_MS), 31)).not.toThrow();
    expect(() => assertWindowSpan(start, new Date(start.getTime() + 32 * DAY_MS), 31)).toThrow(
      'window_start/window_end span must not exceed 31 days'
    );
  });
});

describe('路由层时间上限注入断言', () => {
  async function injectGet(url: string) {
    const recording = createRecordingPool();
    const app = buildApp({ config: makeConfig(), pool: recording.pool });
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: 'Bearer unit-admin-token' },
    });
    return { response, recording };
  }

  it('attempts/models/reconciliation 超跨度 → 400 invalid_parameter 且不触库', async () => {
    // 2026-12-01 到 2026-01-15（32 天）超出缺省上限 31 天
    const span = '&from=2026-12-01T00:00:00Z&to=2027-01-15T00:00:00Z';
    for (const url of [
      `/ledger/v1/attempts?${span}`,
      `/ledger/v1/aggregate/models?${span}`,
      `/ledger/v1/reconciliation?${span}`,
    ]) {
      const { response, recording } = await injectGet(url);
      expect(response.statusCode, url).toBe(400);
      const body = response.json() as { error?: { code?: string } };
      expect(body.error?.code, url).toBe('invalid_parameter');
      expect(recording.queries, url).toHaveLength(0);
    }
  });

  it('identities 超跨度（since/until 命名）→ 400 invalid_parameter', async () => {
    const { response } = await injectGet(
      '/ledger/v1/aggregate/identities?since=2026-12-01T00:00:00Z&until=2027-01-15T00:00:00Z'
    );
    expect(response.statusCode).toBe(400);
    const body = response.json() as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe('invalid_parameter');
    expect(body.error?.message).toContain('since/until');
  });
});
