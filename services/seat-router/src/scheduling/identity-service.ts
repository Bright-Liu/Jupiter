import { type Pool, type PoolClient } from 'pg';

import { KEY_COMPONENT_PATTERN, type IdentityState } from '@jupiter/contracts';

import { type AuditContext, type AdminActor } from '../callers/service.js';
import { AppError } from '../errors.js';
import { AuditRepository } from '../audit/audit-repository.js';
import {
  IdentityRepository,
  type PoolIdentityCreateInput,
  type PoolIdentityPatch,
  type PoolIdentityRecord,
} from './identity-repository.js';
import { type IdentityStateEntry, IdentityStateStore } from './identity-state-store.js';
import { PolicyRepository, type SchedulingPolicyRecord } from './policy-repository.js';
import { SchedulingEventRepository } from './scheduling-event-repository.js';
import { type BreakerRestoreInput, type BreakerScope } from './breaker-store.js';

/**
 * 调度身份与策略的领域服务（tasks.md 4.1，Task 10）：编排身份/策略仓库、管理审计与
 * 调度事件双落、以及启停/冻结解冻的 Redis 七态同步。
 *
 * 分层（与既有 admin/routes.ts 约定一致）：HTTP 路由层只做形状校验（422
 * invalid_request_body）；本层做全部语义校验（400 invalid_identity_params /
 * invalid_policy_params / invalid_breaker_scope、404 identity_not_found、409
 * identity_conflict，AppError 显式 statusCode）。
 *
 * 审计口径（platform-operations「管理操作审计」MUST 的双落）：
 * - 每个写操作同时落 admin_audit（AuditRepository.append，caller_id/key_id 置空——调度
 *   身份不属任何接入方）与 scheduling_events（identity_updated / policy_updated）。
 * - before/after 快照只从白名单逐字段挑选（IDENTITY_SNAPSHOT_FIELDS / POLICY_SNAPSHOT_KEYS）；
 *   credential_ref 是引用串（k8s secret 路径），按 breaker-store「只放引用与状态名」的
 *   口径可进快照，凭据正文/token 永不可能进入（不在白名单，且请求体 strict 拒收）。
 *
 * Redis 同步语义（brief 钉死）：
 * - 停用（enabled=false）或冻结（tosFrozen=true）→ setState frozen（pod=null）；
 *   解冻（tosFrozen=false）或启用 → setState reserve（pod=null）。代次在现值之上 +1、
 *   setState 盲写接管（与 state-reconciler forceWriteState 同款，PG 是持久权威）。
 * - 只在 patch 触及 enabled/tosFrozen 时同步：仅改 maxConcurrency 等字段的请求绝不重置
 *   busy/warm_idle 等运行态。
 * - 同步在 PG 事务提交之后执行：PG（行+审计+事件）原子落库是权威，Redis 是可重建运行态；
 *   提交后 Redis 写失败会向调用方抛 500，重启后由 reconciler 按 PG 重建。冻结方向即便
 *   Redis 写失败也不丢（PG 已落 tos_frozen）。
 * - 新建身份按 reconciler 播种规则同步初始化：正常身份播种 reserve、停用/条款冻结身份
 *   落 frozen，让新建身份立即可被调度（不必等服务重启）。
 *
 * 事务边界：身份行、审计行、事件行在同一事务提交（CallerService 同法，业务行与审计行
 * 同生共死）；Redis 写在事务外（无分布式事务，按上面的提交后顺序补偿）。
 *
 * 409 判定采用 PG 23505 唯一冲突（create 单条 INSERT，主键冲突即并发安全的重复信号），
 * 不做先查后插的预检——预检在并发重复创建下有 TOCTOU 窗口，还要多一次往返。
 *
 * 不在此 API 面：cooldown_until / quota_exhausted（FaultHandler 故障处置领地）、
 * hv/authIsolated 人工恢复（brief 未开放），身份物理删除不存在（enabled=false 下线，
 * 与 callers 一期同口径）。
 */

/** 人工恢复可注入的最小熔断面（SchedulingBreakerStore 满足该形状）。 */
export interface BreakerRestorePort {
  restore(scope: BreakerScope, input: BreakerRestoreInput): Promise<boolean>;
}

export interface IdentityServiceDeps {
  pool: Pool;
  identities: IdentityRepository;
  policy: PolicyRepository;
  events: SchedulingEventRepository;
  audit: AuditRepository;
  stateStore: IdentityStateStore;
  breakers: BreakerRestorePort;
}

/** 身份的运行时合并视图：PG 登记记录 + Redis 七态与存活占用数（键不存在时为 null/0）。 */
export interface IdentityRuntimeView {
  record: PoolIdentityRecord;
  state: IdentityState | null;
  pod: string | null;
  inflight: number;
}

/** 审计/事件快照字段白名单：camelCase 领域键，与 callerAuditData 同风格。 */
const IDENTITY_SNAPSHOT_FIELDS = [
  'identityId',
  'channel',
  'projectRef',
  'credentialRef',
  'allowedModels',
  'maxConcurrency',
  'enabled',
  'tosFrozen',
  'notes',
] as const;

/**
 * 策略快照白名单（brief：classification、dispatch 等非敏感键）。策略本身是非敏感配置，
 * 白名单用于让审计只呈现已评审的配置键；新增策略键时在此登记。
 */
const POLICY_SNAPSHOT_KEYS = ['classification', 'dispatch'] as const;

/** 身份快照：只从白名单逐字段挑选，未列入的字段不可能进入审计/事件。 */
function identitySnapshot(record: Partial<PoolIdentityRecord>): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const field of IDENTITY_SNAPSHOT_FIELDS) {
    const value = record[field];
    if (value !== undefined) data[field] = value;
  }
  return data;
}

/** 策略白名单快照：只挑已登记的非敏感键，其余键不进审计/事件。 */
function policySnapshot(policyData: Record<string, unknown> | null): Record<string, unknown> | null {
  if (policyData === null) return null;
  const data: Record<string, unknown> = {};
  for (const key of POLICY_SNAPSHOT_KEYS) {
    if (policyData[key] !== undefined) data[key] = policyData[key];
  }
  return data;
}

function invalidIdentityParams(message: string): AppError {
  return new AppError(message, { code: 'invalid_identity_params', statusCode: 400 });
}

function invalidPolicyParams(message: string): AppError {
  return new AppError(message, { code: 'invalid_policy_params', statusCode: 400 });
}

function identityNotFound(identityId: string): AppError {
  return new AppError(`identity '${identityId}' does not exist`, {
    code: 'identity_not_found',
    statusCode: 404,
  });
}

function identityConflict(identityId: string): AppError {
  return new AppError(`identity_id '${identityId}' already exists`, {
    code: 'identity_conflict',
    statusCode: 409,
  });
}

/** pg 的 23505 = unique_violation。 */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

/** int4 列上界（与 callers 校验同口径）：超界让校验层直接拒绝而不是漏 pg 的 22003。 */
const INT4_MAX = 2147483647;

/** pool_identities.channel 的取值域（库层 CHECK 约束一致）。 */
const IDENTITY_CHANNELS: ReadonlySet<string> = new Set(['channel1', 'channel2']);

function requireNonEmptyString(value: string, field: string): string {
  if (value.length === 0) throw invalidIdentityParams(`${field} must be a non-empty string`);
  return value;
}

function requireMaxConcurrency(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > INT4_MAX) {
    throw invalidIdentityParams(`maxConcurrency must be a positive integer (1..${INT4_MAX})`);
  }
  return value;
}

function requireAllowedModels(value: string[]): string[] {
  if (value.length === 0) throw invalidIdentityParams('allowedModels must contain at least one model');
  for (const entry of value) {
    if (entry.length === 0) throw invalidIdentityParams('allowedModels entries must be non-empty strings');
  }
  if (new Set(value).size !== value.length) {
    throw invalidIdentityParams('allowedModels must not contain duplicates');
  }
  return value;
}

function requireChannel(value: string): 'channel1' | 'channel2' {
  if (!IDENTITY_CHANNELS.has(value)) {
    throw invalidIdentityParams(`channel must be one of: ${[...IDENTITY_CHANNELS].join(', ')}`);
  }
  return value as 'channel1' | 'channel2';
}

function requireIdentityId(value: string): string {
  requireNonEmptyString(value, 'identityId');
  if (!KEY_COMPONENT_PATTERN.test(value)) {
    throw invalidIdentityParams('identityId must match ^[A-Za-z0-9._-]{1,64}$ (Redis key segment)');
  }
  return value;
}

/** create 请求体形状（路由层 zod 解析结果；channel 语义收窄归 requireChannel）。 */
export interface IdentityCreateInput {
  identityId: string;
  channel: string;
  projectRef: string;
  credentialRef: string;
  allowedModels: string[];
  maxConcurrency: number;
  enabled?: boolean;
  tosFrozen?: boolean;
  notes?: string;
}

/** create 语义校验：非法输入抛 400 invalid_identity_params，产出仓库层的收窄类型。 */
function validateCreateInput(input: IdentityCreateInput): PoolIdentityCreateInput {
  return {
    identityId: requireIdentityId(input.identityId),
    channel: requireChannel(input.channel),
    projectRef: requireNonEmptyString(input.projectRef, 'projectRef'),
    credentialRef: requireNonEmptyString(input.credentialRef, 'credentialRef'),
    allowedModels: requireAllowedModels(input.allowedModels),
    maxConcurrency: requireMaxConcurrency(input.maxConcurrency),
    enabled: input.enabled,
    tosFrozen: input.tosFrozen,
    notes: input.notes,
  };
}

/** patch 语义校验：至少一个字段；给出的字段逐个过语义闸。 */
function validatePatchInput(input: IdentityPatchInput): PoolIdentityPatch {
  const patch: PoolIdentityPatch = {};
  let fieldCount = 0;
  if (input.projectRef !== undefined) {
    patch.projectRef = requireNonEmptyString(input.projectRef, 'projectRef');
    fieldCount += 1;
  }
  if (input.credentialRef !== undefined) {
    patch.credentialRef = requireNonEmptyString(input.credentialRef, 'credentialRef');
    fieldCount += 1;
  }
  if (input.allowedModels !== undefined) {
    patch.allowedModels = requireAllowedModels(input.allowedModels);
    fieldCount += 1;
  }
  if (input.maxConcurrency !== undefined) {
    patch.maxConcurrency = requireMaxConcurrency(input.maxConcurrency);
    fieldCount += 1;
  }
  if (input.enabled !== undefined) {
    patch.enabled = input.enabled;
    fieldCount += 1;
  }
  if (input.tosFrozen !== undefined) {
    patch.tosFrozen = input.tosFrozen;
    fieldCount += 1;
  }
  if (input.notes !== undefined) {
    patch.notes = input.notes;
    fieldCount += 1;
  }
  if (fieldCount === 0) {
    throw invalidIdentityParams('patch must contain at least one supported field');
  }
  return patch;
}

/** PATCH 请求体形状（路由层 zod 解析结果，见 scheduling-schemas.ts）。 */
export interface IdentityPatchInput {
  projectRef?: string;
  credentialRef?: string;
  allowedModels?: string[];
  maxConcurrency?: number;
  enabled?: boolean;
  tosFrozen?: boolean;
  notes?: string;
}

/** 事务内使用的仓库集合：全部绑定同一 PoolClient，业务行与审计/事件行同生共死。 */
interface TransactionRepositories {
  identities: IdentityRepository;
  events: SchedulingEventRepository;
  audit: AuditRepository;
}

/** patch 是否触启停/冻结字段；目标态按 reconciler 规则 1 判定（停用或条款冻结 → frozen）。 */
function targetStateAfterPatch(patch: PoolIdentityPatch, after: PoolIdentityRecord): IdentityState | null {
  if (patch.enabled === undefined && patch.tosFrozen === undefined) return null;
  return !after.enabled || after.tosFrozen ? 'frozen' : 'reserve';
}

/** 新建身份的目标态（与 reconciler 播种规则一致：正常 reserve，停用/条款冻结 frozen）。 */
function targetStateAfterCreate(record: PoolIdentityRecord): IdentityState {
  return !record.enabled || record.tosFrozen ? 'frozen' : 'reserve';
}

export class IdentityService {
  private readonly pool: Pool;
  private readonly identities: IdentityRepository;
  private readonly policy: PolicyRepository;
  private readonly events: SchedulingEventRepository;
  private readonly audit: AuditRepository;
  private readonly stateStore: IdentityStateStore;
  private readonly breakers: BreakerRestorePort;

  constructor(deps: IdentityServiceDeps) {
    this.pool = deps.pool;
    this.identities = deps.identities;
    this.policy = deps.policy;
    this.events = deps.events;
    this.audit = deps.audit;
    this.stateStore = deps.stateStore;
    this.breakers = deps.breakers;
  }

  /** 管理查询：身份列表带 Redis 运行态合并（state/pod/inflight）。读操作不入审计。 */
  async listIdentities(): Promise<IdentityRuntimeView[]> {
    const records = await this.identities.list();
    return Promise.all(records.map((record) => this.withRuntime(record)));
  }

  /**
   * 创建身份：唯一性由 PG 主键（23505 → 409 identity_conflict）保证；审计与事件同事务双落；
   * 提交后按播种规则初始化 Redis 七态。
   */
  async createIdentity(actor: AdminActor, input: IdentityCreateInput, context: AuditContext = {}): Promise<IdentityRuntimeView> {
    const validated = validateCreateInput(input);
    const created = await this.inTransaction(async (tx) => {
      let record: PoolIdentityRecord;
      try {
        record = await tx.identities.create(validated);
      } catch (error) {
        if (isUniqueViolation(error)) throw identityConflict(validated.identityId);
        throw error;
      }
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'identity.create',
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        afterData: identitySnapshot(record),
      });
      await tx.events.append({
        identityId: record.identityId,
        kind: 'identity_updated',
        actor: actor.actor,
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        afterState: targetStateAfterCreate(record),
        details: { after: identitySnapshot(record) },
      });
      return record;
    });
    await this.syncState(created.identityId, targetStateAfterCreate(created));
    return this.withRuntime(created);
  }

  /**
   * 部分更新身份（修改/启停/冻结解冻）：404 不存在；审计 before/after 白名单快照；
   * patch 触及 enabled/tosFrozen 时提交后同步 Redis 七态（frozen/reserve，pod=null）。
   */
  async updateIdentity(actor: AdminActor, identityId: string, patch: IdentityPatchInput, context: AuditContext = {}): Promise<IdentityRuntimeView> {
    const validated = validatePatchInput(patch);
    // 运行态先读：事件 beforeState 与提交后代次锚共用这一次读（强制写是权威接管，
    // 读与写之间的代次推进可接受——与 state-reconciler 口径一致）。
    const redisBefore = await this.stateStore.getState(identityId);
    const updated = await this.inTransaction(async (tx) => {
      const before = await tx.identities.findById(identityId);
      if (!before) throw identityNotFound(identityId);
      const record = await tx.identities.update(identityId, validated);
      if (!record) throw identityNotFound(identityId);
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'identity.update',
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        beforeData: identitySnapshot(before),
        afterData: identitySnapshot(record),
      });
      const transition = targetStateAfterPatch(validated, record);
      await tx.events.append({
        identityId,
        kind: 'identity_updated',
        actor: actor.actor,
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        beforeState: transition !== null ? redisBefore?.state : undefined,
        afterState: transition ?? undefined,
        details: { before: identitySnapshot(before), after: identitySnapshot(record) },
      });
      return record;
    });
    const transition = targetStateAfterPatch(validated, updated);
    if (transition !== null) await this.syncState(identityId, transition, redisBefore);
    return this.withRuntime(updated);
  }

  /** 管理查询：global 调度策略；从未写入过返回 null。读操作不入审计。 */
  async getPolicy(): Promise<SchedulingPolicyRecord | null> {
    return this.policy.get();
  }

  /**
   * 更新 global 调度策略：仓库层原子 upsert（version 由库层自增，无应用层读改写窗口，
   * 「version 乐观锁沿用」即沿用该机制）；审计与 policy_updated 事件双落 before/after
   * 白名单快照。policyData 内容本身不深校验（消费方 FaultHandler 对缺键有代码内默认表）。
   */
  async updatePolicy(actor: AdminActor, policyData: Record<string, unknown>, context: AuditContext = {}): Promise<SchedulingPolicyRecord> {
    if (Object.keys(policyData).length === 0) {
      throw invalidPolicyParams('policyData must contain at least one key');
    }
    const before = await this.policy.get();
    const after = await this.policy.put(policyData, actor.actor);
    await this.audit.append({
      actor: actor.actor,
      actorRole: actor.actorRole,
      action: 'policy.update',
      correlationId: context.correlationId,
      sourceIp: context.sourceIp,
      beforeData: policySnapshot(before?.policyData ?? null),
      afterData: policySnapshot(after.policyData),
    });
    await this.events.append({
      kind: 'policy_updated',
      actor: actor.actor,
      correlationId: context.correlationId,
      sourceIp: context.sourceIp,
      details: {
        before: policySnapshot(before?.policyData ?? null),
        after: policySnapshot(after.policyData),
        beforeVersion: before?.version ?? null,
        afterVersion: after.version,
      },
    });
    return after;
  }

  /**
   * 人工恢复熔断（审批位）：语义只管 scope 取值域；恢复动作与 scheduling_events 行由
   * SchedulingBreakerStore.restore 负责（事件 kind=channel_restored），本方法补 admin_audit
   * 行（仅有效恢复——幂等无效恢复与「审计记生效变更」的既有口径一致，重复恢复不出审计行）。
   */
  async restoreBreaker(actor: AdminActor, scope: string, context: AuditContext = {}): Promise<{ scope: BreakerScope; restored: boolean }> {
    if (scope !== 'pool' && scope !== 'channel:channel2') {
      throw new AppError(`unknown breaker scope '${scope}'; restorable scopes are pool, channel:channel2`, {
        code: 'invalid_breaker_scope',
        statusCode: 400,
      });
    }
    const restored = await this.breakers.restore(scope, {
      actor: actor.actor,
      sourceIp: context.sourceIp,
      correlationId: context.correlationId,
    });
    if (restored) {
      await this.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'breaker.restore',
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        afterData: { scope, restored: true },
      });
    }
    return { scope, restored };
  }

  /** 提交后的 Redis 七态同步：pod 清空、代次在现值之上 +1、updatedAtMs 取本次同步时刻。 */
  private async syncState(identityId: string, state: IdentityState, knownBefore?: IdentityStateEntry | null): Promise<void> {
    const existing = knownBefore !== undefined ? knownBefore : await this.stateStore.getState(identityId);
    const entry: IdentityStateEntry = {
      state,
      pod: null,
      generation: (existing?.generation ?? 0) + 1,
      updatedAtMs: Date.now(),
    };
    await this.stateStore.setState(identityId, entry);
  }

  /** PG 记录 + Redis 运行态合并（state 键不存在 → state/pod 为 null，inflight 为 0）。 */
  private async withRuntime(record: PoolIdentityRecord): Promise<IdentityRuntimeView> {
    const [entry, inflight] = await Promise.all([
      this.stateStore.getState(record.identityId),
      this.stateStore.countInflight(record.identityId),
    ]);
    return { record, state: entry?.state ?? null, pod: entry?.pod ?? null, inflight };
  }

  /**
   * 在单个事务里执行一段编排：用事务客户端重建仓库实例，保证业务行与审计/事件行
   * 要么都落库、要么都不落库（CallerService 同法）。
   */
  private async inTransaction<T>(work: (tx: TransactionRepositories) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: TransactionRepositories = {
        identities: new IdentityRepository(client),
        events: new SchedulingEventRepository(client),
        audit: new AuditRepository(client),
      };
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
