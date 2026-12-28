import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { errorHandler } from '@jupiter/admission';

import type { AuditAppendInput, AuditQuery, AuditRecord, AuditRepository } from '../../src/audit/audit-repository.js';
import { registerPaygAdminRoutes, type PaygAdminRouteDeps } from '../../src/admin/payg-routes.js';
import type {
  BudgetSnapshot,
  BudgetStore,
  BudgetWindowSnapshot,
  KillSwitchState,
} from '../../src/payg/budget-store.js';
import type {
  PaygPolicyCreateInput,
  PaygPolicyPatch,
  PaygPolicyRecord,
  PaygPolicyRepository,
} from '../../src/payg/policy-repository.js';
import type {
  PaygSettingsPatch,
  PaygSettingsRecord,
  PaygSettingsRepository,
} from '../../src/payg/settings-repository.js';

/**
 * PAYG 管理路由单测（add-payg-fallback-guard 任务 3.3，design §4.4）。
 *
 * fastify inject + 全内存桩依赖（settings/policies/budget/audit），无需 PG/Redis，
 * `npx vitest run test/unit` 本地可跑。覆盖：角色矩阵、confirmEnable 强校验、凭据字段
 * 422 拒绝、kill reason 必填、policy 校验/404/409、settings 版本冲突、审计白名单快照
 * 无密钥、GET budget 桩快照回放。
 */

const ADMIN_TOKEN = 'admin-payg-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-payg-test-token-0123456789abcdef';
const ADMIN_AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` };
const OPS_AUTH = { authorization: `Bearer ${OPS_TOKEN}` };
const CORRELATION_ID = 'req_payg-unit-test-1';

/** 伪凭据形态值：只用于验证路由层白名单不透传，绝非真实 key。 */
const FAKE_KEY_VALUE = 'AIzaFAKE-DO-NOT-LEAK-0123456789abcdef';

// ---- 内存桩 ----

function makeSettings(overrides: Partial<PaygSettingsRecord> = {}): PaygSettingsRecord {
  return {
    enabled: false,
    killSwitch: false,
    activePolicyId: null,
    version: 1,
    updatedBy: 'seed',
    updatedAt: new Date(0),
    ...overrides,
  };
}

function makePolicy(overrides: Partial<PaygPolicyRecord> = {}): PaygPolicyRecord {
  return {
    policyId: 'pol-unit-1',
    displayName: '单元测试策略',
    enabled: false,
    provider: 'gemini-dev',
    allowedModels: ['gpt-*'],
    triggerClasses: ['pool_exhausted', 'upstream_429', 'upstream_timeout'],
    dayTokenLimit: 1000,
    monthTokenLimit: 5000,
    dayRequestLimit: 100,
    alertThresholdPct: 80,
    modelMap: { 'gpt-*': 'gemini-3-pro' },
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function makeWindow(overrides: Partial<BudgetWindowSnapshot> = {}): BudgetWindowSnapshot {
  return {
    usedTokens: 0,
    reservedTokens: 0,
    requests: 0,
    windowKey: '2026-12-28',
    resetsAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  };
}

class StubSettingsRepository implements Pick<PaygSettingsRepository, 'get' | 'update' | 'create'> {
  row: PaygSettingsRecord | null = null;
  forceConflict = false;
  updateCalls: Array<{ patch: PaygSettingsPatch; expectedVersion: number; updatedBy: string }> = [];
  createCalls: Array<{ initial: PaygSettingsPatch; updatedBy: string }> = [];

  async get(): Promise<PaygSettingsRecord | null> {
    return this.row;
  }

  async update(patch: PaygSettingsPatch, expectedVersion: number, updatedBy: string): Promise<PaygSettingsRecord | null> {
    this.updateCalls.push({ patch, expectedVersion, updatedBy });
    if (this.forceConflict) return null;
    if (this.row === null || this.row.version !== expectedVersion) return null;
    this.row = { ...this.row, ...patch, version: expectedVersion + 1, updatedBy, updatedAt: new Date() };
    return this.row;
  }

  async create(initial: PaygSettingsPatch, updatedBy: string): Promise<PaygSettingsRecord> {
    this.createCalls.push({ initial, updatedBy });
    if (this.row !== null) {
      // 并发首配置撞唯一键：复刻 pg 23505 形态。
      const error = new Error('duplicate key') as Error & { code?: string };
      error.code = '23505';
      throw error;
    }
    this.row = {
      enabled: initial.enabled ?? false,
      killSwitch: initial.killSwitch ?? false,
      activePolicyId: initial.activePolicyId ?? null,
      version: 1,
      updatedBy,
      updatedAt: new Date(),
    };
    return this.row;
  }
}

class StubPolicyRepository implements Pick<PaygPolicyRepository, 'list' | 'findByPolicyId' | 'create' | 'update'> {
  rows: PaygPolicyRecord[] = [];

  async list(): Promise<PaygPolicyRecord[]> {
    return [...this.rows];
  }

  async findByPolicyId(policyId: string): Promise<PaygPolicyRecord | null> {
    return this.rows.find((row) => row.policyId === policyId) ?? null;
  }

  async create(input: PaygPolicyCreateInput): Promise<PaygPolicyRecord> {
    if (this.rows.some((row) => row.policyId === input.policyId)) {
      const error = new Error('duplicate key') as Error & { code?: string };
      error.code = '23505';
      throw error;
    }
    const record: PaygPolicyRecord = { ...input, createdAt: new Date(), updatedAt: new Date() };
    this.rows.push(record);
    return record;
  }

  async update(policyId: string, patch: PaygPolicyPatch): Promise<PaygPolicyRecord | null> {
    const index = this.rows.findIndex((row) => row.policyId === policyId);
    if (index === -1) return null;
    this.rows[index] = { ...this.rows[index], ...patch, updatedAt: new Date() };
    return this.rows[index];
  }
}

class StubBudgetStore implements Pick<BudgetStore, 'getSnapshot' | 'setKill' | 'clearKill' | 'getKill'> {
  kill: KillSwitchState = { active: false, reason: null, setAtMs: null };
  snapshot: BudgetSnapshot = {
    day: makeWindow({ usedTokens: 100, reservedTokens: 20, requests: 3 }),
    month: makeWindow({ usedTokens: 500, reservedTokens: 0, requests: 10, windowKey: '2026-12', resetsAt: '2027-01-01T00:00:00.000Z' }),
  };
  setKillCalls: string[] = [];
  clearKillCalls = 0;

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

class StubAuditRepository implements Pick<AuditRepository, 'append' | 'list'> {
  rows: AuditAppendInput[] = [];

  async append(input: AuditAppendInput): Promise<AuditRecord> {
    this.rows.push(input);
    return {
      auditId: String(this.rows.length),
      actor: input.actor,
      actorRole: input.actorRole,
      action: input.action,
      callerId: null,
      keyId: null,
      correlationId: input.correlationId ?? null,
      sourceIp: input.sourceIp ?? null,
      beforeData: input.beforeData ?? null,
      afterData: input.afterData ?? null,
      createdAt: new Date(),
    };
  }

  async list(_query: AuditQuery): Promise<AuditRecord[]> {
    return [];
  }
}

// ---- 应用装配 ----

interface TestHarness {
  app: FastifyInstance;
  settings: StubSettingsRepository;
  policies: StubPolicyRepository;
  budget: StubBudgetStore;
  audit: StubAuditRepository;
  notifyCalls: number;
  warnLogs: Array<{ obj: Record<string, unknown>; msg: string }>;
}

async function buildHarness(seedPolicy = true, notifyThrows = false): Promise<TestHarness> {
  const settings = new StubSettingsRepository();
  const policies = new StubPolicyRepository();
  const budget = new StubBudgetStore();
  const audit = new StubAuditRepository();
  const state: TestHarness = {
    app: Fastify(),
    settings,
    policies,
    budget,
    audit,
    notifyCalls: 0,
    warnLogs: [],
  };
  if (seedPolicy) policies.rows.push(makePolicy());
  // 缺省播种已初始化的 settings 行（version 1）；「行缺失」用例单独置 null。
  settings.row = makeSettings();

  const deps: PaygAdminRouteDeps = {
    adminTokens: [ADMIN_TOKEN],
    opsTokens: [OPS_TOKEN],
    trustedProxyCidrs: [],
    settings: settings as unknown as PaygSettingsRepository,
    policies: policies as unknown as PaygPolicyRepository,
    budget,
    audit: audit as unknown as AuditRepository,
    notifyConfigChange: () => {
      state.notifyCalls += 1;
      if (notifyThrows) throw new Error('redis publish unavailable');
    },
    logger: {
      warn: (obj, msg) => state.warnLogs.push({ obj, msg }),
    },
  };

  state.app.addHook('onRequest', async (request) => {
    (request as unknown as { correlationId: string }).correlationId = CORRELATION_ID;
  });
  state.app.setErrorHandler(errorHandler);
  registerPaygAdminRoutes(state.app, deps);
  await state.app.ready();
  return state;
}

const VALID_POLICY_CREATE = {
  policyId: 'pol-unit-2',
  displayName: '新策略',
  provider: 'gemini-dev',
  allowedModels: ['kimi-*'],
  dayTokenLimit: 100,
  alertThresholdPct: 50,
};

describe('PAYG 管理 API（inject + 桩依赖）', () => {
  let h: TestHarness;

  const injectJSON = async (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    headers: Record<string, string> = {},
    payload?: unknown
  ) => h.app.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });

  beforeEach(async () => {
    h = await buildHarness();
  });

  describe('角色矩阵', () => {
    it('401：缺失凭证、非 Bearer 与未知 token', async () => {
      for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer wrong-token' }]) {
        const response = await injectJSON('GET', '/admin/v1/payg/settings', headers);
        expect(response.statusCode, JSON.stringify(headers)).toBe(401);
        expect(response.json().error.code).toBe('admin_unauthorized');
      }
    });

    it('ops 可读四个读端点，写端点 403 admin_forbidden 且零审计零副作用', async () => {
      for (const url of [
        '/admin/v1/payg/settings',
        '/admin/v1/payg/policies',
        '/admin/v1/payg/policies/pol-unit-1',
        '/admin/v1/payg/budget?policy_id=pol-unit-1&period=day',
      ]) {
        const read = await injectJSON('GET', url, OPS_AUTH);
        expect(read.statusCode, url).toBe(200);
      }

      for (const [method, url, payload] of [
        ['PATCH', '/admin/v1/payg/settings', { enabled: true, confirmEnable: true }],
        ['POST', '/admin/v1/payg/policies', VALID_POLICY_CREATE],
        ['PATCH', '/admin/v1/payg/policies/pol-unit-1', { displayName: '改名' }],
        ['POST', '/admin/v1/payg/kill-switch', { active: true, reason: '紧急停止' }],
      ] as const) {
        const write = await injectJSON(method, url, OPS_AUTH, payload);
        expect(write.statusCode, `${method} ${url}`).toBe(403);
        expect(write.json().error.code).toBe('admin_forbidden');
      }
      expect(h.audit.rows).toHaveLength(0);
      expect(h.settings.updateCalls).toHaveLength(0);
      expect(h.budget.setKillCalls).toHaveLength(0);
    });
  });

  describe('GET/PATCH /admin/v1/payg/settings', () => {
    it('GET 行缺失返回全 false + version 0（缺行=未初始化，判定层按 false）', async () => {
      h.settings.row = null;
      const response = await injectJSON('GET', '/admin/v1/payg/settings', OPS_AUTH);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        enabled: false,
        kill_switch: false,
        active_policy_id: null,
        version: 0,
        updated_by: null,
        updated_at: null,
      });
    });

    it('PATCH enabled false→true 缺 confirmEnable → 400 invalid_payg_confirm，配置未变且无审计行', async () => {
      const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, { enabled: true });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('invalid_payg_confirm');
      expect(h.settings.row?.enabled).toBe(false);
      expect(h.audit.rows).toHaveLength(0);
      expect(h.notifyCalls).toBe(0);
    });

    it('PATCH 带 confirmEnable:true → 200，version 自增，审计 before/after，notify 一次', async () => {
      const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, {
        enabled: true,
        confirmEnable: true,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().enabled).toBe(true);
      expect(response.json().version).toBe(2);

      expect(h.audit.rows).toHaveLength(1);
      const row = h.audit.rows[0];
      expect(row.action).toBe('payg_settings_updated');
      expect(row.actorRole).toBe('admin');
      expect(row.correlationId).toBe(CORRELATION_ID);
      expect(row.sourceIp).toBe('127.0.0.1');
      expect(row.beforeData).toEqual({
        enabled: false,
        kill_switch: false,
        active_policy_id: null,
        version: 1,
      });
      expect(row.afterData).toEqual({
        enabled: true,
        kill_switch: false,
        active_policy_id: null,
        version: 2,
      });
      expect(h.notifyCalls).toBe(1);
    });

    it('PATCH 行缺失走 create 引导首配置（版本 0 → 创建 version 1）', async () => {
      h.settings.row = null;
      const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, {
        enabled: true,
        confirmEnable: true,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().version).toBe(1);
      expect(h.settings.createCalls).toHaveLength(1);
      expect(h.settings.createCalls[0]?.initial).toEqual({ enabled: true });
      expect(h.settings.updateCalls).toHaveLength(0);
    });

    it('PATCH 版本冲突 → 409 payg_settings_conflict', async () => {
      h.settings.forceConflict = true;
      const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, { enabled: false });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('payg_settings_conflict');
      expect(h.audit.rows).toHaveLength(0);
      expect(h.notifyCalls).toBe(0);
    });

    it('PATCH 空 patch（只有 confirmEnable）→ 422 invalid_request_body', async () => {
      const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, { confirmEnable: true });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('invalid_request_body');
      expect(h.settings.updateCalls).toHaveLength(0);
    });

    it('PATCH enabled 已是 true 时再开无需 confirmEnable（非 false→true 转变）', async () => {
      h.settings.row = makeSettings({ enabled: true });
      const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, { enabled: true });
      expect(response.statusCode).toBe(200);
    });
  });

  describe('凭据字段拒绝（payg_secret_rejected）', () => {
    it('settings 请求体顶层带 gemini_api_key / saJson → 422 payg_secret_rejected', async () => {
      for (const key of ['gemini_api_key', 'saJson', 'vertex_secret_json', 'apiKey']) {
        const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, {
          enabled: false,
          [key]: FAKE_KEY_VALUE,
        });
        expect(response.statusCode, key).toBe(422);
        expect(response.json().error.code, key).toBe('payg_secret_rejected');
        expect(response.json().error.message).toContain('Secret');
      }
      expect(h.settings.updateCalls).toHaveLength(0);
      expect(h.audit.rows).toHaveLength(0);
    });

    it('policies 与 kill-switch 请求体带凭据形态字段同样 422', async () => {
      const policy = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, {
        ...VALID_POLICY_CREATE,
        geminiApiKey: FAKE_KEY_VALUE,
      });
      expect(policy.statusCode).toBe(422);
      expect(policy.json().error.code).toBe('payg_secret_rejected');

      const kill = await injectJSON('POST', '/admin/v1/payg/kill-switch', ADMIN_AUTH, {
        active: true,
        reason: 'x',
        sa_json: '{}',
      });
      expect(kill.statusCode).toBe(422);
      expect(kill.json().error.code).toBe('payg_secret_rejected');
      expect(h.budget.setKillCalls).toHaveLength(0);
    });
  });

  describe('policy 管理', () => {
    it('POST 合法 → 201，缺省 monthTokenLimit/dayRequestLimit 写 0（强制填预算：缺省=拒绝），审计 after', async () => {
      const response = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, VALID_POLICY_CREATE);
      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.policy_id).toBe('pol-unit-2');
      expect(body.trigger_classes).toEqual(['pool_exhausted', 'upstream_429', 'upstream_timeout']);
      expect(body.model_map).toEqual({});

      expect(h.audit.rows).toHaveLength(1);
      expect(h.audit.rows[0]?.action).toBe('payg_policy_created');
      expect(h.audit.rows[0]?.beforeData).toBeNull();
      expect(h.audit.rows[0]?.afterData).toMatchObject({ policy_id: 'pol-unit-2' });
    });

    it('POST 显式 triggerClasses 与 modelMap 合法值通过', async () => {
      const response = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, {
        ...VALID_POLICY_CREATE,
        triggerClasses: ['pool_exhausted', 'upstream_429', 'upstream_403', 'upstream_timeout'],
        modelMap: { 'kimi-*': 'gemini-3-flash' },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json().trigger_classes).toEqual([
        'pool_exhausted',
        'upstream_429',
        'upstream_403',
        'upstream_timeout',
      ]);
    });

    it('POST 非法输入 → 400 payg_policy_invalid', async () => {
      for (const payload of [
        { ...VALID_POLICY_CREATE, policyId: 'bad-id' },
        { ...VALID_POLICY_CREATE, provider: 'new-api' },
        { ...VALID_POLICY_CREATE, allowedModels: [] },
        { ...VALID_POLICY_CREATE, allowedModels: ['a*b'] },
        { ...VALID_POLICY_CREATE, triggerClasses: ['upstream_500'] },
        { ...VALID_POLICY_CREATE, triggerClasses: ['pool_exhausted', 'pool_exhausted'] },
        { ...VALID_POLICY_CREATE, monthTokenLimit: null },
        { ...VALID_POLICY_CREATE, dayTokenLimit: -1 },
        { ...VALID_POLICY_CREATE, alertThresholdPct: 0 },
        { ...VALID_POLICY_CREATE, alertThresholdPct: 101 },
        { ...VALID_POLICY_CREATE, displayName: '' },
        { ...VALID_POLICY_CREATE, modelMap: { 'kimi-*': 'Bad_Model_Name' } },
        { ...VALID_POLICY_CREATE, unknownField: 1 },
      ]) {
        const response = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, payload);
        expect(response.statusCode, JSON.stringify(payload)).toBe(400);
        expect(response.json().error.code, JSON.stringify(payload)).toBe('payg_policy_invalid');
      }
      expect(h.policies.rows).toHaveLength(1);
    });

    it('POST 重复 policy_id → 409 payg_policy_conflict', async () => {
      const response = await injectJSON('POST', '/admin/v1/payg/policies', ADMIN_AUTH, {
        ...VALID_POLICY_CREATE,
        policyId: 'pol-unit-1',
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('payg_policy_conflict');
    });

    it('GET 未知 policy → 404 payg_policy_not_found（详情与 PATCH 同码）', async () => {
      const got = await injectJSON('GET', '/admin/v1/payg/policies/pol-nobody', ADMIN_AUTH);
      expect(got.statusCode).toBe(404);
      expect(got.json().error.code).toBe('payg_policy_not_found');

      const patched = await injectJSON('PATCH', '/admin/v1/payg/policies/pol-nobody', ADMIN_AUTH, {
        displayName: 'x',
      });
      expect(patched.statusCode).toBe(404);
      expect(patched.json().error.code).toBe('payg_policy_not_found');
    });

    it('PATCH 部分更新 → 200 + 审计 before/after；policyId 键与空 patch → 400', async () => {
      const response = await injectJSON('PATCH', '/admin/v1/payg/policies/pol-unit-1', ADMIN_AUTH, {
        enabled: true,
        dayTokenLimit: 200,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().enabled).toBe(true);
      expect(response.json().day_token_limit).toBe(200);

      expect(h.audit.rows).toHaveLength(1);
      expect(h.audit.rows[0]?.action).toBe('payg_policy_updated');
      expect(h.audit.rows[0]?.beforeData).toMatchObject({ policy_id: 'pol-unit-1', enabled: false });
      expect(h.audit.rows[0]?.afterData).toMatchObject({ policy_id: 'pol-unit-1', enabled: true });

      for (const payload of [{ policyId: 'pol-unit-2' }, {}]) {
        const bad = await injectJSON('PATCH', '/admin/v1/payg/policies/pol-unit-1', ADMIN_AUTH, payload);
        expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
        expect(bad.json().error.code, JSON.stringify(payload)).toBe('payg_policy_invalid');
      }
    });
  });

  describe('GET /admin/v1/payg/budget', () => {
    it('day 窗口返回桩快照 + token 上限与用量比 + 请求上限与用量比', async () => {
      const response = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=pol-unit-1&period=day', OPS_AUTH);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        policy_id: 'pol-unit-1',
        period: 'day',
        used_tokens: 100,
        reserved_tokens: 20,
        requests: 3,
        window_key: '2026-12-28',
        resets_at: '2026-12-29T00:00:00.000Z',
        token_limit: 1000,
        usage_ratio: 0.12,
        request_limit: 100,
        request_usage_ratio: 0.03,
      });
    });

    it('month 窗口 token_limit 取 monthTokenLimit，request_limit 为 null', async () => {
      const response = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=pol-unit-1&period=month', OPS_AUTH);
      expect(response.statusCode).toBe(200);
      expect(response.json().token_limit).toBe(5000);
      expect(response.json().request_limit).toBeNull();
      expect(response.json().usage_ratio).toBe(0.1);
      expect(response.json().request_usage_ratio).toBeNull();
    });

    it('query 非法 → 400 invalid_payg_budget_query；policy 不存在 → 404 payg_policy_not_found', async () => {
      const badQuery = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=nope&period=day', OPS_AUTH);
      expect(badQuery.statusCode).toBe(400);
      expect(badQuery.json().error.code).toBe('invalid_payg_budget_query');

      const badPeriod = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=pol-unit-1&period=week', OPS_AUTH);
      expect(badPeriod.statusCode).toBe(400);
      expect(badPeriod.json().error.code).toBe('invalid_payg_budget_query');

      const missing = await injectJSON('GET', '/admin/v1/payg/budget?policy_id=pol-nobody&period=day', OPS_AUTH);
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error.code).toBe('payg_policy_not_found');
    });
  });

  describe('POST /admin/v1/payg/kill-switch', () => {
    it('reason 缺失或空白 → 400 invalid_kill_switch_request，不写 Redis/PG/审计', async () => {
      for (const payload of [{ active: true }, { active: true, reason: '' }, { active: true, reason: '   ' }, { reason: 'x' }]) {
        const response = await injectJSON('POST', '/admin/v1/payg/kill-switch', ADMIN_AUTH, payload);
        expect(response.statusCode, JSON.stringify(payload)).toBe(400);
        expect(response.json().error.code, JSON.stringify(payload)).toBe('invalid_kill_switch_request');
      }
      expect(h.budget.setKillCalls).toHaveLength(0);
      expect(h.budget.clearKillCalls).toBe(0);
      expect(h.settings.updateCalls).toHaveLength(0);
      expect(h.audit.rows).toHaveLength(0);
    });

    it('active=true → setKill(reason) + settings 持久行 + 审计 before/after + notify', async () => {
      const response = await injectJSON('POST', '/admin/v1/payg/kill-switch', ADMIN_AUTH, {
        active: true,
        reason: '预算异常，人工全停',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().active).toBe(true);
      expect(response.json().kill_switch).toBe(true);

      expect(h.budget.setKillCalls).toEqual(['预算异常，人工全停']);
      expect(h.settings.updateCalls[0]?.patch).toEqual({ killSwitch: true });
      expect(h.settings.updateCalls[0]?.expectedVersion).toBe(1);

      expect(h.audit.rows).toHaveLength(1);
      const row = h.audit.rows[0];
      expect(row.action).toBe('payg_kill_switch_set');
      expect(row.beforeData).toEqual({ active: false, reason: null, version: 1 });
      expect(row.afterData).toEqual({ active: true, reason: '预算异常，人工全停', version: 2 });
      expect(h.notifyCalls).toBe(1);
    });

    it('active=false → clearKill + 持久行 killSwitch=false（解除幂等）', async () => {
      h.budget.kill = { active: true, reason: '旧原因', setAtMs: 1 };
      h.settings.row = makeSettings({ killSwitch: true, version: 3 });

      const response = await injectJSON('POST', '/admin/v1/payg/kill-switch', ADMIN_AUTH, {
        active: false,
        reason: '恢复',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().kill_switch).toBe(false);
      expect(h.budget.clearKillCalls).toBe(1);
      expect(h.settings.updateCalls[0]?.patch).toEqual({ killSwitch: false });
      expect(h.audit.rows[0]?.beforeData).toEqual({ active: true, reason: '旧原因', version: 3 });
    });

    it('settings 持久行冲突 → 409 payg_settings_conflict（Redis kill 已置位，fail safe）', async () => {
      h.settings.forceConflict = true;
      const response = await injectJSON('POST', '/admin/v1/payg/kill-switch', ADMIN_AUTH, {
        active: true,
        reason: '紧急',
      });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('payg_settings_conflict');
      // Redis 侧已生效（先 Redis 后 PG 的 fail safe 顺序）。
      expect(h.budget.setKillCalls).toEqual(['紧急']);
    });

    it('notifyConfigChange 抛错不影响响应与审计（warn 降级）', async () => {
      const failing = await buildHarness(true, true);
      const response = await failing.app.inject({
        method: 'PATCH',
        url: '/admin/v1/payg/settings',
        headers: ADMIN_AUTH,
        payload: { enabled: false },
      });
      expect(response.statusCode).toBe(200);
      expect(failing.notifyCalls).toBe(1);
      expect(failing.audit.rows).toHaveLength(1);
      expect(failing.warnLogs).toHaveLength(1);
      expect(failing.warnLogs[0]?.msg).toContain('payg config change notification failed');
      await failing.app.close();
    });
  });

  describe('审计白名单快照（无密钥）', () => {
    it('行内混入的伪 AIza 值不进审计 before/after 与响应（路由白名单逐字段挑选）', async () => {
      // 桩仓库返回带多余凭据形态属性的行：真实场景等价于「行被外部污染」，
      // 路由层 settingsDto/policyAuditSnapshot 白名单必须把未登记字段挡在审计与响应之外。
      h.settings.row = { ...makeSettings({ enabled: true }), geminiApiKey: FAKE_KEY_VALUE } as PaygSettingsRecord;

      const response = await injectJSON('PATCH', '/admin/v1/payg/settings', ADMIN_AUTH, { enabled: false });
      expect(response.statusCode).toBe(200);
      const serialized = JSON.stringify({ body: response.json(), audit: h.audit.rows });
      expect(serialized).not.toContain('AIzaFAKE');
      expect(serialized).not.toContain('geminiApiKey');

      const row = h.audit.rows[0];
      expect(Object.keys(row.beforeData ?? {}).sort()).toEqual(
        ['active_policy_id', 'enabled', 'kill_switch', 'version'].sort()
      );
    });
  });
});
