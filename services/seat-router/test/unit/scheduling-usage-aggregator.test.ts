import { describe, expect, it, vi } from 'vitest';

import {
  LEDGER_AGGREGATE_IDENTITIES_PATH,
  LedgerUsageAggregator,
  SchedulingUsageUnavailableError,
} from '../../src/scheduling/usage-aggregator.js';

/**
 * 台账用量聚合只读适配器单元测试（add-seat-pool-scheduling tasks 6.1）。
 *
 * 用注入 fetch 桩覆盖：请求形状（路径/查询串/鉴权头）、成功解析、超时与网络
 * 失败折算、非 2xx 状态码透传、畸形响应兜底。真实 seat-ledger 的端到端断言
 * 在九江真机（6.1 集成 DEFERRED）。
 */

/** 构造 fetch 桩与适配器；handler 收到 Request 便于断言请求形状。 */
function buildFixture(handler: (request: Request) => Response | Promise<Response>, baseUrl = 'http://ledger.internal:3000') {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(new Request(input instanceof URL ? input : String(input), init))
  );
  const aggregator = new LedgerUsageAggregator({
    baseUrl,
    adminToken: 'test-admin-token',
    timeoutMs: 1_000,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { aggregator, fetchImpl };
}

const SAMPLE_ITEM = {
  identity_id: 'agy-1',
  ledger_kind: 'daily',
  window_start: '2026-12-28T00:00:00.000Z',
  model: 'agy-gemini-flash',
  attempt_count: 12,
  success_count: 10,
  failed_count: 2,
  status_429_count: 1,
  status_403_count: 0,
  prompt_tokens: '1200',
  candidates_tokens: '3400',
  thoughts_tokens: '200',
  cached_tokens: '0',
  total_tokens: '4800',
};

describe('LedgerUsageAggregator（tasks 6.1）', () => {
  it('请求形状：路径正确、camelCase 入参映射 snake_case 查询串、Bearer 头、尾斜杠归一', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const { aggregator } = buildFixture((request) => {
      seenUrl = request.url;
      seenAuth = request.headers.get('authorization') ?? '';
      return Response.json({ items: [], total: 0, page: 1, page_size: 20 });
    }, 'http://ledger.internal:3000/');

    await aggregator.queryIdentityUsage({
      identityId: 'agy-1',
      kinds: ['daily', 'weekly'],
      since: '2026-12-22T00:00:00.000Z',
      until: '2026-12-29T00:00:00.000Z',
      page: 2,
      pageSize: 50,
    });

    const url = new URL(seenUrl);
    expect(url.origin + url.pathname).toBe(`http://ledger.internal:3000${LEDGER_AGGREGATE_IDENTITIES_PATH}`);
    expect(url.searchParams.get('identity_id')).toBe('agy-1');
    expect(url.searchParams.get('kinds')).toBe('daily,weekly');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('page_size')).toBe('50');
    expect(seenAuth).toBe('Bearer test-admin-token');
  });

  it('成功解析：items/total/page/pageSize 透传，token 列保持字符串形态', async () => {
    const { aggregator } = buildFixture(() =>
      Response.json({ items: [SAMPLE_ITEM], total: 1, page: 1, page_size: 20 })
    );

    const result = await aggregator.queryIdentityUsage();

    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.identity_id).toBe('agy-1');
    expect(result.items[0]?.total_tokens).toBe('4800');
    expect(result.pageSize).toBe(20);
  });

  it('网络失败与超时：折算 SchedulingUsageUnavailableError，消息不含 URL 与令牌', async () => {
    const { aggregator } = buildFixture(() => {
      throw new DOMException('This operation was aborted', 'TimeoutError');
    });

    const error = await aggregator.queryIdentityUsage().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SchedulingUsageUnavailableError);
    expect((error as Error).message).toMatch(/ledger aggregate request failed/);
    expect((error as Error).message).not.toContain('test-admin-token');
    expect((error as Error).message).not.toContain('http://');
  });

  it('非 2xx：状态码透传到 error.status', async () => {
    const { aggregator } = buildFixture(() => new Response(null, { status: 503 }));

    const error = await aggregator.queryIdentityUsage().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SchedulingUsageUnavailableError);
    expect((error as SchedulingUsageUnavailableError).status).toBe(503);
  });

  it('畸形响应体：items 非数组与字段缺失按空/缺省兜底不抛解析错', async () => {
    const { aggregator } = buildFixture(() => Response.json({ unexpected: true }));

    const result = await aggregator.queryIdentityUsage();
    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(20);
  });
});
