/**
 * 台账错误分类单测（tasks 3.1 / design.md D8）。
 *
 * 两个断言面：
 * - contracts 分类器（classifyLedgerErrorClass）：词表→分类桶的纯映射，
 *   未登记字符串与 null 都归 unclassified；
 * - /aggregate/models 路由的 SQL 装配：429/403 计数改用桶成员数组 ANY($n)，
 *   fake pool 捕获参数断言桶数组与 contracts 导出同一份、SQL 无 '429'/'403'
 *   字面量。真实 PG 聚合数值 DEFERRED-九江（tasks 3.1 验证注记）。
 */

import { describe, expect, it } from 'vitest';

import {
  classifyLedgerErrorClass,
  FORBIDDEN_ERROR_CLASSES,
  RATE_LIMITED_ERROR_CLASSES,
} from '@jupiter/contracts';

import { buildApp } from '../../src/app.js';
import { makeConfig } from './helpers/config.js';
import { createRecordingPool } from './helpers/fake-pool.js';

describe('classifyLedgerErrorClass', () => {
  it('rate_limited 桶：upstream_status_429 与两个平台限流码、draft 预置码', () => {
    expect(classifyLedgerErrorClass('upstream_status_429')).toBe('rate_limited');
    expect(classifyLedgerErrorClass('caller_rpm_limit_exceeded')).toBe('rate_limited');
    expect(classifyLedgerErrorClass('caller_concurrency_limit_exceeded')).toBe('rate_limited');
    expect(classifyLedgerErrorClass('daily_quota_exhausted')).toBe('rate_limited');
  });

  it('forbidden 桶：upstream_status_403、model_not_allowed、source_ip_not_allowed、channel_frozen', () => {
    expect(classifyLedgerErrorClass('upstream_status_403')).toBe('forbidden');
    expect(classifyLedgerErrorClass('model_not_allowed')).toBe('forbidden');
    expect(classifyLedgerErrorClass('source_ip_not_allowed')).toBe('forbidden');
    expect(classifyLedgerErrorClass('channel_frozen')).toBe('forbidden');
  });

  it('unclassified 兜底：本地终态类、未登记字符串与 null/undefined 都不进计数桶', () => {
    expect(classifyLedgerErrorClass('round_timeout')).toBe('unclassified');
    expect(classifyLedgerErrorClass('upstream_unavailable')).toBe('unclassified');
    expect(classifyLedgerErrorClass('rate_limit')).toBe('unclassified');
    expect(classifyLedgerErrorClass('totally_unknown_class')).toBe('unclassified');
    expect(classifyLedgerErrorClass(null)).toBe('unclassified');
    expect(classifyLedgerErrorClass(undefined)).toBe('unclassified');
  });

  it('两桶成员数组不相交且非空（聚合 ANY 参数的前提）', () => {
    expect(RATE_LIMITED_ERROR_CLASSES.length).toBeGreaterThan(0);
    expect(FORBIDDEN_ERROR_CLASSES.length).toBeGreaterThan(0);
    const overlap = RATE_LIMITED_ERROR_CLASSES.filter((value) =>
      FORBIDDEN_ERROR_CLASSES.includes(value),
    );
    expect(overlap).toEqual([]);
  });
});

describe('GET /ledger/v1/aggregate/models 的分类桶 SQL 装配', () => {
  async function injectModels(query = '') {
    const recording = createRecordingPool();
    const app = buildApp({ config: makeConfig(), pool: recording.pool });
    const response = await app.inject({
      method: 'GET',
      url: `/ledger/v1/aggregate/models${query}`,
      headers: { authorization: 'Bearer unit-admin-token' },
    });
    return { response, recording };
  }

  it('无过滤时桶数组占位 $3/$4（$1/$2 是统一时间窗口），limit/offset 顺延', async () => {
    const { response, recording } = await injectModels();

    expect(response.statusCode).toBe(200);
    expect(recording.queries.length).toBeGreaterThan(0);
    const first = recording.queries[0]!;
    expect(first.sql).toContain('= ANY($3::text[])');
    expect(first.sql).toContain('= ANY($4::text[])');
    expect(first.sql).not.toContain("= '429'");
    expect(first.sql).not.toContain("= '403'");
    // $1/$2 是 resolveTimeRange 的缺省时间窗口（tasks 3.4），桶数组随后
    expect(first.params?.[0]).toBeInstanceOf(Date);
    expect(first.params?.[2]).toEqual([...RATE_LIMITED_ERROR_CLASSES]);
    expect(first.params?.[3]).toEqual([...FORBIDDEN_ERROR_CLASSES]);
  });

  it('带过滤条件时桶数组占位在 where 参数之后顺延', async () => {
    const { response, recording } = await injectModels('?identity_id=agy-pool-001');

    expect(response.statusCode).toBe(200);
    const first = recording.queries[0]!;
    expect(first.sql).toContain('= ANY($4::text[])');
    expect(first.sql).toContain('= ANY($5::text[])');
    expect(first.params?.[0]).toBe('agy-pool-001');
    expect(first.params?.[3]).toEqual([...RATE_LIMITED_ERROR_CLASSES]);
    expect(first.params?.[4]).toEqual([...FORBIDDEN_ERROR_CLASSES]);
  });

  it('响应仍为分页壳，行映射字段名不变（IdentityUsageRow 兼容）', async () => {
    const { response } = await injectModels();
    const body = response.json() as Record<string, unknown>;
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.page).toBe(1);
    expect(body.page_size).toBe(20);
  });
});
