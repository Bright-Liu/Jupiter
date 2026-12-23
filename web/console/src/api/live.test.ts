import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { TABS } from '../router/route.js';
import { ADMIN_TOKEN, OPS_TOKEN, errorBody, installFakeAdminApi, jsonResponse, requestsTo } from '../testing/fakeAdminApi.js';
import { AdminApiError, AdminProtocolError, AdminTokenRequiredError, CallerCreatedKeyFailedError } from './admin-errors.js';
import { getAdminSession, resetAdminSession, setAdminToken } from './admin-session.js';
import { AUDIT_QUERY_LIMIT, liveCallersActions, loadLiveCallers } from './live-callers.js';
import { BackendNotReadyError, LIVE_READY_PAGES, NOT_READY_REASONS, liveLoad } from './live.js';

/**
 * live 适配层（task 2.2 + task 8）：接入方页接真实管理 API；台账与请求监控
 * 改走台账数据集取数，没有整页加载语义，误经 liveLoad 按协议错误拒绝；其余
 * 页面保持未就绪占位。用假管理 API（行为对齐 admin/routes.ts）替换全局
 * fetch，不发真实网络请求。
 */
let api: ReturnType<typeof installFakeAdminApi>;

beforeEach(() => {
  api = installFakeAdminApi();
});

afterEach(() => {
  api.uninstall();
  resetAdminSession();
});

describe('接线范围：接入方页 + 通道与模型页 + 台账与请求监控两页', () => {
  it('已接线页键恰为 callers、channels、ledger、requests', () => {
    expect(LIVE_READY_PAGES).toEqual(['callers', 'channels', 'ledger', 'requests']);
  });

  it('未接线五页在 live 模式下仍抛 BackendNotReadyError，不伪造数据', async () => {
    for (const tab of TABS) {
      if ((LIVE_READY_PAGES as readonly string[]).includes(tab.key)) continue;
      const load = liveLoad(tab.key);
      await expect(load).rejects.toBeInstanceOf(BackendNotReadyError);
    }
    expect(api.requests).toHaveLength(0);
  });

  it('ledger/requests 改数据集取数：误经 liveLoad 按协议错误拒绝', async () => {
    await expect(liveLoad('ledger')).rejects.toBeInstanceOf(AdminProtocolError);
    await expect(liveLoad('requests')).rejects.toBeInstanceOf(AdminProtocolError);
    expect(api.requests).toHaveLength(0);
  });

  it('未就绪原因表与接线登记表互补且不相交', () => {
    const all = TABS.map((t) => t.key);
    const notReady = Object.keys(NOT_READY_REASONS);
    expect([...notReady, ...LIVE_READY_PAGES].sort()).toEqual([...all].sort());
    for (const key of notReady) {
      expect(LIVE_READY_PAGES).not.toContain(key);
    }
  });
});

describe('接入方页 live 取数', () => {
  it('未输入 token：拒绝并要求输入，不发任何请求', async () => {
    await expect(liveLoad('callers')).rejects.toBeInstanceOf(AdminTokenRequiredError);
    expect(api.requests).toHaveLength(0);
  });

  it('有 token：取列表、每个接入方的详情与 key、审计，并折算成页面数据', async () => {
    setAdminToken(ADMIN_TOKEN);
    const data = await loadLiveCallers();

    expect(data.stats).toEqual({ instances: 2, activeKeys: 2 });
    expect(data.callers.map((c) => c.callerId)).toEqual(['caller-alpha', 'caller-beta']);

    const alpha = data.callers.find((c) => c.callerId === 'caller-alpha');
    expect(alpha).toMatchObject({
      displayName: '生产实例',
      owner: '平台组',
      enabled: true,
      rpm: 600,
      concurrency: 40,
      allowedCidrs: ['10.0.0.0/8'],
      allowedModels: ['agy-gemini-*', 'ge-assistant-*'],
    });
    expect(alpha?.keys.map((k) => k.prefix)).toEqual(['sk-seat-Alpha001', 'sk-seat-Alpha002']);
    expect(alpha?.keys[0]).toMatchObject({ status: 'active', expiresAt: null });

    const beta = data.callers.find((c) => c.callerId === 'caller-beta');
    expect(beta?.enabled).toBe(false);
    // 接入方的最近使用时间取自它名下 key 的 last_used_at
    expect(typeof alpha?.lastUsed).toBe('string');
    expect(typeof beta?.lastUsed).toBe('string');

    // 模型授权列表只在详情接口携带：列表之外逐个取了详情
    expect(requestsTo(api, 'GET', '/admin/v1/callers')).toHaveLength(1);
    expect(requestsTo(api, 'GET', '/admin/v1/callers/caller-alpha')).toHaveLength(1);
    expect(requestsTo(api, 'GET', '/admin/v1/callers/caller-alpha/keys')).toHaveLength(1);
    expect(requestsTo(api, 'GET', '/admin/v1/callers/caller-beta/keys')).toHaveLength(1);
  });

  it('管理 API 不提供的流量指标留空，不伪造数字', async () => {
    setAdminToken(ADMIN_TOKEN);
    const data = await loadLiveCallers();
    expect(data.stats.todayRequests).toBeUndefined();
    expect(data.stats.rejected).toBeUndefined();
    for (const caller of data.callers) {
      expect(caller.todayRequests).toBeUndefined();
      expect(caller.rejected429).toBeUndefined();
      expect(caller.rejected401).toBeUndefined();
    }
  });

  it('审计查询一次取满契约上限 200 条', async () => {
    setAdminToken(ADMIN_TOKEN);
    const data = await loadLiveCallers();
    expect(AUDIT_QUERY_LIMIT).toBe(200);
    const audit = requestsTo(api, 'GET', '/admin/v1/audit')[0];
    expect(audit?.query.get('limit')).toBe('200');
    expect(data.audit?.map((e) => e.action)).toEqual(['caller.create']);
    expect(data.audit?.[0]).toMatchObject({ actor: 'admin:0a1b2c3d', callerId: 'caller-alpha', correlationId: 'req_seed_0001' });
  });

  it('某个接入方取详情失败时整页失败，不返回残缺列表', async () => {
    setAdminToken(ADMIN_TOKEN);
    api.failures.set('GET /admin/v1/callers/caller-alpha', () =>
      jsonResponse(500, errorBody('internal_error', 'internal server error', 'req_xxxxxxxx')),
    );
    await expect(loadLiveCallers()).rejects.toMatchObject({ code: 'internal_error' });
  });
});

describe('ops 只读凭证', () => {
  it('审计查询被拒时审计置空，其余数据照常返回，角色降为 ops', async () => {
    setAdminToken(OPS_TOKEN);
    const data = await loadLiveCallers();
    expect(data.audit).toBeNull();
    expect(data.callers).toHaveLength(2);
    expect(getAdminSession().role).toBe('ops');
    expect(requestsTo(api, 'GET', '/admin/v1/audit')).toHaveLength(1);
  });

  it('ops 凭证执行写操作被服务端拒绝，抛 admin_forbidden', async () => {
    setAdminToken(OPS_TOKEN);
    await expect(liveCallersActions.setCallerEnabled('caller-alpha', false)).rejects.toMatchObject({
      status: 403,
      code: 'admin_forbidden',
    });
    expect(api.callers.get('caller-alpha')?.status).toBe('enabled');
  });
});

describe('接入方页写操作映射到管理 API', () => {
  beforeEach(() => {
    setAdminToken(ADMIN_TOKEN);
  });

  it('停用即 PATCH status=disabled，启用即 PATCH status=enabled', async () => {
    await liveCallersActions.setCallerEnabled('caller-alpha', false);
    expect(api.callers.get('caller-alpha')?.status).toBe('disabled');
    await liveCallersActions.setCallerEnabled('caller-beta', true);
    expect(api.callers.get('caller-beta')?.status).toBe('enabled');

    const patches = requestsTo(api, 'PATCH', '/admin/v1/callers/caller-alpha');
    expect(patches[0]?.body).toEqual({ status: 'disabled' });
    expect(requestsTo(api, 'PATCH', '/admin/v1/callers/caller-beta')[0]?.body).toEqual({ status: 'enabled' });
  });

  it('编辑：PATCH 请求体为 camelCase', async () => {
    await liveCallersActions.updateCaller('caller-alpha', {
      displayName: '生产实例-新',
      owner: '平台组',
      modelPatterns: ['ge-assistant-*', 'agy-gemini-hydrogen'],
      rpmLimit: 300,
      maxConcurrency: 20,
      allowedCidrs: ['10.0.0.0/8', '192.0.2.1'],
    });
    expect(requestsTo(api, 'PATCH', '/admin/v1/callers/caller-alpha')[0]?.body).toEqual({
      displayName: '生产实例-新',
      owner: '平台组',
      modelPatterns: ['ge-assistant-*', 'agy-gemini-hydrogen'],
      rpmLimit: 300,
      maxConcurrency: 20,
      allowedCidrs: ['10.0.0.0/8', '192.0.2.1'],
    });
    expect(api.callers.get('caller-alpha')?.rpm_limit).toBe(300);
  });

  it('轮换：为既有接入方签发新 key，明文只在返回值出现一次', async () => {
    const issued = await liveCallersActions.issueKey('caller-alpha', {});
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys')[0]?.body).toEqual({});
    expect(issued.secret).toMatch(/^sk-seat-[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
    expect(issued.prefix).toBe(`sk-seat-${issued.secret.slice(-43, -35)}`);
    expect(issued.expiresAt).toBeNull();
    // 服务端只落元数据：key 列表里找不到明文
    const stored = api.keys.find((k) => k.key_id === issued.keyId);
    expect(stored).toMatchObject({ key_prefix: issued.prefix, status: 'active' });
    expect(JSON.stringify(stored)).not.toContain(issued.secret);
  });

  it('带过期时刻签发：请求体带 camelCase 的 expiresAt', async () => {
    const expiresAt = '2027-06-01T00:00:00.000Z';
    const issued = await liveCallersActions.issueKey('caller-alpha', { expiresAt });
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys')[0]?.body).toEqual({ expiresAt });
    expect(issued.expiresAt).toBe(expiresAt);
  });

  it('吊销：POST revoke，key 变为已吊销', async () => {
    const keyId = api.keys[0]!.key_id;
    await liveCallersActions.revokeKey('caller-alpha', keyId);
    expect(requestsTo(api, 'POST', `/admin/v1/callers/caller-alpha/keys/${keyId}/revoke`)).toHaveLength(1);
    expect(api.keys[0]?.status).toBe('revoked');
  });

  it('重复吊销被服务端拒绝：key_not_found', async () => {
    const keyId = api.keys[2]!.key_id;
    await expect(liveCallersActions.revokeKey('caller-beta', keyId)).rejects.toMatchObject({
      status: 404,
      code: 'key_not_found',
    });
  });
});

describe('创建 caller 并生成 key 主流程', () => {
  beforeEach(() => {
    setAdminToken(ADMIN_TOKEN);
  });

  const INPUT = {
    displayName: '新实例',
    owner: '平台组',
    modelPatterns: ['agy-gemini-*'],
    rpmLimit: 60,
    maxConcurrency: 4,
    allowedCidrs: [] as string[],
  };

  it('先 POST 接入方，再 POST key，返回一次性明文', async () => {
    const issued = await liveCallersActions.createCaller('caller-gamma', INPUT, {});
    const writes = api.requests.filter((r) => r.method === 'POST').map((r) => `${r.method} ${r.path}`);
    expect(writes).toEqual(['POST /admin/v1/callers', 'POST /admin/v1/callers/caller-gamma/keys']);
    expect(requestsTo(api, 'POST', '/admin/v1/callers')[0]?.body).toEqual({ callerId: 'caller-gamma', ...INPUT });
    expect(issued.secret).toMatch(/^sk-seat-/);
    expect(api.callers.get('caller-gamma')?.model_patterns).toEqual(['agy-gemini-*']);
    expect(api.keys.filter((k) => k.caller_id === 'caller-gamma')).toHaveLength(1);
  });

  it('caller_id 重复时创建被拒，且不会继续签发 key', async () => {
    await expect(liveCallersActions.createCaller('caller-alpha', INPUT, {})).rejects.toMatchObject({
      status: 409,
      code: 'caller_conflict',
    });
    expect(requestsTo(api, 'POST', '/admin/v1/callers/caller-alpha/keys')).toHaveLength(0);
  });

  it('字段非法时创建被拒：invalid_caller_input', async () => {
    await expect(liveCallersActions.createCaller('Bad_Id', INPUT, {})).rejects.toMatchObject({
      status: 400,
      code: 'invalid_caller_input',
    });
    expect(api.callers.size).toBe(2);
  });

  it('接入方已创建但签发 key 失败：抛 CallerCreatedKeyFailedError 并带上接入方标识', async () => {
    api.failures.set('POST /admin/v1/callers/caller-gamma/keys', () =>
      jsonResponse(500, errorBody('internal_error', 'internal server error', 'req_keyfail1')),
    );
    const error = await liveCallersActions.createCaller('caller-gamma', INPUT, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CallerCreatedKeyFailedError);
    expect(error).toMatchObject({ callerId: 'caller-gamma' });
    expect((error as CallerCreatedKeyFailedError).cause).toBeInstanceOf(AdminApiError);
    // 服务端状态：接入方在，key 不在
    expect(api.callers.has('caller-gamma')).toBe(true);
    expect(api.keys.filter((k) => k.caller_id === 'caller-gamma')).toHaveLength(0);
  });

  it('签发 key 的过期时刻不在未来时被拒：invalid_key_input', async () => {
    await expect(
      liveCallersActions.issueKey('caller-alpha', { expiresAt: '2020-01-01T00:00:00.000Z' }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_key_input' });
  });
});
