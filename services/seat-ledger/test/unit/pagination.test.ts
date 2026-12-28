/**
 * 分页单测（tasks 3.3 / 4.5）。
 *
 * 两个断言面：
 * - parsePagination 纯函数：缺省值、LIMIT/OFFSET 换算、非法 page/page_size
 *   的错误码（page → invalid_parameter、page_size → invalid_page_size）；
 * - /aggregate/identities 路由：inject + 记录池断言响应壳
 *   {items, total, page, page_size}、SQL LIMIT/OFFSET 参数装配、越界 page_size
 *   400 且不触库。真实 SQL limit/count 数值 DEFERRED-九江。
 */

import { describe, expect, it } from 'vitest';

import { DEFAULT_PAGE, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, parsePagination } from '../../src/pagination.js';
import { buildApp } from '../../src/app.js';
import { makeConfig } from './helpers/config.js';
import { createRecordingPool } from './helpers/fake-pool.js';

describe('parsePagination', () => {
  it('缺省 page=1、page_size=20，limit/pageSize 同值、offset=(page-1)*pageSize', () => {
    const pagination = parsePagination({});
    expect(pagination.page).toBe(DEFAULT_PAGE);
    expect(pagination.pageSize).toBe(DEFAULT_PAGE_SIZE);
    expect(pagination.limit).toBe(20);
    expect(pagination.offset).toBe(0);
  });

  it('显式 page/page_size 换算 limit 与 offset', () => {
    const pagination = parsePagination({ page: '3', page_size: '10' });
    expect(pagination.page).toBe(3);
    expect(pagination.limit).toBe(10);
    expect(pagination.offset).toBe(20);
  });

  it('page_size 上限 100 可用', () => {
    expect(parsePagination({ page_size: '100' }).limit).toBe(MAX_PAGE_SIZE);
  });

  it('page=0 或非纯数字 → 400 invalid_parameter', () => {
    for (const query of [{ page: '0' }, { page: 'abc' }, { page: '1.5' }, { page: '-1' }]) {
      try {
        parsePagination(query);
        expect.unreachable(`${JSON.stringify(query)} 应抛错`);
      } catch (error) {
        expect((error as { code?: string }).code).toBe('invalid_parameter');
      }
    }
  });

  it('page_size=0、非纯数字或超过上限 → 400 invalid_page_size', () => {
    for (const query of [{ page_size: '0' }, { page_size: '101' }, { page_size: 'abc' }, { page_size: '1e2' }]) {
      try {
        parsePagination(query);
        expect.unreachable(`${JSON.stringify(query)} 应抛错`);
      } catch (error) {
        expect((error as { code?: string }).code).toBe('invalid_page_size');
      }
    }
  });
});

/** identities 路由的假聚合行：同时带 total 键供 count 查询复用同一行集。 */
function fakeUsageRow(total: string): Record<string, unknown> {
  return {
    total,
    identity_id: 'agy-pool-001',
    ledger_kind: 'daily',
    window_start: new Date('2026-12-28T00:00:00Z'),
    model: 'gemini-3.8-flash',
    attempts_count: 3,
    success_count: 2,
    failed_count: 1,
    query_count: 2,
    status_429_count: 1,
    status_403_count: 0,
    prompt_tokens: '30',
    candidates_tokens: '20',
    thoughts_tokens: '10',
    cached_tokens: '5',
    total_tokens: '65',
    last_used_at: new Date('2026-12-28T09:00:00Z'),
  };
}

async function injectIdentities(query: string) {
  const recording = createRecordingPool([fakeUsageRow('1')]);
  const app = buildApp({ config: makeConfig(), pool: recording.pool });
  const response = await app.inject({
    method: 'GET',
    url: `/ledger/v1/aggregate/identities${query}`,
    headers: { authorization: 'Bearer unit-admin-token' },
  });
  return { response, recording };
}

describe('GET /ledger/v1/aggregate/identities 分页', () => {
  it('缺省分页：响应壳 {items,total,page,page_size}，LIMIT/OFFSET 占位 $1/$2', async () => {
    const { response, recording } = await injectIdentities('');

    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.total).toBe(1);
    expect(body.page).toBe(1);
    expect(body.page_size).toBe(20);

    // 两次查询：total 计数（无分页参数）+ 数据页（LIMIT/OFFSET 接在过滤参数后；
    // 缺省 since/until 占 $1/$2，LIMIT/OFFSET 顺延 $3/$4）
    const rowsQuery = recording.queries.find((call) => call.sql.includes('LIMIT'));
    expect(rowsQuery?.sql).toContain('LIMIT $3 OFFSET $4');
    expect(rowsQuery?.params?.[2]).toBe(20);
    expect(rowsQuery?.params?.[3]).toBe(0);
  });

  it('page=2&page_size=1 → LIMIT 1 OFFSET 1，total 不受分页影响', async () => {
    const { response, recording } = await injectIdentities('?page=2&page_size=1');

    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body.page).toBe(2);
    expect(body.page_size).toBe(1);
    const rowsQuery = recording.queries.find((call) => call.sql.includes('LIMIT'));
    expect(rowsQuery?.params?.[2]).toBe(1);
    expect(rowsQuery?.params?.[3]).toBe(1);
  });

  it('page_size 超上限 → 400 invalid_page_size 且不触库', async () => {
    const { response, recording } = await injectIdentities('?page_size=101');

    expect(response.statusCode).toBe(400);
    const body = response.json() as { error?: { code?: string } };
    expect(body.error?.code).toBe('invalid_page_size');
    expect(recording.queries).toHaveLength(0);
  });

  it('kinds 空过滤语义保留：无 kinds 时 SQL 含两表分支', async () => {
    const { response, recording } = await injectIdentities('');

    expect(response.statusCode).toBe(200);
    const rowsQuery = recording.queries.find((call) => call.sql.includes('LIMIT'));
    expect(rowsQuery?.sql).toContain('identity_usage_daily');
    expect(rowsQuery?.sql).toContain('identity_usage_weekly');
  });
});
