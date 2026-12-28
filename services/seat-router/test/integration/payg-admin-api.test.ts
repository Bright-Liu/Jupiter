import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { type Client, type Pool } from 'pg';

import { AuditRepository, type AuditAppendInput, type AuditQuery, type AuditRecord } from '../../src/audit/audit-repository.js';
import { registerPaygAdminRoutes, type PaygAdminRouteDeps } from '../../src/admin/payg-routes.js';
import { buildApp } from '../../src/app.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import type { BudgetSnapshot, BudgetStore, KillSwitchState } from '../../src/payg/budget-store.js';
import { PaygPolicyRepository } from '../../src/payg/policy-repository.js';
import { PaygSettingsRepository } from '../../src/payg/settings-repository.js';
import { createAdminClient, dropSeatControlSchema, integrationDatabaseUrl } from './support.js';

/**
 * PAYG 管理 API 集成测试（add-payg-fallback-guard 任务 3.3/3.7，真 PostgreSQL）。
 *
 * 照 admin-api.test.ts 模式：真库迁移 + 真仓库 roundtrip；budget 依赖是 Redis 侧的
 * BudgetStore 切面，本文件用内存桩替身（Redis 原子性与跨副本语义由
 * payg-budget-dual-replica.test.ts 与 budget-store 单测覆盖），本文件的验收点是
 * PG roundtrip、审计行可查与 admin_audit 触发器禁改删不受影响。
 * 需要真实 PG：DATABASE_URL 未设置时 fail-fast（integrationDatabaseUrl）。
 */

const ADMIN_TOKEN = 'admin-payg-it-token-0123456789abcdef';
const OPS_TOKEN = 'ops-payg-it-token-0123456789abcdef';
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` };
const OPS_AUTH = { authorization: `Bearer ${OPS_TOKEN}` };

/** BudgetStore 的内存替身：只记录调用并回放固定快照（PG 面才是本文件的被测对象）。 */
class StubBudget implements Pick<BudgetStore, 'getSnapshot' | 'setKill' | 'clearKill' | 'getKill'> {
  kill: KillSwitchState = { active: false, reason: null, setAtMs: null };
  setKillCalls: string[] = [];
  clearKillCalls = 0;
  snapshot: BudgetSnapshot = {
    day: { usedTokens: 10, reservedTokens: 2, requests: 1, windowKey: '2026-12-28', resetsAt: '2026-12-29T00:00:00.000Z' },
    month: { usedTokens: 20, reservedTokens: 0, requests: 2, windowKey: '2026-12', resetsAt: '2027-01-01T00:00:00.000Z' },
  };

  async getSnapshot(): Promise<BudgetSnapshot> {
    return this.snapshot;
  }

  async setKill(reason: string): Promise<void> {
    this.setKillCalls.push(reason);
    this.kill = { active: true, reason, setAtMs: 1 };
  }

  async clearKill(): Promise<void> {
    this.clearKillCalls += 1;
    this.kill = { active: false, reason: null, setAtMs: null };
  }

  async getKill(): Promise<KillSwitchState> {
    return this.kill;
  }
}

const VALID_POLICY = {
  policyId: 'pol-it-1',
  displayName: '集成测试策略',
  provider: 'gemini-dev',
  allowedModels: ['gpt-*'],
  triggerClasses: ['pool_exhausted', 'upstream_429'],
  dayTokenLimit: 5000,
  monthTokenLimit: 100000,
  dayRequestLimit: 50,
  alertThresholdPct: 80,
  modelMap: { 'gpt-*': 'gemini-3-pro' },
};

describe('payg admin API（真 PG）', () => {
  let admin: Client;
  let pool: Pool;
  let app: FastifyInstance;
  let audit: AuditRepository;
  let budget: StubBudget;

  const injectJSON = async (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown
  ) => app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });

  beforeAll(async () => {
    admin = await createAdminClient(integrationDatabaseUrl());
    await dropSeatControlSchema(admin);
    const databaseUrl = integrationDatabaseUrl();
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    audit = new AuditRepository(pool);
    budget = new StubBudget();
    app = buildApp();
    const deps: PaygAdminRouteDeps = {
      adminTokens: [ADMIN_TOKEN],
      opsTokens: [OPS_TOKEN],
      trustedProxyCidrs: ['127.0.0.1/32'],
      settings: new PaygSettingsRepository(pool),
      policies: new PaygPolicyRepository(pool),
      budget,
      audit,
    };
    registerPaygAdminRoutes(app, deps);
    await app.ready();
  });

  beforeEach(async () => {
    await admin.query('TRUNCATE seat_control.payg_settings, seat_control.payg_fallback_policies');
    await admin.query('TRUNCATE seat_control.admin_audit');
  });

  afterAll(async () => {
    // beforeAll 在 DATABASE_URL 缺失时 fail-fast，此时夹具未创建；按可空收尾避免二次报错。
    await app?.close();
    if (pool) await closeDb(pool);
    if (admin) await admin.end();
  });

  it('角色矩阵：无 token 401，ops 可读写分离（读 200 / 写 403 admin_forbidden）', async () => {
    const noAuth = await injectJSON('GET', '/admin/v1/payg/settings');
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json().error.code).toBe('admin_unauthorized');

    const opsRead = await injectJSON('GET', '/admin/v1/payg/settings', OPS_AUTH);
    expect(opsRead.statusCode).toBe(200);

    const opsWrite = await injectJSON('POST', '/admin/v1/payg/kill-switch', OPS_AUTH, { active: true, reason: 'x' });
    expect(opsWrite.statusCode).toBe(403);
    expect(opsWrite.json().error.code).toBe('admin_forbidden');
    expect(budget.setKillCalls).toHaveLength(0);
  });

  it('settings roundtrip：缺行 version 0 → PATCH 引导首配置 → 持久可读', async () => {
    const before = await injectJSON('GET', '/admin/v1/payg/settings', ADMIN_AUTH);
    expect(before.statusCode).toBe(200);
    expect(before.json()).toEqual({
      enabled: false,
      kill_switch: false,
      active_policy_id: null,
      version: 0,
      updated_by: null,
      updated_at: null,
    });

    const enabled = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, {
      enabled: true,
      confirmEnable: true,
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().enabled).toBe(true);
    expect(enabled.json().version).toBe(1);
    expect(enabled.json().updated_by).toContain('admin:');

    const reread = await injectJSON('GET', '/admin/v1/payg/settings', OPS_AUTH);
    expect(reread.json().enabled).toBe(true);
    expect(reread.json().version).toBe(1);
    expect(reread.json().updated_at).not.toBeNull();

    // 连续写推进 version（条件更新自增），登记 activePolicyId。
    const registered = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, {
      activePolicyId: 'pol-it-1',
    });
    expect(registered.statusCode).toBe(200);
    expect(registered.json().version).toBe(2);
    expect(registered.json().active_policy_id).toBe('pol-it-1');
  });

  it('confirmEnable 强校验：缺行时 enabled true 缺确认 → 400 且不落任何行', async () => {
    const rejected = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, { enabled: true });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe('invalid_payg_confirm');

    const rows = await admin.query("SELECT count(*)::int AS n FROM seat_control.payg_settings");
    expect(rows.rows[0]?.n).toBe(0);
    expect(await audit.list({ action: 'payg_settings_updated', limit: 10 })).toHaveLength(0);
  });

  it('policy roundtrip：POST 201 → list/detail 可查 → PATCH 停用 → 重复 409 → 未知 404', async () => {
    const created = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, VALID_POLICY);
    expect(created.statusCode).toBe(201);
    expect(created.json().policy_id).toBe('pol-it-1');
    expect(created.json().day_token_limit).toBe(5000);
    expect(created.json().model_map).toEqual({ 'gpt-*': 'gemini-3-pro' });

    const list = await injectJSON('GET', '/admin/v1/payg/policies', OPS_AUTH);
    expect(list.statusCode).toBe(200);
    expect(list.json().policies).toHaveLength(1);

    const detail = await injectJSON('GET', '/admin/v1/payg/policies/pol-it-1', OPS_AUTH);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().trigger_classes).toEqual(['pool_exhausted', 'upstream_429']);

    const disabled = await injectJSON('PATCH', '/admin/v1/payg/policies/pol-it-1', ADMIN_AUTH, { enabled: false });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().enabled).toBe(false);

    const duplicate = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, VALID_POLICY);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('payg_policy_conflict');

    const missing = await injectJSON('GET', '/admin/v1/payg/policies/pol-nobody', ADMIN_AUTH);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('payg_policy_not_found');

    const invalid = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, {
      ...VALID_POLICY,
      policyId: 'pol-it-2',
      allowedModels: [],
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('payg_policy_invalid');
  });

  it('kill-switch：真库持久行 + Redis 桩调用 + 审计行 action=payg_kill_switch_set 可查', async () => {
    const response = await injectJSON('POST', '/admin/v1/payg/kill-switch', ADMIN_AUTH, {
      active: true,
      reason: '预算异常人工全停',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().kill_switch).toBe(true);
    expect(budget.setKillCalls).toEqual(['预算异常人工全停']);

    const settingsRow = await admin.query(
      'SELECT kill_switch, version, updated_by FROM seat_control.payg_settings WHERE config_key = \'global\''
    );
    expect(settingsRow.rows[0]?.kill_switch).toBe(true);
    expect(Number(settingsRow.rows[0]?.version)).toBe(1);
    expect(String(settingsRow.rows[0]?.updated_by)).toContain('admin:');

    const events = await audit.list({ action: 'payg_kill_switch_set', limit: 10 });
    expect(events).toHaveLength(1);
    expect(events[0]?.actorRole).toBe('admin');
    expect(events[0]?.correlationId).toBe(response.headers['x-request-id']);
    expect(events[0]?.sourceIp).toBe('127.0.0.1');
    expect(events[0]?.beforeData).toMatchObject({ active: false, version: 0 });
    expect(events[0]?.afterData).toMatchObject({ active: true, reason: '预算异常人工全停', version: 1 });

    const release = await injectJSON('POST', '/admin/v1/payg/kill-switch', ADMIN_AUTH, { active: false, reason: '恢复' });
    expect(release.statusCode).toBe(200);
    expect(budget.clearKillCalls).toBe(1);
    const releasedRow = await admin.query('SELECT kill_switch FROM seat_control.payg_settings WHERE config_key = \'global\'');
    expect(releasedRow.rows[0]?.kill_switch).toBe(false);
  });

  it('budget：query 校验 400、policy 不存在 404、存在时回放快照与上限', async () => {
    const badQuery = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=nope&period=day', OPS_AUTH);
    expect(badQuery.statusCode).toBe(400);
    expect(badQuery.json().error.code).toBe('invalid_payg_budget_query');

    const missing = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=pol-it-1&period=day', OPS_AUTH);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('payg_policy_not_found');

    await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, VALID_POLICY);
    const ok = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=pol-it-1&period=day', OPS_AUTH);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      policy_id: 'pol-it-1',
      period: 'day',
      used_tokens: 10,
      reserved_tokens: 2,
      requests: 1,
      token_limit: 5000,
      request_limit: 50,
    });
  });

  it('凭据字段拒绝：请求体带 geminiApiKey → 422 payg_secret_rejected，零副作用', async () => {
    const response = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, {
      ...VALID_POLICY,
      policyId: 'pol-it-3',
      geminiApiKey: 'AIzaFAKE-not-a-real-key',
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe('payg_secret_rejected');
    const rows = await admin.query("SELECT count(*)::int AS n FROM seat_control.payg_fallback_policies");
    expect(rows.rows[0]?.n).toBe(0);
  });

  it('admin_audit 触发器禁改删不受影响：UPDATE/DELETE 一律抛错（只追加不变量）', async () => {
    await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, { enabled: true, confirmEnable: true });
    expect(await audit.list({ action: 'payg_settings_updated', limit: 10 })).toHaveLength(1);

    await expect(admin.query("UPDATE seat_control.admin_audit SET action = 'tampered'")).rejects.toThrow();
    await expect(admin.query('DELETE FROM seat_control.admin_audit')).rejects.toThrow();
  });
});
