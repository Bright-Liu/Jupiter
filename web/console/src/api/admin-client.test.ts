import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ADMIN_API_AUDIT_LIMIT_MAX,
  ADMIN_OPERATIONS,
  adminApiBaseUrl,
  createCaller,
  createKey,
  getCaller,
  listAudit,
  listCallers,
  listKeys,
  revokeKey,
  updateCaller,
} from './admin-client.js';
import {
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminTokenRequiredError,
} from './admin-errors.js';
import { getAdminSession, getAdminToken, resetAdminSession, setAdminToken } from './admin-session.js';

/**
 * 管理 API 客户端（task 2.2）：请求构造严格按 shared/contracts/openapi/admin-api.yaml。
 * 契约事实：请求体 camelCase，响应 snake_case；凭证只走 Authorization: Bearer。
 * 全程替换全局 fetch，不发真实网络请求。
 */
const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function lastCall(): { url: string; init: RequestInit; headers: Headers; body: unknown } {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error('fetch 未被调用');
  const [input, init] = call;
  return {
    url: String(input),
    init: init ?? {},
    headers: new Headers(init?.headers),
    body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
  };
}

/** 线格式样例（snake_case，与 admin-api.yaml 的 schema 一致）。 */
const CALLER_SUMMARY_WIRE = {
  caller_id: 'caller-a',
  display_name: 'A 实例',
  owner: '平台组',
  status: 'enabled',
  rpm_limit: 60,
  max_concurrency: 4,
  allowed_cidrs: ['10.0.0.0/8'],
  created_at: '2026-12-18T02:00:00.000Z',
  updated_at: '2026-12-22T02:30:00.000Z',
};
const CALLER_DETAIL_WIRE = { ...CALLER_SUMMARY_WIRE, model_patterns: ['agy-gemini-*'] };
const KEY_META_WIRE = {
  key_id: 'k-1',
  caller_id: 'caller-a',
  key_prefix: 'sk-seat-Ab3dEf9x',
  status: 'active',
  expires_at: null,
  last_used_at: null,
  created_at: '2026-12-18T02:00:00.000Z',
  revoked_at: null,
};
const AUDIT_EVENT_WIRE = {
  audit_id: '7',
  actor: 'admin:0a1b2c3d',
  actor_role: 'admin',
  action: 'caller.create',
  caller_id: 'caller-a',
  key_id: null,
  correlation_id: 'req_abc12345',
  source_ip: '10.0.0.9',
  before: null,
  after: { callerId: 'caller-a' },
  created_at: '2026-12-18T02:00:00.000Z',
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  setAdminToken('unit-admin-token');
});

afterEach(() => {
  resetAdminSession();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('凭证与请求头', () => {
  it('未设置 token 时抛 AdminTokenRequiredError，且不发起请求', async () => {
    resetAdminSession();
    await expect(listCallers()).rejects.toBeInstanceOf(AdminTokenRequiredError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('凭证只走 Authorization: Bearer 头，不带 cookie 也不走缓存', async () => {
    fetchMock.mockResolvedValue(reply(200, { callers: [] }));
    await listCallers();
    const { init, headers } = lastCall();
    expect(headers.get('authorization')).toBe('Bearer unit-admin-token');
    expect(headers.get('accept')).toBe('application/json');
    expect(init.credentials).toBe('omit');
    expect(init.cache).toBe('no-store');
  });

  it('VITE_ADMIN_API_BASE 作为路径前缀，结尾斜杠被规范化', async () => {
    // 每次调用新建 Response：同一个响应对象的流只能读一次
    fetchMock.mockImplementation(async () => reply(200, { callers: [] }));
    vi.stubEnv('VITE_ADMIN_API_BASE', 'https://admin.example/');
    await listCallers();
    expect(lastCall().url).toBe('https://admin.example/admin/v1/callers');
    vi.stubEnv('VITE_ADMIN_API_BASE', '');
    await listCallers();
    expect(lastCall().url).toBe('/admin/v1/callers');
  });

  it('未配置前缀时按同源相对路径请求', () => {
    vi.stubEnv('VITE_ADMIN_API_BASE', '');
    expect(adminApiBaseUrl()).toBe('');
  });
});

describe('接入方查询与写入的请求构造', () => {
  it('listCallers：GET /admin/v1/callers，snake_case 响应映射为 camelCase', async () => {
    fetchMock.mockResolvedValue(reply(200, { callers: [CALLER_SUMMARY_WIRE] }));
    const callers = await listCallers();
    const { url, init, body } = lastCall();
    expect(url).toBe('/admin/v1/callers');
    expect(init.method).toBe('GET');
    expect(body).toBeUndefined();
    expect(lastCall().headers.get('content-type')).toBeNull();
    expect(callers).toEqual([
      {
        callerId: 'caller-a',
        displayName: 'A 实例',
        owner: '平台组',
        status: 'enabled',
        rpmLimit: 60,
        maxConcurrency: 4,
        allowedCidrs: ['10.0.0.0/8'],
        createdAt: '2026-12-18T02:00:00.000Z',
        updatedAt: '2026-12-22T02:30:00.000Z',
      },
    ]);
  });

  it('getCaller：详情带 modelPatterns，callerId 经编码后进入路径', async () => {
    fetchMock.mockResolvedValue(reply(200, CALLER_DETAIL_WIRE));
    const detail = await getCaller('caller a/../x');
    expect(lastCall().url).toBe(`/admin/v1/callers/${encodeURIComponent('caller a/../x')}`);
    expect(lastCall().init.method).toBe('GET');
    expect(detail.modelPatterns).toEqual(['agy-gemini-*']);
    expect(detail.callerId).toBe('caller-a');
  });

  it('createCaller：POST，请求体是 camelCase 且 Content-Type 为 JSON', async () => {
    fetchMock.mockResolvedValue(reply(201, CALLER_DETAIL_WIRE));
    const created = await createCaller({
      callerId: 'caller-a',
      displayName: 'A 实例',
      owner: '平台组',
      rpmLimit: 60,
      maxConcurrency: 4,
      allowedCidrs: ['10.0.0.0/8'],
      modelPatterns: ['agy-gemini-*'],
    });
    const { url, init, headers, body } = lastCall();
    expect(url).toBe('/admin/v1/callers');
    expect(init.method).toBe('POST');
    expect(headers.get('content-type')).toBe('application/json');
    expect(body).toEqual({
      callerId: 'caller-a',
      displayName: 'A 实例',
      owner: '平台组',
      rpmLimit: 60,
      maxConcurrency: 4,
      allowedCidrs: ['10.0.0.0/8'],
      modelPatterns: ['agy-gemini-*'],
    });
    for (const key of Object.keys(body as object)) {
      expect(key, `请求体字段 ${key} 不是 camelCase`).not.toContain('_');
    }
    expect(created.modelPatterns).toEqual(['agy-gemini-*']);
  });

  it('createCaller：未给的可选字段不进入请求体，由服务端取缺省值', async () => {
    fetchMock.mockResolvedValue(reply(201, CALLER_DETAIL_WIRE));
    await createCaller({ callerId: 'caller-a', displayName: 'A', owner: 'o', rpmLimit: 1, maxConcurrency: 1 });
    expect(lastCall().body).toEqual({ callerId: 'caller-a', displayName: 'A', owner: 'o', rpmLimit: 1, maxConcurrency: 1 });
  });

  it('updateCaller：PATCH，只带传入的字段，callerId 不可改所以不接受', async () => {
    fetchMock.mockResolvedValue(reply(200, { ...CALLER_DETAIL_WIRE, status: 'disabled' }));
    const updated = await updateCaller('caller-a', { status: 'disabled' });
    const { url, init, body } = lastCall();
    expect(url).toBe('/admin/v1/callers/caller-a');
    expect(init.method).toBe('PATCH');
    expect(body).toEqual({ status: 'disabled' });
    expect(updated.status).toBe('disabled');
  });

  it('listKeys：GET /admin/v1/callers/{callerId}/keys', async () => {
    fetchMock.mockResolvedValue(reply(200, { keys: [KEY_META_WIRE] }));
    const keys = await listKeys('caller-a');
    expect(lastCall().url).toBe('/admin/v1/callers/caller-a/keys');
    expect(lastCall().init.method).toBe('GET');
    expect(keys).toEqual([
      {
        keyId: 'k-1',
        callerId: 'caller-a',
        keyPrefix: 'sk-seat-Ab3dEf9x',
        status: 'active',
        expiresAt: null,
        lastUsedAt: null,
        createdAt: '2026-12-18T02:00:00.000Z',
        revokedAt: null,
      },
    ]);
  });
});

describe('key 签发与吊销', () => {
  it('createKey：没有过期时刻时请求体是空对象', async () => {
    fetchMock.mockResolvedValue(reply(201, { ...KEY_META_WIRE, secret: 'sk-seat-k1.secret-43-chars' }));
    const issued = await createKey('caller-a', {});
    const { url, init, headers, body } = lastCall();
    expect(url).toBe('/admin/v1/callers/caller-a/keys');
    expect(init.method).toBe('POST');
    expect(headers.get('content-type')).toBe('application/json');
    expect(body).toEqual({});
    expect(issued.secret).toBe('sk-seat-k1.secret-43-chars');
    expect(issued.keyPrefix).toBe('sk-seat-Ab3dEf9x');
  });

  it('createKey：给出过期时刻时请求体字段名为 camelCase 的 expiresAt', async () => {
    fetchMock.mockResolvedValue(reply(201, { ...KEY_META_WIRE, expires_at: '2027-01-01T00:00:00.000Z', secret: 's' }));
    const issued = await createKey('caller-a', { expiresAt: '2027-01-01T00:00:00.000Z' });
    expect(lastCall().body).toEqual({ expiresAt: '2027-01-01T00:00:00.000Z' });
    expect(issued.expiresAt).toBe('2027-01-01T00:00:00.000Z');
  });

  it('revokeKey：POST 到 revoke 路径，不带请求体', async () => {
    fetchMock.mockResolvedValue(reply(200, { ...KEY_META_WIRE, status: 'revoked', revoked_at: '2026-12-23T00:00:00.000Z' }));
    const revoked = await revokeKey('caller-a', 'k-1');
    const { url, init, body } = lastCall();
    expect(url).toBe('/admin/v1/callers/caller-a/keys/k-1/revoke');
    expect(init.method).toBe('POST');
    expect(body).toBeUndefined();
    expect(revoked.status).toBe('revoked');
    expect(revoked.revokedAt).toBe('2026-12-23T00:00:00.000Z');
  });
});

describe('审计查询', () => {
  it('查询参数用 snake_case，limit 不超过契约上限 200', async () => {
    fetchMock.mockResolvedValue(reply(200, { events: [AUDIT_EVENT_WIRE] }));
    const events = await listAudit({ callerId: 'caller-a', action: 'caller.create', limit: 500 });
    const call = lastCall();
    const query = new URL(call.url, 'http://localhost').searchParams;
    expect(call.init.method).toBe('GET');
    expect(query.get('caller_id')).toBe('caller-a');
    expect(query.get('action')).toBe('caller.create');
    expect(query.get('limit')).toBe('200');
    expect(events[0]).toEqual({
      auditId: '7',
      actor: 'admin:0a1b2c3d',
      actorRole: 'admin',
      action: 'caller.create',
      callerId: 'caller-a',
      keyId: null,
      correlationId: 'req_abc12345',
      sourceIp: '10.0.0.9',
      createdAt: '2026-12-18T02:00:00.000Z',
    });
  });

  it('limit 下限为 1', async () => {
    fetchMock.mockResolvedValue(reply(200, { events: [] }));
    await listAudit({ limit: 0 });
    expect(new URL(lastCall().url, 'http://localhost').searchParams.get('limit')).toBe('1');
  });

  it('不传 limit 时不带该参数，由服务端取缺省值 50', async () => {
    fetchMock.mockResolvedValue(reply(200, { events: [] }));
    await listAudit();
    expect(new URL(lastCall().url, 'http://localhost').searchParams.has('limit')).toBe(false);
    expect(ADMIN_API_AUDIT_LIMIT_MAX).toBe(200);
  });

  it('from 与 to 原样透传为时间过滤参数', async () => {
    fetchMock.mockResolvedValue(reply(200, { events: [] }));
    await listAudit({ from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' });
    const query = new URL(lastCall().url, 'http://localhost').searchParams;
    expect(query.get('from')).toBe('2026-12-01T00:00:00.000Z');
    expect(query.get('to')).toBe('2026-12-31T00:00:00.000Z');
  });
});

describe('错误响应与会话联动', () => {
  it('401 admin_unauthorized：抛 AdminApiError，token 被清除并留下拒绝原因', async () => {
    fetchMock.mockResolvedValue(
      reply(401, { error: { message: 'admin credentials required', type: 'invalid_request_error', code: 'admin_unauthorized', request_id: 'req_denied01' } }),
    );
    const call = listCallers();
    await expect(call).rejects.toMatchObject({ status: 401, code: 'admin_unauthorized', requestId: 'req_denied01' });
    expect(getAdminToken()).toBeNull();
    expect(getAdminSession().rejection).toContain('重新输入');
  });

  it('401 但错误体不是管理面错误对象（如网关 401）：抛错，不清 token', async () => {
    fetchMock.mockResolvedValue(reply(401, '<html>proxy auth</html>', { 'content-type': 'text/html' }));
    await expect(listCallers()).rejects.toMatchObject({ status: 401, code: null });
    expect(getAdminToken()).toBe('unit-admin-token');
  });

  it('403 admin_forbidden：抛 AdminApiError，角色降级为 ops', async () => {
    fetchMock.mockResolvedValue(
      reply(403, { error: { message: 'ops credentials are read-only; admin role required', type: 'invalid_request_error', code: 'admin_forbidden', request_id: 'req_forbid01' } }),
    );
    await expect(createCaller({ callerId: 'caller-a', displayName: 'A', owner: 'o', rpmLimit: 1, maxConcurrency: 1 })).rejects.toMatchObject({
      status: 403,
      code: 'admin_forbidden',
    });
    expect(getAdminSession().role).toBe('ops');
    expect(getAdminToken()).toBe('unit-admin-token');
  });

  it('其他 403 不触发角色降级', async () => {
    fetchMock.mockResolvedValue(reply(403, '<html>WAF</html>', { 'content-type': 'text/html' }));
    await expect(listCallers()).rejects.toMatchObject({ status: 403, code: null });
    expect(getAdminSession().role).toBe('admin');
  });

  it('409 caller_conflict：保留状态、错误码、关联 ID 与服务端消息', async () => {
    fetchMock.mockResolvedValue(
      reply(409, { error: { message: "caller_id 'caller-a' already exists", type: 'invalid_request_error', code: 'caller_conflict', request_id: 'req_dup00001' } }),
    );
    const error = await createCaller({ callerId: 'caller-a', displayName: 'A', owner: 'o', rpmLimit: 1, maxConcurrency: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdminApiError);
    expect(error).toMatchObject({
      status: 409,
      code: 'caller_conflict',
      requestId: 'req_dup00001',
      serverMessage: "caller_id 'caller-a' already exists",
    });
    expect(getAdminSession().role).toBe('admin');
  });

  it('500 internal_error 按平台错误码抛出', async () => {
    fetchMock.mockResolvedValue(
      reply(500, { error: { message: 'internal server error', type: 'service_error', code: 'internal_error', request_id: 'req_boom0001' } }),
    );
    await expect(listCallers()).rejects.toMatchObject({ status: 500, code: 'internal_error' });
  });

  it('错误体缺 request_id 时回退到响应头 X-Request-Id', async () => {
    fetchMock.mockResolvedValue(reply(404, { error: { message: 'x', type: 'invalid_request_error', code: 'caller_not_found' } }, { 'x-request-id': 'req_header01' }));
    await expect(getCaller('nope')).rejects.toMatchObject({ requestId: 'req_header01' });
  });

  it('错误体不是 JSON（网关 HTML 页）：状态保留，错误码记为 null', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'content-type': 'text/html', 'x-request-id': 'req_gateway1' },
      }),
    );
    await expect(listCallers()).rejects.toMatchObject({ status: 502, code: null, requestId: 'req_gateway1' });
    expect(getAdminToken()).toBe('unit-admin-token');
  });
});

describe('传输层与契约形态异常', () => {
  it('网络异常抛 AdminNetworkError，不清 token', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const error = await listCallers().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdminNetworkError);
    expect(getAdminToken()).toBe('unit-admin-token');
  });

  it('响应形态不符契约时抛 AdminProtocolError', async () => {
    fetchMock.mockResolvedValue(reply(200, { callers: 'not-an-array' }));
    await expect(listCallers()).rejects.toBeInstanceOf(AdminProtocolError);
    fetchMock.mockResolvedValue(reply(201, { ...KEY_META_WIRE }));
    await expect(createKey('caller-a', {})).rejects.toBeInstanceOf(AdminProtocolError);
  });

  it('成功响应不是 JSON 时抛 AdminProtocolError', async () => {
    fetchMock.mockResolvedValue(new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    await expect(listCallers()).rejects.toBeInstanceOf(AdminProtocolError);
  });
});

describe('物理删除恒被拒绝，客户端从不发起', () => {
  it('调用清单没有 DELETE', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    // 方法类型联合是真正的防线：客户端的 method 入参只接受下列三个字面量。
    // 出现 DELETE 字面量即说明有人把它加回了联合类型，需要有意识地推翻本测试。
    const source = readFileSync(join(process.cwd(), 'src/api/admin-client.ts'), 'utf8');
    expect(source).not.toMatch(/['"]DELETE['"]/);
    expect(source).toMatch(/type Method = 'GET' \| 'POST' \| 'PATCH'/);
    // as string：Method 联合在类型层就没有 DELETE，这里验证的是运行时取值
    expect(Object.values(ADMIN_OPERATIONS).some((o) => (o.method as string) === 'DELETE')).toBe(false);
    expect(Object.keys(ADMIN_OPERATIONS).sort()).toEqual([
      'createCaller', 'createKey', 'getCaller', 'listAudit', 'listCallers', 'listKeys', 'revokeKey', 'updateCaller',
    ]);
  });
});
