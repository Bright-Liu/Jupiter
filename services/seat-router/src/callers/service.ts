import { type Pool, type PoolClient } from 'pg';
import { type QueryRunner } from '../db/client.js';
import { AppError } from '../errors.js';
import { AuditRepository } from '../audit/audit-repository.js';
import {
  CallerRepository,
  type CallerPatch,
  type CallerRecord,
} from './caller-repository.js';
import { ApiKeyRepository, type ApiKeyRecord, type ApiKeyStatus } from './key-repository.js';
import { createApiKeyMaterial } from './api-keys.js';
import { validateCallerInput } from './validation.js';

/**
 * 接入方与 APIKey 领域服务：编排 Task 2 的三个 repository，并把每次变更写入管理审计。
 *
 * 边界（specs/caller-access）：
 * - 只做领域编排。HTTP 路由、admin/ops 角色强制与来源 IP 匹配属于后续任务；actor 与角色由调用方传入并如实落审计。
 * - 不提供任何物理删除。停用走 updateCaller 的 status 字段，key 只有 active → revoked 的单向吊销。
 * - 密钥明文只在 createKey 的返回值中出现一次；数据库与审计永远只保存哈希与展示前缀。
 *
 * 交接约束（platform-operations spec「管理操作审计」MUST，Task 4 验收点）：
 * 每条审计行必须含来源 IP 与关联 ID。四个变更方法的 AuditContext 由调用方透传给 audit.append，
 * Task 4 的管理路由必须从请求上下文解析并带入 sourceIp（可信代理解析后的真实来源）与 correlationId；
 * 不传时这两列落 NULL，直通映射会造成端到端违反该 MUST。
 */

/** 管理操作者身份。role 取值 admin/ops 由调用方声明，本服务不强制（角色强制是管理 API 层的职责）。 */
export type AdminRole = 'admin' | 'ops';

export interface AdminActor {
  actor: string;
  actorRole: AdminRole;
}

/** 变更方法的审计维度上下文：来源 IP 与关联 ID，由管理 API 从请求上下文带入。 */
export interface AuditContext {
  sourceIp?: string;
  correlationId?: string;
}

/** createKey 的一次性响应：secret 在此之后再也无法获取。 */
export interface CreatedApiKey {
  keyId: string;
  callerId: string;
  secret: string;
  keyPrefix: string;
  status: ApiKeyStatus;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface CallerServiceDeps {
  pool: Pool;
  callers: CallerRepository;
  keys: ApiKeyRepository;
  audit: AuditRepository;
}

/**
 * 审计快照字段白名单。快照只从这里逐字段挑选，任何未列入的字段
 * （secret、hash、keyHash、authorization、__proto__ 等）都不可能进入 before/after。
 * PAYG 兜底三字段只是布尔/字符串/字符串数组的非敏感授权配置，入快照供审计追溯。
 */
const CALLER_AUDIT_FIELDS = [
  'callerId',
  'displayName',
  'owner',
  'status',
  'rpmLimit',
  'maxConcurrency',
  'allowedCidrs',
  'fallbackEnabled',
  'allowedFallbackFamilies',
  'fallbackPolicyId',
] as const;
const API_KEY_AUDIT_FIELDS = ['keyId', 'callerId', 'keyPrefix', 'status', 'expiresAt', 'revokedAt'] as const;

/** caller 变更的审计快照；modelPatterns 只在授权列表发生变化的动作里传入。 */
export function callerAuditData(
  record: Partial<CallerRecord>,
  modelPatterns?: readonly string[]
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const field of CALLER_AUDIT_FIELDS) {
    const value = record[field];
    if (value !== undefined) data[field] = value;
  }
  if (modelPatterns !== undefined) data.modelPatterns = [...modelPatterns];
  return data;
}

/** key 元数据的审计快照。刻意不含 keyHash、明文或任何 Authorization 信息。 */
export function apiKeyAuditData(record: Partial<ApiKeyRecord>): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const field of API_KEY_AUDIT_FIELDS) {
    const value = record[field];
    if (value !== undefined) data[field] = value;
  }
  return data;
}

/** 事务内使用的仓库集合：全部绑定到同一个 PoolClient，业务行与审计行同生共死。 */
interface TransactionRepositories {
  /** 事务执行器本体，供 replaceModelPatterns 等需要显式传递事务的方法使用。 */
  runner: QueryRunner;
  callers: CallerRepository;
  keys: ApiKeyRepository;
  audit: AuditRepository;
}

function assertActor(actor: AdminActor): void {
  if (typeof actor?.actor !== 'string' || actor.actor.length === 0) {
    throw new Error('caller service requires a non-empty actor identity');
  }
  if (actor.actorRole !== 'admin' && actor.actorRole !== 'ops') {
    throw new Error('caller service requires actorRole to be admin or ops');
  }
}

/** pg 的 23505 = unique_violation。 */
function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}

function invalidCallerInput(message: string): AppError {
  return new AppError(message, { code: 'invalid_caller_input', statusCode: 400 });
}

function invalidKeyInput(message: string): AppError {
  return new AppError(message, { code: 'invalid_key_input', statusCode: 400 });
}

function callerConflict(callerId: string): AppError {
  return new AppError(`caller_id '${callerId}' already exists`, { code: 'caller_conflict', statusCode: 409 });
}

function callerNotFound(callerId: string): AppError {
  return new AppError(`caller '${callerId}' does not exist`, { code: 'caller_not_found', statusCode: 404 });
}

function keyNotFound(callerId: string, keyId: string): AppError {
  return new AppError(`no active key '${keyId}' for caller '${callerId}'`, { code: 'key_not_found', statusCode: 404 });
}

function validateExpiry(expiresAt?: Date): Date | null {
  if (expiresAt === undefined) return null;
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) {
    throw invalidKeyInput('expiresAt must be a Date');
  }
  if (expiresAt.getTime() <= Date.now()) {
    throw invalidKeyInput('expiresAt must be in the future');
  }
  return expiresAt;
}

/** 管理详情视图：接入方记录 + 模型授权列表。 */
export interface CallerDetail extends CallerRecord {
  modelPatterns: string[];
}

export class CallerService {
  private readonly pool: Pool;
  private readonly callers: CallerRepository;
  private readonly keys: ApiKeyRepository;
  private readonly audit: AuditRepository;

  constructor(deps: CallerServiceDeps) {
    this.pool = deps.pool;
    this.callers = deps.callers;
    this.keys = deps.keys;
    this.audit = deps.audit;
  }

  /** 管理查询：接入方详情，含模型授权列表。读操作不入审计。 */
  async getCaller(callerId: string): Promise<CallerDetail | null> {
    const record = await this.callers.findById(callerId);
    if (!record) return null;
    const patterns = await this.callers.listModelPatterns(callerId);
    return { ...record, modelPatterns: patterns.map((pattern) => pattern.pattern) };
  }

  /** 管理查询：接入方列表（不含模型授权，详情接口才携带）。 */
  async listCallers(): Promise<CallerRecord[]> {
    return this.callers.list();
  }

  /**
   * 在单个事务里执行一段编排：用事务客户端重建仓库实例，保证
   * 业务行与审计行要么都落库、要么都不落库（密钥创建、吊销等关键路径）。
   */
  private async inTransaction<T>(work: (tx: TransactionRepositories) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: TransactionRepositories = {
        runner: client,
        callers: new CallerRepository(client),
        keys: new ApiKeyRepository(client),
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

  /** 创建接入方（含初始模型授权）。重复 caller_id → 409 caller_conflict。 */
  async createCaller(actor: AdminActor, input: unknown, context: AuditContext = {}): Promise<CallerRecord> {
    assertActor(actor);
    const validated = validateCallerInput(input);
    return this.inTransaction(async (tx) => {
      let created: CallerRecord;
      try {
        created = await tx.callers.create({
          callerId: validated.callerId,
          displayName: validated.displayName,
          owner: validated.owner,
          status: validated.status,
          rpmLimit: validated.rpmLimit,
          maxConcurrency: validated.maxConcurrency,
          allowedCidrs: validated.allowedCidrs,
          // 兜底授权缺省即 false/[]/null：默认零付费流量红线（design §4.1）。
          fallbackEnabled: validated.fallbackEnabled,
          allowedFallbackFamilies: validated.allowedFallbackFamilies,
          fallbackPolicyId: validated.fallbackPolicyId,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw callerConflict(validated.callerId);
        throw error;
      }
      const patterns = await tx.callers.replaceModelPatterns(validated.callerId, validated.modelPatterns, tx.runner);
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'caller.create',
        callerId: validated.callerId,
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        afterData: callerAuditData(created, patterns.map((row) => row.pattern)),
      });
      return created;
    });
  }

  /**
   * 部分更新接入方（含停用/启用与模型授权替换）。
   * 限额与授权变化的审计 before/after 同时包含旧值与新值。
   */
  async updateCaller(actor: AdminActor, callerId: string, patch: unknown, context: AuditContext = {}): Promise<CallerRecord> {
    assertActor(actor);
    const validated = validateCallerInput(patch, 'update');
    return this.inTransaction(async (tx) => {
      const before = await tx.callers.findById(callerId);
      if (!before) throw callerNotFound(callerId);

      let patternsChanged = false;
      let beforePatterns: string[] | undefined;
      let afterPatterns: string[] | undefined;
      if (validated.modelPatterns !== undefined) {
        patternsChanged = true;
        beforePatterns = (await tx.callers.listModelPatterns(callerId)).map((row) => row.pattern);
        const replaced = await tx.callers.replaceModelPatterns(callerId, validated.modelPatterns, tx.runner);
        afterPatterns = replaced.map((row) => row.pattern);
      }

      const callerFields: CallerPatch = {};
      if (validated.displayName !== undefined) callerFields.displayName = validated.displayName;
      if (validated.owner !== undefined) callerFields.owner = validated.owner;
      if (validated.status !== undefined) callerFields.status = validated.status;
      if (validated.rpmLimit !== undefined) callerFields.rpmLimit = validated.rpmLimit;
      if (validated.maxConcurrency !== undefined) callerFields.maxConcurrency = validated.maxConcurrency;
      if (validated.allowedCidrs !== undefined) callerFields.allowedCidrs = validated.allowedCidrs;
      // fallbackPolicyId 为 null 表示显式清空绑定，必须区分「未携带」（undefined）。
      if (validated.fallbackEnabled !== undefined) callerFields.fallbackEnabled = validated.fallbackEnabled;
      if (validated.allowedFallbackFamilies !== undefined) callerFields.allowedFallbackFamilies = validated.allowedFallbackFamilies;
      if (validated.fallbackPolicyId !== undefined) callerFields.fallbackPolicyId = validated.fallbackPolicyId;

      let after = before;
      if (Object.keys(callerFields).length > 0) {
        const updated = await tx.callers.update(callerId, callerFields);
        if (!updated) throw callerNotFound(callerId);
        after = updated;
      }

      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'caller.update',
        callerId,
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        beforeData: callerAuditData(before, patternsChanged ? beforePatterns : undefined),
        afterData: callerAuditData(after, patternsChanged ? afterPatterns : undefined),
      });
      return after;
    });
  }

  /**
   * 为接入方创建一把新 key：生成明文材料后只把 hash/prefix 写库，
   * 一次性明文随本次返回值交付，之后不可再取。
   */
  async createKey(actor: AdminActor, callerId: string, expiresAt?: Date, context: AuditContext = {}): Promise<CreatedApiKey> {
    assertActor(actor);
    const expiry = validateExpiry(expiresAt);
    return this.inTransaction(async (tx) => {
      const caller = await tx.callers.findById(callerId);
      if (!caller) throw callerNotFound(callerId);
      const material = createApiKeyMaterial();
      const record = await tx.keys.create({
        keyId: material.keyId,
        callerId,
        keyPrefix: material.prefix,
        keyHash: material.hash,
        expiresAt: expiry,
      });
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'key.create',
        callerId,
        keyId: record.keyId,
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        afterData: apiKeyAuditData(record),
      });
      return {
        keyId: record.keyId,
        callerId: record.callerId,
        secret: material.secret,
        keyPrefix: material.prefix,
        status: record.status,
        expiresAt: record.expiresAt,
        createdAt: record.createdAt,
      };
    });
  }

  /**
   * 吊销 key。仓库层同时匹配 keyId 与 callerId 且只迁移 active → revoked，
   * 因此跨接入方、重复吊销与未知 key 都走同一个 404 key_not_found。
   */
  async revokeKey(actor: AdminActor, callerId: string, keyId: string, context: AuditContext = {}): Promise<ApiKeyRecord> {
    assertActor(actor);
    return this.inTransaction(async (tx) => {
      const revoked = await tx.keys.revoke(keyId, callerId);
      if (!revoked) throw keyNotFound(callerId, keyId);
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'key.revoke',
        callerId,
        keyId: revoked.keyId,
        correlationId: context.correlationId,
        sourceIp: context.sourceIp,
        beforeData: apiKeyAuditData({ ...revoked, status: 'active', revokedAt: null }),
        afterData: apiKeyAuditData(revoked),
      });
      return revoked;
    });
  }

  /**
   * key 元数据直通列表：包含已吊销与已过期的行（行不删除），
   * expiresAt 由鉴权层（Task 5）在请求期判断，列表消费方也能据此过滤展示。
   * 返回记录含 keyHash，管理 API DTO 不得透出（Task 4）。
   */
  async listKeys(callerId: string): Promise<ApiKeyRecord[]> {
    return this.keys.listByCaller(callerId);
  }
}
