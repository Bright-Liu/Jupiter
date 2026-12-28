import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { AuditRepository } from '../audit/audit-repository.js';
import { adminAuth } from '../auth/admin-auth.js';
import { FALLBACK_POLICY_ID_PATTERN, isValidModelPattern } from '../callers/validation.js';
import { AppError } from '../errors.js';
import { type BudgetStore, windowUsageRatio } from '../payg/budget-store.js';
import type { PaygPolicyCreateInput, PaygPolicyPatch, PaygPolicyRecord, PaygPolicyRepository } from '../payg/policy-repository.js';
import type { PaygSettingsPatch, PaygSettingsRecord, PaygSettingsRepository } from '../payg/settings-repository.js';
import { adminPrincipal, auditContext } from './routes.js';
import {
  jsonObjectSchema,
  paygBudgetQuerySchema,
  paygKillSwitchBodySchema,
  paygSettingsPatchBodySchema,
} from './schemas.js';

/**
 * PAYG 管理路由（前缀 /admin/v1/payg，add-payg-fallback-guard 任务 3.3，design §4.4）。
 *
 * 与既有 admin/routes.ts 同一模式：adminAuth(deps,'admin'|'ops') preHandler（ops 只读，
 * 写操作 403 admin_forbidden）、请求体结构守卫（422 invalid_request_body）与凭据字段
 * 拒绝（422 payg_secret_rejected）在本层，语义校验（400 payg_policy_invalid 等）也在
 * 本层——PAYG 没有独立领域服务，本文件即管理语义层，审计 append 由路由直接落库。
 *
 * 红线（design §1.1/§8.1）：凭据真值永远不经管理 API（只经 k8s Secret/部署通道）。
 * 请求体顶层任何疑似凭据字段一律 422 payg_secret_rejected 拒绝，审计 before/after 只装
 * 白名单快照，天然无密钥。
 *
 * 错误码定案（实施裁量，OpenAPI 与测试同口径）：
 * - kill-switch 请求体校验失败用专属 400 invalid_kill_switch_request；
 * - confirmEnable 缺失用 400 invalid_payg_confirm（两码分离，控制台可区分提示）。
 */

/** 五端点共享的依赖面；仓库由装配层传入，本模块不建连接。 */
export interface PaygAdminRouteDeps {
  adminTokens: string[];
  opsTokens: string[];
  /** 可信代理网段（TRUSTED_PROXY_CIDRS）。审计来源 IP 据此解析 X-Forwarded-For。 */
  trustedProxyCidrs: readonly string[];
  settings: PaygSettingsRepository;
  policies: PaygPolicyRepository;
  budget: Pick<BudgetStore, 'getSnapshot' | 'setKill' | 'clearKill' | 'getKill'>;
  audit: AuditRepository;
  /**
   * kill/settings 写后同步 Redis SET/DEL payg:kill 与 PUBLISH payg:config_changed
   * （装配层提供；缺省只写 PG 与 Redis kill 键）。失败只 warn 不回滚：写操作已落库，
   * 各副本靠快照 TTL 兜底收敛。
   */
  notifyConfigChange?: () => Promise<void> | void;
  /** 结构化事件日志（脱敏管道由调用方负责）；缺省时降级路径静默。 */
  logger?: { warn(obj: Record<string, unknown>, msg: string): void };
}

// ---- 错误构造（错误码字面量集中在此，shared/contracts 双向比对按本文件扫描） ----

function invalidRequestBody(): AppError {
  return new AppError('request body must be a JSON object with fields of valid JSON types', {
    code: 'invalid_request_body',
    statusCode: 422,
  });
}

function paygSecretRejected(): AppError {
  return new AppError(
    'request body carries credential-shaped fields; PAYG credentials are only configured via the deployment Secret channel（凭据只经部署 Secret 通道，管理 API 拒收）',
    { code: 'payg_secret_rejected', statusCode: 422 }
  );
}

function invalidPaygConfirm(): AppError {
  return new AppError('enabling PAYG fallback requires confirmEnable: true（打开付费兜底必须二次确认）', {
    code: 'invalid_payg_confirm',
    statusCode: 400,
  });
}

function invalidKillSwitchRequest(): AppError {
  return new AppError('kill switch request requires boolean active and a non-empty reason of at most 200 characters', {
    code: 'invalid_kill_switch_request',
    statusCode: 400,
  });
}

function paygSettingsConflict(): AppError {
  return new AppError('payg settings were modified concurrently; re-read and retry（设置已被并发修改，请重读后重试）', {
    code: 'payg_settings_conflict',
    statusCode: 409,
  });
}

function paygPolicyInvalid(message: string): AppError {
  return new AppError(message, { code: 'payg_policy_invalid', statusCode: 400 });
}

function paygPolicyNotFound(policyId: string): AppError {
  return new AppError(`payg policy '${policyId}' does not exist`, {
    code: 'payg_policy_not_found',
    statusCode: 404,
  });
}

function paygPolicyConflict(policyId: string): AppError {
  return new AppError(`payg policy '${policyId}' already exists`, {
    code: 'payg_policy_conflict',
    statusCode: 409,
  });
}

function invalidPaygBudgetQuery(): AppError {
  return new AppError('invalid budget query; policy_id must match ^pol-[a-z0-9-]{1,60}$ and period must be day or month', {
    code: 'invalid_payg_budget_query',
    statusCode: 400,
  });
}

// ---- 请求体守卫 ----

/** 疑似凭据的顶层键名形态（brief 定稿正则）。只扫顶层：model_map 的内层键是模型名，
 * 合法值可含 gemini 字样（如 gemini-3-pro），递归扫描会误杀合法 policy 配置。 */
const PAYG_SECRET_KEY_PATTERN = /api[_-]?key|sa[_-]?json|gemini|vertex_.*secret/i;

/** 结构守卫 + 凭据键扫描：所有 PAYG 写端点共用。扫描先于 schema，保证密钥字段
 * 拿到专属 422 语义而不是泛化的 invalid_request_body。 */
function parsePaygWriteBody(request: FastifyRequest): Record<string, unknown> {
  const parsed = jsonObjectSchema.safeParse(request.body);
  if (!parsed.success) throw invalidRequestBody();
  for (const key of Object.keys(parsed.data)) {
    if (PAYG_SECRET_KEY_PATTERN.test(key)) throw paygSecretRejected();
  }
  return parsed.data;
}

// ---- DTO（线格式 snake_case，白名单逐字段挑选，与 admin/routes.ts 同法） ----

/**
 * settings 线格式。行缺失 = 从未配置过（design §4.1：DB 无配置按 false），
 * 返回全 false/null + version 0；version 0 只表示「未初始化」，不是可写目标版本。
 */
function settingsDto(record: PaygSettingsRecord | null): Record<string, unknown> {
  if (record === null) {
    return {
      enabled: false,
      kill_switch: false,
      active_policy_id: null,
      version: 0,
      updated_by: null,
      updated_at: null,
    };
  }
  return {
    enabled: record.enabled,
    kill_switch: record.killSwitch,
    active_policy_id: record.activePolicyId,
    version: record.version,
    updated_by: record.updatedBy,
    updated_at: record.updatedAt.toISOString(),
  };
}

/** policy 线格式；model_map 是内部 pattern → Google 模型名的非敏感映射，可整表透出。 */
function policyDto(record: PaygPolicyRecord): Record<string, unknown> {
  return {
    policy_id: record.policyId,
    display_name: record.displayName,
    enabled: record.enabled,
    provider: record.provider,
    allowed_models: record.allowedModels,
    trigger_classes: record.triggerClasses,
    day_token_limit: record.dayTokenLimit,
    month_token_limit: record.monthTokenLimit,
    day_request_limit: record.dayRequestLimit,
    alert_threshold_pct: record.alertThresholdPct,
    model_map: record.modelMap,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
  };
}

/**
 * settings 审计快照（design §4.4 定稿的四字段白名单：enabled/kill_switch/
 * active_policy_id/version）。updated_by/updated_at 属审计行自身的列语义，
 * 不进 before/after；行缺失（未初始化）按全 false + version 0 记账。
 */
function settingsAuditSnapshot(record: PaygSettingsRecord | null): Record<string, unknown> {
  return {
    enabled: record?.enabled ?? false,
    kill_switch: record?.killSwitch ?? false,
    active_policy_id: record?.activePolicyId ?? null,
    version: record?.version ?? 0,
  };
}

// ---- 审计（助手从 admin/routes.ts 导入，单一出处；add-payg-fallback-guard 3.3 定案） ----

/** 写操作审计：actor/角色来自鉴权 preHandler，来源 IP 与关联 ID 按可信代理解析。 */
async function appendPaygAudit(
  deps: PaygAdminRouteDeps,
  request: FastifyRequest,
  action: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): Promise<void> {
  await deps.audit.append({
    ...adminPrincipal(request),
    action,
    beforeData: before,
    afterData: after,
    ...auditContext(request, deps.trustedProxyCidrs),
  });
}

/** 配置失效广播：失败不回滚已落库的写操作，只 warn（各副本靠快照 TTL 兜底收敛）。 */
async function notifyConfigChanged(deps: PaygAdminRouteDeps): Promise<void> {
  if (deps.notifyConfigChange === undefined) return;
  try {
    await deps.notifyConfigChange();
  } catch (error) {
    deps.logger?.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'payg config change notification failed; replicas fall back to snapshot TTL'
    );
  }
}

// ---- settings 写路径（PATCH 与 kill-switch 共用的持久化步骤） ----

/** pg 的 23505 = unique_violation（identity-service 同法）：并发首配置的重复信号。 */
function isPgUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

/**
 * settings 持久化：行存在走 version 条件更新；行缺失（version 0 = 未初始化）走
 * create 引导首配置（settings-repository 头注释的既定流程，否则 API 无法完成首次
 * 配置）。create 撞 23505 = 并发首配置，收敛为 409；条件更新返回 null（版本冲突）
 * 同样 409。调用方保证 patch 至少一个可写字段。
 */
async function persistSettings(
  deps: PaygAdminRouteDeps,
  current: PaygSettingsRecord | null,
  patch: PaygSettingsPatch,
  actor: string
): Promise<PaygSettingsRecord> {
  const updated =
    current !== null
      ? await deps.settings.update(patch, current.version, actor)
      : await deps.settings.create(patch, actor).catch((error: unknown) => {
          if (isPgUniqueViolation(error)) return null;
          throw error;
        });
  if (updated === null) throw paygSettingsConflict();
  return updated;
}

// ---- policy 输入校验（语义层；违规一律 400 payg_policy_invalid） ----

const PAYG_PROVIDERS: ReadonlySet<string> = new Set(['gemini-dev', 'vertex']);
const PAYG_TRIGGER_CLASSES: ReadonlySet<string> = new Set([
  'pool_exhausted',
  'upstream_429',
  'upstream_403',
  'upstream_timeout',
]);
/** trigger_classes 缺省值 = 迁移列默认（design §4.3：upstream_403 条款类熔断默认排除）。 */
const PAYG_DEFAULT_TRIGGER_CLASSES = ['pool_exhausted', 'upstream_429', 'upstream_timeout'];
/** model_map 目标形态：Google 官方模型名（design §3.2，防路径注入）。 */
const GOOGLE_MODEL_NAME_PATTERN = /^[a-z0-9.\-]+$/;
const MAX_SAFE_BUDGET_LIMIT = Number.MAX_SAFE_INTEGER;

function requireNonEmptyString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw paygPolicyInvalid(`${field} must be a non-empty string`);
  }
  if (value.length > max) {
    throw paygPolicyInvalid(`${field} must be at most ${max} characters`);
  }
  return value;
}

/** 非负整数（token/请求数上限）：0 语义=拒绝全部，不用 0 表示无限（design §4.3）。 */
function requireNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_SAFE_BUDGET_LIMIT) {
    throw paygPolicyInvalid(`${field} must be a non-negative integer`);
  }
  return value;
}

/**
 * month/day_request 上限（design §4.3「一期管理 API 拒绝 NULL 强制填预算」）：
 * 缺省（undefined）写入前转成 0（=拒绝全部，宁可拒绝也不开放无上限付费）；
 * 显式 null 拒绝——库层可空列表达的「无限」只能由后续 OpenSpec 变更开放。
 */
function requireBudgetLimit(value: unknown, field: string): number {
  if (value === undefined) return 0;
  if (value === null) {
    throw paygPolicyInvalid(`${field} must not be null; phase 1 requires an explicit budget (0 = deny all)`);
  }
  return requireNonNegativeInt(value, field);
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw paygPolicyInvalid(`${field} must be an array of strings`);
  }
  for (const entry of value) {
    if (typeof entry !== 'string') throw paygPolicyInvalid(`${field} entries must be strings`);
  }
  return value;
}

function requireDeduped(values: string[], field: string): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw paygPolicyInvalid(`duplicate entry '${value}' in ${field}`);
    seen.add(value);
  }
  return values;
}

/** allowed_models：非空数组，元素过 isValidModelPattern（精确名或结尾单 `*` 前缀）。 */
function requireAllowedModels(value: unknown): string[] {
  const entries = requireStringArray(value, 'allowedModels');
  if (entries.length === 0) {
    throw paygPolicyInvalid('allowedModels must be a non-empty array (empty list denies all fallback)');
  }
  for (const pattern of entries) {
    if (!isValidModelPattern(pattern)) {
      throw paygPolicyInvalid(`allowedModels entry must be an exact model name or end with '*', got ${JSON.stringify(pattern)}`);
    }
  }
  return requireDeduped(entries, 'allowedModels');
}

/** trigger_classes：给定值必须是四类触发条件的子集且不含重复；空数组=永不兜底（fail closed）。 */
function requireTriggerClasses(value: unknown): string[] {
  const entries = requireStringArray(value, 'triggerClasses');
  for (const entry of entries) {
    if (!PAYG_TRIGGER_CLASSES.has(entry)) {
      throw paygPolicyInvalid(
        `triggerClasses entries must be one of ${[...PAYG_TRIGGER_CLASSES].join('/')}, got '${entry}'`
      );
    }
  }
  return requireDeduped(entries, 'triggerClasses');
}

/** model_map：对象；键为内部模型 pattern，值为 Google 官方模型名（design §3.2）。 */
function requireModelMap(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw paygPolicyInvalid('modelMap must be an object mapping internal patterns to Google model names');
  }
  const result: Record<string, string> = {};
  for (const [key, mapped] of Object.entries(value)) {
    if (!isValidModelPattern(key)) {
      throw paygPolicyInvalid(`modelMap keys must be an exact model name or end with '*', got '${key}'`);
    }
    if (typeof mapped !== 'string' || !GOOGLE_MODEL_NAME_PATTERN.test(mapped)) {
      throw paygPolicyInvalid(`modelMap['${key}'] must match ^[a-z0-9.-]+$ (Google model name)`);
    }
    result[key] = mapped;
  }
  return result;
}

function requireAlertThresholdPct(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
    throw paygPolicyInvalid('alertThresholdPct must be an integer in [1, 100]');
  }
  return value;
}

/**
 * 校验 POST /admin/v1/payg/policies 请求体并产出仓库 create 输入。
 * 必填：policyId/displayName/provider/allowedModels/dayTokenLimit/alertThresholdPct；
 * 可省：enabled（默认 false）、triggerClasses（默认三非 403 类）、modelMap（默认 {}）、
 * monthTokenLimit/dayRequestLimit（缺省 0 = 拒绝）。
 */
function validatePolicyCreate(body: Record<string, unknown>): PaygPolicyCreateInput {
  const known = [
    'policyId',
    'displayName',
    'enabled',
    'provider',
    'allowedModels',
    'triggerClasses',
    'dayTokenLimit',
    'monthTokenLimit',
    'dayRequestLimit',
    'alertThresholdPct',
    'modelMap',
  ];
  for (const key of Object.keys(body)) {
    if (!known.includes(key)) throw paygPolicyInvalid(`policy input rejected: field '${key}' is not accepted`);
  }
  const policyId = body.policyId;
  if (typeof policyId !== 'string' || !FALLBACK_POLICY_ID_PATTERN.test(policyId)) {
    throw paygPolicyInvalid('policyId must match ^pol-[a-z0-9-]{1,60}$');
  }
  return {
    policyId,
    displayName: requireNonEmptyString(body.displayName, 'displayName', 256),
    enabled: body.enabled === undefined ? false : requireBoolean(body.enabled, 'enabled'),
    provider: requireProvider(body.provider),
    allowedModels: requireAllowedModels(body.allowedModels),
    triggerClasses:
      body.triggerClasses === undefined ? [...PAYG_DEFAULT_TRIGGER_CLASSES] : requireTriggerClasses(body.triggerClasses),
    dayTokenLimit: requireNonNegativeInt(body.dayTokenLimit, 'dayTokenLimit'),
    monthTokenLimit: requireBudgetLimit(body.monthTokenLimit, 'monthTokenLimit'),
    dayRequestLimit: requireBudgetLimit(body.dayRequestLimit, 'dayRequestLimit'),
    alertThresholdPct: requireAlertThresholdPct(body.alertThresholdPct),
    modelMap: body.modelMap === undefined ? {} : requireModelMap(body.modelMap),
  };
}

/**
 * 校验 PATCH /admin/v1/payg/policies/:policyId 请求体（同 POST 规则的部分更新）。
 * policyId 不可改（主键即审计锚点）；空 patch 拒绝。
 */
function validatePolicyPatch(body: Record<string, unknown>): PaygPolicyPatch {
  const patch: PaygPolicyPatch = {};
  let fieldCount = 0;
  for (const key of Object.keys(body)) {
    switch (key) {
      case 'displayName':
        patch.displayName = requireNonEmptyString(body.displayName, 'displayName', 256);
        fieldCount += 1;
        break;
      case 'enabled':
        patch.enabled = requireBoolean(body.enabled, 'enabled');
        fieldCount += 1;
        break;
      case 'provider':
        patch.provider = requireProvider(body.provider);
        fieldCount += 1;
        break;
      case 'allowedModels':
        patch.allowedModels = requireAllowedModels(body.allowedModels);
        fieldCount += 1;
        break;
      case 'triggerClasses':
        patch.triggerClasses = requireTriggerClasses(body.triggerClasses);
        fieldCount += 1;
        break;
      case 'dayTokenLimit':
        patch.dayTokenLimit = requireNonNegativeInt(body.dayTokenLimit, 'dayTokenLimit');
        fieldCount += 1;
        break;
      case 'monthTokenLimit':
        patch.monthTokenLimit = requireBudgetLimit(body.monthTokenLimit, 'monthTokenLimit');
        fieldCount += 1;
        break;
      case 'dayRequestLimit':
        patch.dayRequestLimit = requireBudgetLimit(body.dayRequestLimit, 'dayRequestLimit');
        fieldCount += 1;
        break;
      case 'alertThresholdPct':
        patch.alertThresholdPct = requireAlertThresholdPct(body.alertThresholdPct);
        fieldCount += 1;
        break;
      case 'modelMap':
        patch.modelMap = requireModelMap(body.modelMap);
        fieldCount += 1;
        break;
      case 'policyId':
        throw paygPolicyInvalid('policyId cannot be changed after creation');
      default:
        throw paygPolicyInvalid(`policy input rejected: field '${key}' is not accepted`);
    }
  }
  if (fieldCount === 0) {
    throw paygPolicyInvalid('policy patch must contain at least one supported field');
  }
  return patch;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw paygPolicyInvalid(`${field} must be a boolean`);
  return value;
}

function requireProvider(value: unknown): 'gemini-dev' | 'vertex' {
  if (typeof value !== 'string' || !PAYG_PROVIDERS.has(value)) {
    throw paygPolicyInvalid(`provider must be one of ${[...PAYG_PROVIDERS].join('/')}`);
  }
  return value as 'gemini-dev' | 'vertex';
}

/** policy 审计快照（snake_case 白名单，与线格式同键；绝无凭据字段）。 */
function policyAuditSnapshot(record: PaygPolicyRecord): Record<string, unknown> {
  return {
    policy_id: record.policyId,
    display_name: record.displayName,
    enabled: record.enabled,
    provider: record.provider,
    allowed_models: record.allowedModels,
    trigger_classes: record.triggerClasses,
    day_token_limit: record.dayTokenLimit,
    month_token_limit: record.monthTokenLimit,
    day_request_limit: record.dayRequestLimit,
    alert_threshold_pct: record.alertThresholdPct,
    model_map: record.modelMap,
  };
}

/**
 * 注册 PAYG 管理路由。角色矩阵：读（settings/policies/budget）= ops+admin；
 * 写（PATCH settings、POST/PATCH policies、POST kill-switch）= 仅 admin。
 */
export function registerPaygAdminRoutes(app: FastifyInstance, deps: PaygAdminRouteDeps): void {
  const requireAdmin = adminAuth(deps, 'admin');
  const requireReader = adminAuth(deps, 'ops');

  // ---- 1. 全局设置（design §4.4） ----

  app.get('/admin/v1/payg/settings', { preHandler: requireReader }, async () => {
    // 行缺失=未初始化，判定层按 false；这里原样透出 version 0 视图。
    return settingsDto(await deps.settings.get());
  });

  app.patch('/admin/v1/payg/settings', { preHandler: requireAdmin }, async (request) => {
    const body = parsePaygWriteBody(request);
    const parsed = paygSettingsPatchBodySchema.safeParse(body);
    if (!parsed.success) throw invalidRequestBody();

    const current = await deps.settings.get();
    const currentEnabled = current?.enabled ?? false;
    // false→true 是打开付费流量的总闸，MUST 二次确认（design §4.5：API 侧强校验）。
    if (parsed.data.enabled === true && !currentEnabled && parsed.data.confirmEnable !== true) {
      throw invalidPaygConfirm();
    }
    const before = settingsAuditSnapshot(current);
    const actor = adminPrincipal(request);
    const patch: PaygSettingsPatch = {};
    if (parsed.data.enabled !== undefined) patch.enabled = parsed.data.enabled;
    if (parsed.data.killSwitch !== undefined) patch.killSwitch = parsed.data.killSwitch;
    if (parsed.data.activePolicyId !== undefined) patch.activePolicyId = parsed.data.activePolicyId;
    const updated = await persistSettings(deps, current, patch, actor.actor);
    await appendPaygAudit(deps, request, 'payg_settings_updated', before, settingsAuditSnapshot(updated));
    await notifyConfigChanged(deps);
    return settingsDto(updated);
  });

  // ---- 2. fallback policy 管理（design §4.4；无 DELETE，停用走 PATCH enabled=false） ----

  app.get('/admin/v1/payg/policies', { preHandler: requireReader }, async () => {
    return { policies: (await deps.policies.list()).map(policyDto) };
  });

  app.post('/admin/v1/payg/policies', { preHandler: requireAdmin }, async (request, reply) => {
    const body = parsePaygWriteBody(request);
    const input = validatePolicyCreate(body);
    const actor = adminPrincipal(request);
    const created = await deps.policies.create(input).catch((error: unknown) => {
      // 主键冲突（重复 policy_id）= 409；并发创建同 id 由 pg 23505 收敛为一方成功。
      if (isPgUniqueViolation(error)) throw paygPolicyConflict(input.policyId);
      throw error;
    });
    await appendPaygAudit(deps, request, 'payg_policy_created', null, policyAuditSnapshot(created));
    await notifyConfigChanged(deps);
    void reply.status(201);
    return policyDto(created);
  });

  app.get('/admin/v1/payg/policies/:policyId', { preHandler: requireReader }, async (request) => {
    const { policyId } = request.params as { policyId: string };
    const record = await deps.policies.findByPolicyId(policyId);
    if (!record) throw paygPolicyNotFound(policyId);
    return policyDto(record);
  });

  app.patch('/admin/v1/payg/policies/:policyId', { preHandler: requireAdmin }, async (request) => {
    const { policyId } = request.params as { policyId: string };
    const body = parsePaygWriteBody(request);
    const patch = validatePolicyPatch(body);
    const existing = await deps.policies.findByPolicyId(policyId);
    if (!existing) throw paygPolicyNotFound(policyId);
    const updated = await deps.policies.update(policyId, patch);
    if (!updated) throw paygPolicyNotFound(policyId);
    await appendPaygAudit(deps, request, 'payg_policy_updated', policyAuditSnapshot(existing), policyAuditSnapshot(updated));
    await notifyConfigChanged(deps);
    return policyDto(updated);
  });

  // ---- 3. 预算窗口用量（design §4.4：读 Redis 计数与 PG 策略上限） ----

  app.get('/admin/v1/payg/budget', { preHandler: requireReader }, async (request) => {
    const parsed = paygBudgetQuerySchema.safeParse(request.query);
    if (!parsed.success) throw invalidPaygBudgetQuery();
    const { policy_id: policyId, period } = parsed.data;
    const policy = await deps.policies.findByPolicyId(policyId);
    if (!policy) throw paygPolicyNotFound(policyId);

    const snapshot = await deps.budget.getSnapshot(policyId);
    const window = snapshot[period];
    // 上限从 policy 读：day→dayTokenLimit（NOT NULL）；month→monthTokenLimit（可 null=不限）。
    const tokenLimit = period === 'day' ? policy.dayTokenLimit : policy.monthTokenLimit;
    const requestLimit = period === 'day' ? policy.dayRequestLimit : null;
    return {
      policy_id: policyId,
      period,
      used_tokens: window.usedTokens,
      reserved_tokens: window.reservedTokens,
      requests: window.requests,
      window_key: window.windowKey,
      resets_at: window.resetsAt,
      token_limit: tokenLimit,
      usage_ratio: windowUsageRatio(window.usedTokens + window.reservedTokens, tokenLimit),
      request_limit: requestLimit,
      request_usage_ratio: windowUsageRatio(window.requests, requestLimit),
    };
  });

  // ---- 4. kill switch（design §4.4/§6.4：admin only，Redis 即时 + PG 持久双轨） ----

  app.post('/admin/v1/payg/kill-switch', { preHandler: requireAdmin }, async (request) => {
    const body = parsePaygWriteBody(request);
    const parsed = paygKillSwitchBodySchema.safeParse(body);
    if (!parsed.success) throw invalidKillSwitchRequest();
    const { active, reason } = parsed.data;

    const beforeState = await deps.budget.getKill();
    // 先 Redis 后 PG：Redis kill 键是编排器每请求强读的生效闸（design §6.4）。
    // 若顺序颠倒，settings 写成功而 Redis 失败会出现「PG 说已停、实际没停」的危险态；
    // Redis 先置位后，即便 PG 写冲突返回 409，全停也已即时生效（fail safe），重试补齐持久行。
    if (active) {
      await deps.budget.setKill(reason);
    } else {
      await deps.budget.clearKill();
    }

    const current = await deps.settings.get();
    const before = {
      active: beforeState.active,
      reason: beforeState.reason,
      version: current?.version ?? 0,
    };
    const actor = adminPrincipal(request);
    // persistSettings 已把「条件更新 null」与「并发首配置 23505」统一收敛为 409
    // payg_settings_conflict；其余错误（PG/Redis 故障）原样上抛按 500 处理。
    const updated = await persistSettings(deps, current, { killSwitch: active }, actor.actor);
    await appendPaygAudit(deps, request, 'payg_kill_switch_set', before, {
      active,
      reason,
      version: updated.version,
    });
    await notifyConfigChanged(deps);
    return {
      active,
      reason,
      kill_switch: updated.killSwitch,
      version: updated.version,
    };
  });
}
