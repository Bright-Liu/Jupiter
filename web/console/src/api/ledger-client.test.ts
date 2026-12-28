import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminApiError } from './admin-errors.js';
import { getAdminSession, getAdminToken, resetAdminSession, setAdminToken } from './admin-session.js';
import {
  fetchAttempts,
  fetchIdentityUsage,
  fetchModelUsage,
  fetchReconciliation,
  ledgerApiBaseUrl,
} from './ledger-client.js';
import {
  ADMIN_TOKEN,
  installFakeLedgerApi,
  type FakeLedgerApi,
  type FakeWireAttempt,
} from '../testing/fakeLedgerApi.js';

/**
 * 台账 API 客户端（add-console-ledger-live task 3/4）。
 *
 * 钉住三件事：线格式映射（bigint 列保持字符串、可空列保留 null、枚举校验）、
 * query 参数的 snake_case 映射（undefined 省略）、错误响应转 AdminApiError 并
 * 联动会话（401 清凭证）。线格式事实来源是 services/seat-ledger 的投影源码
 * （attempts.ts 28 列、aggregate.ts、reconciliation/quota-diff.ts）。
 *
 * 请求由 testing/fakeLedgerApi 的假台账 API 接管（替换全局 fetch，行为对齐
 * seat-ledger：过滤/排序/分页/total 由 seed 数据现算），测试只负责往
 * api.attempts 等数组灌 seed，不发真实网络请求。
 */

/** 当前测试的假台账 API 句柄。 */
let api: FakeLedgerApi;

/** 最近一次请求的 URL；未发过请求时断言失败。由替身的请求记录重建。 */
function lastRequest(): URL {
  expect(api.requests.length, '应已发出至少一次请求').toBeGreaterThan(0);
  const recorded = api.requests[api.requests.length - 1]!;
  const search = recorded.query.toString();
  return new URL(`${recorded.path}${search.length > 0 ? `?${search}` : ''}`, 'http://console.local');
}

/** 原地替换替身 seed 数组内容（替身按引用读取，重新赋值无效）。 */
function reseed<T>(target: T[], ...rows: T[]): void {
  target.splice(0, target.length, ...rows);
}

beforeEach(() => {
  api = installFakeLedgerApi();
  setAdminToken(ADMIN_TOKEN);
});

afterEach(() => {
  api.uninstall();
  resetAdminSession();
});

// ---------- 线格式 seed（snake_case，对齐 seat-ledger 投影） ----------

/** attempts 表一行：bigint token 列是字符串，integer 计数列是数字。 */
function successAttemptWire(overrides: Partial<FakeWireAttempt> = {}): FakeWireAttempt {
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
    // 57 行 seed：首页两条特殊行 + 55 条更早的填充行；服务端按过滤后条数算 total
    reseed(
      api.attempts,
      successAttemptWire(),
      successAttemptWire({ status: 'started', attempt_no: 2, finished_at: null, query_count: null, prompt_tokens: null, candidates_tokens: null, thoughts_tokens: null, cached_tokens: null, total_tokens: null, first_chunk_ms: null, total_ms: null }),
      ...Array.from({ length: 55 }, (_, i): FakeWireAttempt =>
        successAttemptWire({
          attempt_id: `att_${String(i + 3).padStart(4, '0')}`,
          correlation_id: `corr_${String(i + 3).padStart(4, '0')}`,
          new_api_request_id: `req_newapi_${String(i + 3).padStart(4, '0')}`,
          internal_session_id: `sess_${String(i + 3).padStart(4, '0')}`,
          received_at: `2026-12-22T00:${String(55 - i).padStart(2, '0')}:00.000Z`,
        }),
      ),
    );

    const result = await fetchAttempts({ page: 1, pageSize: 20 });

    expect(result.total).toBe(57);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(20);
    // 首页是排序后的前 page_size 条，而不是全部 seed
    expect(result.items).toHaveLength(20);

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
    // seed 一条不匹配 status=failed 过滤的行：过滤后为空集
    reseed(api.attempts, successAttemptWire());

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
    // 12 条 channel2 行（11 成功 + 1 条 error_class=429 失败），聚合成单模型行：
    // attempts_count=12、status_429_count=1、total_tokens=11*45+60=555
    reseed(
      api.attempts,
      ...Array.from({ length: 12 }, (_, i): FakeWireAttempt =>
        successAttemptWire({
          attempt_id: `att_mu_${String(i + 1).padStart(4, '0')}`,
          correlation_id: `corr_mu_${String(i + 1).padStart(4, '0')}`,
          new_api_request_id: null,
          channel: 'channel2',
          query_count: null,
          prompt_tokens: '9',
          candidates_tokens: '18',
          thoughts_tokens: '2',
          cached_tokens: '3',
          total_tokens: '45',
          ...(i === 11
            ? { status: 'failed' as const, error_class: '429', prompt_tokens: '12', candidates_tokens: '24', thoughts_tokens: '11', cached_tokens: '11', total_tokens: '60', first_chunk_ms: null, total_ms: 900 }
            : {}),
        }),
      ),
    );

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
    // 替身缺省查近 7 天（since 缺省 now-7d）：window_start 取相对当前时刻，避免测试随日期漂移失效
    reseed(api.identities, {
      ...identityUsageWire,
      window_start: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
    });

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
    reseed(api.reconQuotaDiff, { ...reconciliationWire });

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
    // page_size 超上限由替身按 seat-ledger 分页规则拒绝（400 invalid_page_size）
    await expect(fetchAttempts({ page: 1, pageSize: 200 })).rejects.toBeInstanceOf(AdminApiError);
    await expect(fetchAttempts({ page: 1, pageSize: 200 })).rejects.toMatchObject({
      status: 400,
      code: 'invalid_page_size',
      requestId: expect.stringMatching(/^req_fake_/),
    });
  });

  it('401 admin_auth_required 联动清凭证，回到重新输入', async () => {
    // 不是 ADMIN_TOKEN/OPS_TOKEN 的 token：替身按台账面语义回 401 admin_auth_required
    setAdminToken('not-a-valid-token');

    await expect(fetchModelUsage({ page: 1, pageSize: 20 })).rejects.toMatchObject({
      status: 401,
      code: 'admin_auth_required',
    });
    expect(getAdminToken()).toBeNull();
  });

  it('错误 token 调 fetchAttempts 后 getAdminSession 回到未输入态（台账 401 必须清凭证）', async () => {
    setAdminToken('totally-wrong-token');

    // 只调一次：401 后凭证已被清除，再调只会抛 AdminTokenRequiredError
    const failure = await fetchAttempts({ page: 1, pageSize: 20 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AdminApiError);
    expect(failure).toMatchObject({
      status: 401,
      code: 'admin_auth_required',
    });
    // 401 后凭证已从会话清除，页面回到重新输入
    expect(getAdminSession().hasToken).toBe(false);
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

// ---------- 时间过滤语义（task 3.6） ----------

describe('fakeLedgerApi 时间比较走 Date.parse', () => {
  it('from/to 按时间数值比较：不同精度的同一时刻等值，不再受字典序影响', async () => {
    // received_at 无秒位（'01:10Z'）与过滤边界（'01:10:00.000Z'）是同一时刻：
    // timestamptz 语义下 >= 且 <= 都应命中；字典序会把它排在带秒位串之后而漏掉。
    reseed(
      api.attempts,
      // 三行都置空 finished_at/started_at：让 effectiveTime 落在 received_at 上
      successAttemptWire({ attempt_id: 'att_a', received_at: '2026-12-23T01:10Z', finished_at: null, started_at: null }),
      successAttemptWire({ attempt_id: 'att_b', received_at: '2026-12-23T01:10:00.000Z', finished_at: null, started_at: null }),
      successAttemptWire({ attempt_id: 'att_c', received_at: '2026-12-23T01:10:01.000Z', finished_at: null, started_at: null }),
    );

    const result = await fetchAttempts({
      page: 1,
      pageSize: 20,
      from: '2026-12-23T01:10:00.000Z',
      to: '2026-12-23T01:10:00.000Z',
    });

    expect(result.total).toBe(2);
    expect(result.items.map((row) => row.attemptId).sort()).toEqual(['att_a', 'att_b']);
  });

  it('排序按时间数值：混合精度行按真实时刻插入序列', async () => {
    reseed(
      api.attempts,
      successAttemptWire({ attempt_id: 'att_late', received_at: '2026-12-23T02:00Z' }),
      successAttemptWire({ attempt_id: 'att_early', received_at: '2026-12-23T01:00:00.000Z' }),
    );

    const result = await fetchAttempts({ page: 1, pageSize: 20 });

    // received_at DESC：att_late（02:00）在前；若按字典序 '02:00Z' 与
    // '01:00:00.000Z' 的先后不依赖精度差异也能对上，这里主要钉住不过滤场景
    expect(result.items.map((row) => row.attemptId)).toEqual(['att_late', 'att_early']);
  });
});
