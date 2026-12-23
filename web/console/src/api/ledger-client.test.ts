import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminApiError } from './admin-errors.js';
import { getAdminToken, resetAdminSession, setAdminToken } from './admin-session.js';
import {
  fetchAttempts,
  fetchIdentityUsage,
  fetchModelUsage,
  fetchReconciliation,
  ledgerApiBaseUrl,
} from './ledger-client.js';

/**
 * 台账 API 客户端（add-console-ledger-live task 3）。
 *
 * 钉住三件事：线格式映射（bigint 列保持字符串、可空列保留 null、枚举校验）、
 * query 参数的 snake_case 映射（undefined 省略）、错误响应转 AdminApiError。
 * 线格式事实来源是 services/seat-ledger 的投影源码（attempts.ts 28 列、
 * aggregate.ts、reconciliation/quota-diff.ts）。
 *
 * 当前用临时桩替换全局 fetch，恒返回构造好的 Response；task 4 换成行为
 * 完整的假台账 API 时只需替换 stubLedgerFetch，用例本身不动。
 */

/** 已发出的请求 URL 原样字符串，按顺序记录。 */
const requestedUrls: string[] = [];

/** 临时桩：全局 fetch 恒以给定状态与响应体应答，并记录请求 URL。 */
function stubLedgerFetch(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

/** 最近一次请求的 URL；未发过请求时断言失败。 */
function lastRequest(): URL {
  expect(requestedUrls.length, '应已发出至少一次请求').toBeGreaterThan(0);
  return new URL(requestedUrls[requestedUrls.length - 1]!, 'http://console.local');
}

beforeEach(() => {
  requestedUrls.length = 0;
  setAdminToken('test-ledger-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetAdminSession();
});

// ---------- 线格式 fixture（snake_case，对齐 seat-ledger 投影） ----------

/** attempts 表一行：bigint token 列是字符串，integer 计数列是数字。 */
function successAttemptWire(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attempt_id: 'att_0001',
    correlation_id: 'corr_0001',
    new_api_request_id: 'req_newapi_0001',
    attempt_no: 1,
    caller_id: 'caller-x',
    model: 'agy-gemini-2.5-pro',
    channel: 'channel1',
    identity_id: 'seat-001',
    scope: 'gemini-cli',
    pod: 'pod-7',
    slot: 3,
    internal_session_id: 'sess_0001',
    switched_identity: false,
    status: 'success',
    error_class: null,
    query_count: 1,
    prompt_tokens: '1200',
    candidates_tokens: '3400',
    thoughts_tokens: '500',
    cached_tokens: '600',
    total_tokens: '19576',
    quotatype: null,
    first_chunk_ms: 350,
    total_ms: 5200,
    received_at: '2026-12-23T00:00:00.000Z',
    started_at: '2026-12-23T00:00:01.000Z',
    finished_at: '2026-12-23T00:00:06.000Z',
    window_reset_at: null,
    ...overrides,
  };
}

/** identity_usage 一行：计数 integer 是数字，token bigint 是字符串。 */
const identityUsageWire: Record<string, unknown> = {
  identity_id: 'seat-001',
  ledger_kind: 'daily',
  window_start: '2026-12-22T00:00:00.000Z',
  model: 'agy-gemini-2.5-pro',
  attempts_count: 12,
  success_count: 10,
  failed_count: 2,
  query_count: 9,
  status_429_count: 1,
  status_403_count: 1,
  prompt_tokens: '111',
  candidates_tokens: '222',
  thoughts_tokens: '33',
  cached_tokens: '44',
  total_tokens: '555',
  last_used_at: null,
};

/** reconciliation_reports 一行：对账数值列 bigint 线格式是字符串。 */
const reconciliationWire: Record<string, unknown> = {
  report_id: 'rep_0001',
  report_type: 'quota_diff',
  identity_id: 'seat-001',
  ledger_kind: 'daily',
  channel: null,
  model: 'agy-gemini-2.5-pro',
  window_start: '2026-12-22T00:00:00.000Z',
  window_end: '2026-12-23T00:00:00.000Z',
  platform_value: '9',
  official_value: '10',
  diff_value: '-1',
  threshold_pct: '5',
  platform_requests: '12',
  official_requests: '12',
  platform_successes: '10',
  official_successes: '11',
  status: 'flagged',
  note: '额度差异对账（query_count）',
  created_at: '2026-12-23T01:00:00.000Z',
};

// ---------- 尝试明细 ----------

describe('fetchAttempts 线格式映射', () => {
  it('bigint token 列保持字符串；started 行 finishedAt 为 null；total 取服务端', async () => {
    stubLedgerFetch(200, {
      items: [successAttemptWire(), successAttemptWire({ status: 'started', attempt_no: 2, finished_at: null, query_count: null, prompt_tokens: null, candidates_tokens: null, thoughts_tokens: null, cached_tokens: null, total_tokens: null, first_chunk_ms: null, total_ms: null })],
      total: 57,
      page: 1,
      page_size: 20,
    });

    const result = await fetchAttempts({ page: 1, pageSize: 20 });

    expect(result.total).toBe(57);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(20);
    expect(result.items).toHaveLength(2);

    const [success, started] = result.items;
    // bigint 列线格式是字符串：映射后仍是字符串，不得被转成数字
    expect(success?.totalTokens).toBe('19576');
    expect(success?.promptTokens).toBe('1200');
    expect(success?.status).toBe('success');
    expect(success?.finishedAt).toBe('2026-12-23T00:00:06.000Z');
    expect(success?.switchedIdentity).toBe(false);
    // 进行中的行：结束时刻与用量列都是 null
    expect(started?.status).toBe('started');
    expect(started?.finishedAt).toBeNull();
    expect(started?.totalTokens).toBeNull();
    expect(started?.queryCount).toBeNull();
  });

  it('query 映射 snake_case，undefined 的参数不出现在 URL', async () => {
    stubLedgerFetch(200, { items: [], total: 0, page: 2, page_size: 20 });

    await fetchAttempts({ page: 2, pageSize: 20, status: 'failed', callerId: 'caller-x' });

    const url = lastRequest();
    expect(url.pathname).toBe('/ledger/v1/attempts');
    expect(url.searchParams.get('status')).toBe('failed');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('page_size')).toBe('20');
    expect(url.searchParams.get('caller_id')).toBe('caller-x');
    expect(url.searchParams.has('correlation_id')).toBe(false);
    expect(url.searchParams.has('channel')).toBe(false);
    expect(url.searchParams.has('from')).toBe(false);
    expect(url.searchParams.has('to')).toBe(false);
  });
});

// ---------- 模型用量 ----------

describe('fetchModelUsage', () => {
  it('计数列是数字、token 列是字符串；channel 传入时进 query', async () => {
    stubLedgerFetch(200, {
      items: [
        {
          model: 'agy-gemini-2.5-pro',
          attempts_count: 12,
          success_count: 10,
          query_count: 9,
          status_429_count: 1,
          status_403_count: 1,
          prompt_tokens: '111',
          candidates_tokens: '222',
          thoughts_tokens: '33',
          cached_tokens: '44',
          total_tokens: '555',
        },
      ],
      total: 1,
      page: 1,
      page_size: 50,
    });

    const result = await fetchModelUsage({ page: 1, pageSize: 50, channel: 'channel2' });

    expect(result.total).toBe(1);
    expect(result.pageSize).toBe(50);
    const row = result.items[0]!;
    expect(row.model).toBe('agy-gemini-2.5-pro');
    expect(row.attemptsCount).toBe(12);
    expect(row.status429Count).toBe(1);
    expect(row.totalTokens).toBe('555');

    const url = lastRequest();
    expect(url.pathname).toBe('/ledger/v1/aggregate/models');
    expect(url.searchParams.get('channel')).toBe('channel2');
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('page_size')).toBe('50');
    expect(url.searchParams.has('from')).toBe(false);
    expect(url.searchParams.has('to')).toBe(false);
  });
});

// ---------- 坐席用量 ----------

describe('fetchIdentityUsage', () => {
  it('kinds 逗号连接进 query；{ items } 响应映射成数组，不分页', async () => {
    stubLedgerFetch(200, { items: [identityUsageWire] });

    const rows = await fetchIdentityUsage({ identityId: 'seat-001', kinds: ['daily', 'weekly'] });

    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.identityId).toBe('seat-001');
    expect(row.ledgerKind).toBe('daily');
    expect(row.attemptsCount).toBe(12);
    expect(row.totalTokens).toBe('555');
    expect(row.lastUsedAt).toBeNull();

    const url = lastRequest();
    expect(url.pathname).toBe('/ledger/v1/aggregate/identities');
    expect(url.searchParams.get('identity_id')).toBe('seat-001');
    expect(url.searchParams.get('kinds')).toBe('daily,weekly');
    expect(url.searchParams.has('since')).toBe(false);
    expect(url.searchParams.has('until')).toBe(false);
  });
});

// ---------- 对账报告 ----------

describe('fetchReconciliation', () => {
  it('对账计数列转成数字、数值列保持字符串；channel 为 null 保留 null', async () => {
    stubLedgerFetch(200, { items: [reconciliationWire], total: 1, page: 1, page_size: 20 });

    const result = await fetchReconciliation({ reportType: 'quota_diff', page: 1, pageSize: 20 });

    const row = result.items[0]!;
    expect(row.reportType).toBe('quota_diff');
    expect(row.status).toBe('flagged');
    // bigint 计数列线格式是字符串，客户端转成数字供页面比较
    expect(row.platformRequests).toBe(12);
    expect(row.officialRequests).toBe(12);
    expect(row.platformSuccesses).toBe(10);
    expect(row.officialSuccesses).toBe(11);
    // 数值列保持字符串形态
    expect(row.platformValue).toBe('9');
    expect(row.diffValue).toBe('-1');
    expect(row.thresholdPct).toBe('5');
    // 对账行的通道允许为 null（如导入候选行）
    expect(row.channel).toBeNull();
    expect(row.windowStart).toBe('2026-12-22T00:00:00.000Z');

    const url = lastRequest();
    expect(url.pathname).toBe('/ledger/v1/reconciliation');
    expect(url.searchParams.get('report_type')).toBe('quota_diff');
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('page_size')).toBe('20');
    expect(url.searchParams.has('channel')).toBe(false);
    expect(url.searchParams.has('model')).toBe(false);
  });
});

// ---------- 错误处理 ----------

describe('错误响应', () => {
  it('400 invalid_page_size 抛 AdminApiError 且带该错误码与关联 ID', async () => {
    stubLedgerFetch(400, {
      error: {
        code: 'invalid_page_size',
        message: 'page_size must be between 1 and 100',
        request_id: 'req_x',
      },
    });

    await expect(fetchAttempts({ page: 1, pageSize: 200 })).rejects.toBeInstanceOf(AdminApiError);
    await expect(fetchAttempts({ page: 1, pageSize: 200 })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_page_size',
      requestId: 'req_x',
    });
  });

  it('401 admin_auth_required 联动清凭证，回到重新输入', async () => {
    stubLedgerFetch(401, {
      error: { code: 'admin_auth_required', message: 'admin credentials required', request_id: 'req_y' },
    });

    await expect(fetchModelUsage({ page: 1, pageSize: 20 })).rejects.toMatchObject({
      status: 401,
      code: 'admin_auth_required',
    });
    expect(getAdminToken()).toBeNull();
  });
});

// ---------- base URL ----------

describe('ledgerApiBaseUrl', () => {
  it('未配置时为空串（同源相对路径），配置时去尾部斜杠', () => {
    expect(ledgerApiBaseUrl()).toBe('');

    vi.stubEnv('VITE_LEDGER_API_BASE', 'http://127.0.0.1:3100/');
    expect(ledgerApiBaseUrl()).toBe('http://127.0.0.1:3100');
    vi.unstubAllEnvs();
  });
});
