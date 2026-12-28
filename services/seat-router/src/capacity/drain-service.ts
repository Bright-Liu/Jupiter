import { type Pool, type PoolClient } from 'pg';

import { type AdminActor, type AuditContext } from '../callers/service.js';
import { AuditRepository } from '../audit/audit-repository.js';
import { type QueryRunner } from '../db/client.js';
import { AppError } from '../errors.js';
import {
  CapacityDrainRepository,
  type CapacityDrainCreateInput,
  type CapacityDrainRecord,
  type DrainScope,
} from './capacity-drain-repository.js';
import { CapacityEventRepository } from './capacity-event-repository.js';
import { type StickyCapacitySource } from './capacity-snapshot-service.js';
import { IdentityRepository, type PoolIdentityRecord } from '../scheduling/identity-repository.js';
import { type IdentityStateEntry, IdentityStateStore } from '../scheduling/identity-state-store.js';
import { SchedulingEventRepository } from '../scheduling/scheduling-event-repository.js';

/**
 * 安全排空域服务（add-capacity-control brief Task 5 / design D4 / tasks.md 3.1-3.3）。
 *
 * 两种排空，一套语义：
 * - 身份排空（scope='identity'）：资格判定 canExitNow = 无在途回合 && 无未过期粘滞 &&
 *   !tosFrozen && 非认证隔离态（裁定：state=frozen 或 enabled=false 均算认证隔离态，
 *   不可排空退出）。可立即退出 → 同事务完成任务并下线身份（enabled=false）；否则任务
 *   停在 status='draining' 等待，身份由 Task 6 的 DrainExclusionSelector 包装器挡新会话，
 *   GET 时经 evaluateIdentityDrain 惰性求值收尾。
 * - Pod 排空（scope='pod'）：deadline=now+timeoutMs，podId 只做格式校验
 *   （^[-a-z0-9.]{1,64}$，管理面输入，非客户端可控键组件，不进任何 Redis 键）。
 *   pending = state.pod===podId 且 (inflight>0 或 sticky>0 或 state busy) 的身份；
 *   全空 → completed；超过 deadline 仍有 pending → timeout，只落 drain_timeout 事件与
 *   审计（告警=事件+audit），绝不强杀——本服务不管理进程，也不迁移活跃会话。
 *
 * 事务模式（镜像 IdentityService.inTransaction）：事务客户端重建仓库（drains/identities/
 * events/audit），业务行+审计行+事件行同生共死；Redis setState frozen 在 PG 事务提交之后
 * 执行（盲写 generation+1、pod=null、state='frozen'，与 IdentityService.syncState 同款；
 * 代次锚用事务前的 getState 现值，读与写之间的代次推进可接受——与 IdentityService 口径
 * 一致，PG 是持久权威）。写口径裁定：updatedAtMs 用注入时钟 nowMs（可测性），语义不变。
 *
 * 事务内仓库集合的注入缝（txFactory，与 IdentityService 的唯一差异）：IdentityService
 * 在 inTransaction 里硬编码重建仓库、不做编排级单测；本服务的资格分支与「同事务收尾」
 * 顺序是单测对象，故提供可选 txFactory——缺省（生产）在事务客户端上重建真实仓库，单测
 * 注入假仓库集合（与构造依赖共享内存态），生产路径零差异。
 *
 * 依赖面裁定（brief 逐字的两处澄清）：
 * - identities 取 Pick<'findById'|'update'|'list'>：brief 只列 findById/update，但
 *   evaluatePodDrain 的 pending 枚举需要 PG 身份清单（与 CapacitySnapshotService 同一
 *   「清单枚举权威」口径），IdentityRepository 本身满足该超集面。
 * - events/schedulingEvents/audit 为 brief 声明的装配面：事件与审计的写入一律走事务
 *   客户端重建的实例（同生共死纪律），注入的 schedulingEvents/audit/events 句柄保留作
 *   装配对称位（读侧扩展时复用），事务路径不经过它们。
 *
 * 惰性求值的操作者归属：evaluateIdentityDrain / evaluatePodDrain 的收尾无 HTTP 操作者
 * （brief 签名无 actor 参数），审计 actor 取 drain.requestedBy（原请求者）、actorRole=
 * DRAIN_SYSTEM_ACTOR_ROLE('system') 标记系统自动收尾。
 *
 * 审计口径（brief：不含秘密）：details/afterData 只放 identityId/podId、inflight/sticky
 * 计数、前后状态（drain status 与身份 enabled 前后值）与任务固有属性（timeoutMs/
 * deadlineAtMs）；credentialRef 等凭据引用一律不进排空审计与事件。
 *
 * 一致性口径：资格判定依赖 Redis 读（非事务源）+ PG 记录（事务内读），读与写之间存在
 * 毫秒级窗口——与 IdentityService 强制写同口径（PG 是权威，竞态下的最坏结果是排空任务
 * 多等一轮惰性求值）；重复终结由 CapacityDrainRepository.finish 的 status='draining'
 * WHERE 守卫挡住（并发下仅一方生效），其余写路径只在 finish 成功后继续。
 */

/** 身份资格的四项判定结果（brief 逐字字段）。 */
export interface DrainEligibility {
  /** 有在途回合（存活并发租约 > 0）。 */
  hasInflight: boolean;
  /** 有未过期粘滞绑定（StickyCapacitySource 的 SCAN 口径计数 > 0）。 */
  hasUnexpiredSticky: boolean;
  /** PG tosFrozen=true（条款冻结）。 */
  tosFrozen: boolean;
  /** 认证隔离态：Redis state=frozen 或 PG enabled=false（裁定：均不可排空退出）。 */
  authIsolated: boolean;
}

/** DrainEligibility 加上综合判定位 canExitNow。 */
export type DrainEligibilityResult = DrainEligibility & { canExitNow: boolean };

/**
 * 纯函数资格判定（brief 逐字签名）：canExitNow = 无在途回合 && 无未过期粘滞 && !tosFrozen
 * && 非认证隔离态。state=null（无 Redis 键）不算 frozen；stickyBindingCount 由调用方从
 * StickyCapacitySource.bindingsByIdentity()（SCAN 口径，只数未过期键）取值。
 */
export function evaluateDrainEligibility(
  record: PoolIdentityRecord,
  state: IdentityStateEntry | null,
  inflight: number,
  stickyBindingCount: number
): DrainEligibilityResult {
  const hasInflight = inflight > 0;
  const hasUnexpiredSticky = stickyBindingCount > 0;
  const tosFrozen = record.tosFrozen;
  const authIsolated = state?.state === 'frozen' || !record.enabled;
  return {
    hasInflight,
    hasUnexpiredSticky,
    tosFrozen,
    authIsolated,
    canExitNow: !hasInflight && !hasUnexpiredSticky && !tosFrozen && !authIsolated,
  };
}

/** Pod 排空的未完成身份条目（tasks.md 3.2「超时未完成清单」的行粒度）。 */
export interface DrainPendingIdentity {
  identityId: string;
  inflight: number;
  stickyCount: number;
}

/** 事务内使用的仓库集合：全部绑定同一事务客户端，业务行与审计/事件行同生共死。 */
export interface DrainTxRepositories {
  drains: Pick<CapacityDrainRepository, 'create' | 'finish' | 'findActiveByTarget' | 'cancel'>;
  identities: Pick<IdentityRepository, 'findById' | 'update'>;
  events: Pick<SchedulingEventRepository, 'append'>;
  audit: Pick<AuditRepository, 'append'>;
}

/** 生产缺省的事务仓库集合：在事务客户端上重建真实仓库（IdentityService.inTransaction 同法）。 */
function defaultTxRepositories(runner: QueryRunner): DrainTxRepositories {
  return {
    drains: new CapacityDrainRepository(runner),
    identities: new IdentityRepository(runner),
    events: new SchedulingEventRepository(runner),
    audit: new AuditRepository(runner),
  };
}

export interface CapacityDrainServiceDeps {
  pool: Pool;
  /** capacity_drains 的读面（findById/list）；写（create/finish）走事务内重建实例。 */
  drains: CapacityDrainRepository;
  /**
   * PG 身份库存的最小面：findById/update（brief 逐字）+ list（pending 枚举所需，
   * 见头注释依赖面裁定）。
   */
  identities: Pick<IdentityRepository, 'findById' | 'update' | 'list'>;
  /** Redis 身份状态的最小面：getState/countInflight 为读，setState 只在提交后写 frozen。 */
  store: Pick<IdentityStateStore, 'getState' | 'countInflight' | 'setState'>;
  /** 粘滞绑定的 SCAN 口径读面（identityId → 未过期绑定数）。 */
  sticky: StickyCapacitySource;
  /** 容量事件只读面（brief 装配面；排空域当前只追加不回读，见头注释）。 */
  events: CapacityEventRepository;
  /** scheduling_events 追加面（brief 装配面；事务内写入走重建实例）。 */
  schedulingEvents: Pick<SchedulingEventRepository, 'append'>;
  /** admin_audit 追加面（brief 装配面；事务内写入走重建实例）。 */
  audit: Pick<AuditRepository, 'append'>;
  /** 事务仓库集合工厂（测试缝）；缺省在事务客户端上重建真实仓库。 */
  txFactory?: (runner: QueryRunner) => DrainTxRepositories;
  /** 基准时钟；缺省 Date.now。显式注入以固定测试时间（updatedAtMs/finishedAt/deadline 共用）。 */
  nowMs?: () => number;
}

/** podId 的格式约束（brief 逐字）：管理面输入，非客户端可控键组件；不进任何 Redis 键。 */
const POD_ID_PATTERN = /^[-a-z0-9.]{1,64}$/;

/** 惰性收尾（无 HTTP 操作者）的审计角色标记。 */
const DRAIN_SYSTEM_ACTOR_ROLE = 'system';

/** 审计动作（request/evaluate 的收尾与超时共用一个动作，details 区分 outcome）。 */
const DRAIN_AUDIT_ACTION = 'capacity.drain';

/**
 * drain_conflict 的错误体扩展（spec：409 错误响应 SHALL 携带活跃任务标识）。
 * 统一错误处理器只渲染 message/type/code/request_id，路由层读取本扩展把
 * active_drain_id 补进 409 响应体（capacity-routes.ts 的 withDrainConflictBody）。
 */
export interface DrainConflictExtras {
  scope: DrainScope;
  targetId: string;
  /** 活跃任务 id；partial unique index 兜底路径下对手事务未提交时不可见，落 null。 */
  activeDrainId: number | null;
}

/** 挂载 drain_conflict 扩展的 AppError 形态（路由层据此识别）。 */
export type DrainConflictError = AppError & { drainConflict: DrainConflictExtras };

/**
 * 活跃去重冲突（409 drain_conflict，管理面带外码，不进 ERROR_CODE_CATALOG）：
 * 同 (scope, target_id) 已有 draining 任务。reason 含 scope/target 与活跃任务 id。
 */
export function drainConflict(scope: DrainScope, targetId: string, activeDrainId: number | null): DrainConflictError {
  const error = new AppError(
    `${scope} drain for target '${targetId}' conflicts with an active draining task` +
      (activeDrainId !== null ? ` (active_drain_id=${activeDrainId})` : ' (concurrent submission in flight)'),
    { code: 'drain_conflict', statusCode: 409 }
  ) as DrainConflictError;
  error.drainConflict = { scope, targetId, activeDrainId };
  return error;
}

/**
 * 终态不可取消的冲突（409 drain_conflict）：completed/timeout 是已定格的历史事实
 * （completed 已下线身份并写 Redis frozen，撤销属身份管理 API 的显式操作），cancel
 * 不做隐式回滚。
 */
export function drainNotCancellable(status: 'completed' | 'timeout', drainId: number): AppError {
  return new AppError(`drain ${drainId} is already finished (status='${status}') and cannot be cancelled`, {
    code: 'drain_conflict',
    statusCode: 409,
  });
}

/** pg 唯一冲突（23505）且命中活跃排空 partial unique index（迁移 20261228000001）。 */
function isDrainActiveTargetUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const constraint = (error as { constraint?: unknown } | null)?.constraint;
  return code === '23505' && constraint === 'capacity_drains_active_target_uidx';
}

/**
 * create 的活跃去重兜底：预检命中直接抛冲突；create 撞 partial unique index（并发双提交
 * 预检均未命中的交错）时在事务回调内转成同一个 drain_conflict——外层 inTransaction 的
 * catch 执行 ROLLBACK（pg 出错事务必须回滚后才能复用连接）。对手事务未提交时重查不可见，
 * activeDrainId 落 null（reason 已说明 concurrent submission in flight）。
 */
async function createDrainDeduped(
  tx: Pick<DrainTxRepositories, 'drains'>,
  input: CapacityDrainCreateInput
): Promise<CapacityDrainRecord> {
  try {
    return await tx.drains.create(input);
  } catch (error) {
    if (!isDrainActiveTargetUniqueViolation(error)) throw error;
    const active = await tx.drains.findActiveByTarget(input.scope, input.targetId);
    throw drainConflict(input.scope, input.targetId, active?.drainId ?? null);
  }
}

function invalidCapacityParams(message: string): AppError {
  return new AppError(message, { code: 'invalid_capacity_params', statusCode: 400 });
}

function identityNotFound(identityId: string): AppError {
  return new AppError(`identity '${identityId}' does not exist`, {
    code: 'identity_not_found',
    statusCode: 404,
  });
}

function drainNotFound(drainId: number): AppError {
  return new AppError(`drain ${drainId} does not exist`, { code: 'drain_not_found', statusCode: 404 });
}

function requireNonEmpty(value: string, field: string): string {
  if (value.length === 0) throw invalidCapacityParams(`${field} must be a non-empty string`);
  return value;
}

function requirePodId(value: string): string {
  requireNonEmpty(value, 'podId');
  if (!POD_ID_PATTERN.test(value)) {
    throw invalidCapacityParams('podId must match ^[-a-z0-9.]{1,64}$');
  }
  return value;
}

function requireTimeoutMs(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw invalidCapacityParams('timeoutMs must be a positive integer (milliseconds)');
  }
  return value;
}

/** 惰性求值的事务产出：原样（条件未满足）/ 并发落败（他方已终结）/ 完成收尾。 */
type IdentityDrainOutcome =
  | { kind: 'unchanged' }
  | { kind: 'lost-race' }
  | { kind: 'finished'; record: CapacityDrainRecord };

export class CapacityDrainService {
  private readonly pool: Pool;
  private readonly drains: CapacityDrainRepository;
  private readonly identities: CapacityDrainServiceDeps['identities'];
  private readonly store: CapacityDrainServiceDeps['store'];
  private readonly sticky: StickyCapacitySource;
  private readonly schedulingEvents: CapacityDrainServiceDeps['schedulingEvents'];
  private readonly audit: CapacityDrainServiceDeps['audit'];
  private readonly txFactory: (runner: QueryRunner) => DrainTxRepositories;
  private readonly nowMs: () => number;

  constructor(deps: CapacityDrainServiceDeps) {
    this.pool = deps.pool;
    this.drains = deps.drains;
    this.identities = deps.identities;
    this.store = deps.store;
    this.sticky = deps.sticky;
    this.schedulingEvents = deps.schedulingEvents;
    this.audit = deps.audit;
    this.txFactory = deps.txFactory ?? defaultTxRepositories;
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  /**
   * 提交身份排空任务。404 identity_not_found；可立即退出 → 同事务：drains.create +
   * finish(completed) + identities.update(enabled=false) + 审计 + drain_requested/
   * drain_finished 两事件，提交后 Redis setState frozen；否则任务停在 draining 等待
   * （只落任务行 + 审计 + drain_requested 事件）。
   */
  async requestIdentityDrain(
    actor: AdminActor,
    input: { identityId: string; reason: string },
    ctx: AuditContext
  ): Promise<CapacityDrainRecord> {
    const identityId = requireNonEmpty(input.identityId, 'identityId');
    const reason = requireNonEmpty(input.reason, 'reason');
    const nowMs = this.nowMs();

    // Redis 读在事务外（非事务源）；state 同时作为提交后代次锚（与 IdentityService.updateIdentity
    // 复用 redisBefore 同口径），sticky 计数一次 SCAN 全池取回。
    const [state, inflight, bindings] = await Promise.all([
      this.store.getState(identityId),
      this.store.countInflight(identityId, nowMs),
      this.sticky.bindingsByIdentity(),
    ]);
    const stickyCount = bindings.get(identityId) ?? 0;

    const record = await this.inTransaction(async (tx) => {
      const existing = await tx.identities.findById(identityId);
      if (!existing) throw identityNotFound(identityId);
      // 活跃去重预检（complete-capacity-runtime tasks 2.3，design D3.1）：同 target 已有
      // draining 任务时 409，不新建行、不写审计/事件。索引兜底见 createDrainDeduped。
      const activeDrain = await tx.drains.findActiveByTarget('identity', identityId);
      if (activeDrain) throw drainConflict('identity', identityId, activeDrain.drainId);
      const eligibility = evaluateDrainEligibility(existing, state, inflight, stickyCount);

      const created = await createDrainDeduped(tx, {
        scope: 'identity',
        targetId: identityId,
        reason,
        requestedBy: actor.actor,
        deadlineAt: null,
      });

      if (!eligibility.canExitNow) {
        await tx.audit.append({
          actor: actor.actor,
          actorRole: actor.actorRole,
          action: DRAIN_AUDIT_ACTION,
          correlationId: ctx.correlationId,
          sourceIp: ctx.sourceIp,
          afterData: {
            drainId: created.drainId,
            scope: 'identity',
            identityId,
            status: created.status,
            inflight,
            stickyCount,
          },
        });
        await tx.events.append({
          identityId,
          kind: 'drain_requested',
          reason,
          actor: actor.actor,
          correlationId: ctx.correlationId,
          sourceIp: ctx.sourceIp,
          afterState: 'draining',
          details: { drainId: created.drainId, scope: 'identity', targetId: identityId, inflight, stickyCount },
        });
        return created;
      }

      // 可立即退出：create + finish 同事务（finish 的 status='draining' WHERE 在同一事务内
      // 必然命中），身份行随之下线；任一步失败整体回滚。
      const finished = await tx.drains.finish(created.drainId, 'completed', new Date(nowMs));
      if (!finished) throw new Error('identity drain row lost within the same transaction');
      const updated = await tx.identities.update(identityId, { enabled: false });
      if (!updated) throw identityNotFound(identityId);
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: DRAIN_AUDIT_ACTION,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        afterData: {
          drainId: created.drainId,
          scope: 'identity',
          identityId,
          status: 'completed',
          inflight,
          stickyCount,
          enabledBefore: existing.enabled,
          enabledAfter: updated.enabled,
        },
      });
      await tx.events.append({
        identityId,
        kind: 'drain_requested',
        reason,
        actor: actor.actor,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        afterState: 'draining',
        details: { drainId: created.drainId, scope: 'identity', targetId: identityId, inflight, stickyCount },
      });
      await tx.events.append({
        identityId,
        kind: 'drain_finished',
        reason,
        actor: actor.actor,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        beforeState: 'draining',
        afterState: 'completed',
        details: { drainId: created.drainId, scope: 'identity', targetId: identityId, inflight, stickyCount },
      });
      return finished;
    });

    // 提交后 Redis frozen（pod 清空、代次 +1）：仅立即退出路径发生。
    if (record.status === 'completed') {
      await this.syncFrozen(identityId, state);
    }
    return record;
  }

  /**
   * 身份排空的惰性求值（GET 时逐条触发）：任务不存在 → 404 drain_not_found；scope 不符 →
   * 400；已终结 → 原样返回；仍 draining → 重算资格，可退出才同事务收尾（completed +
   * identities.update(enabled=false) + 审计 + drain_finished 事件），否则原样返回且零写入。
   */
  async evaluateIdentityDrain(drainId: number): Promise<CapacityDrainRecord> {
    const nowMs = this.nowMs();
    const drain = await this.drains.findById(drainId);
    if (!drain) throw drainNotFound(drainId);
    if (drain.scope !== 'identity') {
      throw invalidCapacityParams(`drain ${drainId} is not an identity drain`);
    }
    if (drain.status !== 'draining') return drain; // 终态不再求值，也不重复收尾。

    const identityId = drain.targetId;
    const [state, inflight, bindings] = await Promise.all([
      this.store.getState(identityId),
      this.store.countInflight(identityId, nowMs),
      this.sticky.bindingsByIdentity(),
    ]);
    const stickyCount = bindings.get(identityId) ?? 0;

    const outcome = await this.inTransaction(async (tx): Promise<IdentityDrainOutcome> => {
      const record = await tx.identities.findById(identityId);
      if (!record) throw identityNotFound(identityId);
      const eligibility = evaluateDrainEligibility(record, state, inflight, stickyCount);
      if (!eligibility.canExitNow) return { kind: 'unchanged' };

      // finish 守卫（status='draining' WHERE）挡并发双收尾：输家拿到 null，零写入退出。
      const finished = await tx.drains.finish(drainId, 'completed', new Date(nowMs));
      if (!finished) return { kind: 'lost-race' };
      const updated = await tx.identities.update(identityId, { enabled: false });
      if (!updated) throw identityNotFound(identityId);
      await tx.audit.append({
        actor: drain.requestedBy,
        actorRole: DRAIN_SYSTEM_ACTOR_ROLE,
        action: DRAIN_AUDIT_ACTION,
        afterData: {
          drainId,
          scope: 'identity',
          identityId,
          status: 'completed',
          inflight,
          stickyCount,
          enabledBefore: record.enabled,
          enabledAfter: updated.enabled,
        },
      });
      await tx.events.append({
        identityId,
        kind: 'drain_finished',
        reason: drain.reason,
        beforeState: 'draining',
        afterState: 'completed',
        details: { drainId, scope: 'identity', targetId: identityId, inflight, stickyCount },
      });
      return { kind: 'finished', record: finished };
    });

    if (outcome.kind === 'unchanged') return drain;
    if (outcome.kind === 'lost-race') {
      const current = await this.drains.findById(drainId);
      return current ?? drain;
    }
    await this.syncFrozen(identityId, state);
    return outcome.record;
  }

  /**
   * 提交 Pod 排空任务：deadline=now+timeoutMs；podId 只做格式校验（不查存在性——
   * capacity_drains 行必须能在目标 Pod 消失后继续存在，见迁移头注释）；任务行 + 审计 +
   * drain_requested 事件同事务。
   */
  async requestPodDrain(
    actor: AdminActor,
    input: { podId: string; reason: string; timeoutMs: number },
    ctx: AuditContext
  ): Promise<CapacityDrainRecord> {
    const podId = requirePodId(input.podId);
    const reason = requireNonEmpty(input.reason, 'reason');
    const timeoutMs = requireTimeoutMs(input.timeoutMs);
    const nowMs = this.nowMs();
    const deadlineAt = new Date(nowMs + timeoutMs);

    return this.inTransaction(async (tx) => {
      // 活跃去重预检：同 pod 已有 draining 任务时 409（design D3.1，与身份排空同语义）。
      const activeDrain = await tx.drains.findActiveByTarget('pod', podId);
      if (activeDrain) throw drainConflict('pod', podId, activeDrain.drainId);
      const createdInput: CapacityDrainCreateInput = {
        scope: 'pod',
        targetId: podId,
        reason,
        requestedBy: actor.actor,
        deadlineAt,
      };
      const created = await createDrainDeduped(tx, createdInput);
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: DRAIN_AUDIT_ACTION,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        afterData: {
          drainId: created.drainId,
          scope: 'pod',
          podId,
          status: created.status,
          timeoutMs,
          deadlineAtMs: deadlineAt.getTime(),
        },
      });
      await tx.events.append({
        kind: 'drain_requested',
        reason,
        actor: actor.actor,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        afterState: 'draining',
        details: {
          drainId: created.drainId,
          scope: 'pod',
          targetId: podId,
          timeoutMs,
          deadlineAtMs: deadlineAt.getTime(),
        },
      });
      return created;
    });
  }

  /**
   * Pod 排空求值：pending = state.pod===podId 且 (inflight>0 或 sticky>0 或 state busy)
   * 的身份。全空 → completed（不等待 deadline，全空即完成）；now > deadline 且仍有
   * pending → timeout + drain_timeout 事件 + 审计（告警=事件+audit，无强杀动作）；
   * 未超时 → 保持 draining 原样返回。
   */
  async evaluatePodDrain(
    drainId: number
  ): Promise<{ drain: CapacityDrainRecord; pending: DrainPendingIdentity[] }> {
    const nowMs = this.nowMs();
    const drain = await this.drains.findById(drainId);
    if (!drain) throw drainNotFound(drainId);
    if (drain.scope !== 'pod') {
      throw invalidCapacityParams(`drain ${drainId} is not a pod drain`);
    }
    if (drain.status !== 'draining') return { drain, pending: [] }; // 终态原样。

    const pending = await this.collectPodPending(drain.targetId, nowMs);
    if (pending.length === 0) {
      const finished = await this.finishPodDrain(drain, 'completed', pending, nowMs);
      return { drain: finished, pending };
    }

    const deadlineMs = drain.deadlineAt !== null ? drain.deadlineAt.getTime() : null;
    const timedOut = deadlineMs !== null && nowMs > deadlineMs;
    if (!timedOut) return { drain, pending }; // 等待中：零写入。

    const finished = await this.finishPodDrain(drain, 'timeout', pending, nowMs);
    return { drain: finished, pending };
  }

  /** 列出全部排空任务行（Task 6 的 GET /capacity/drain 列表 + 逐条惰性求值）。 */
  async listDrains(): Promise<CapacityDrainRecord[]> {
    return this.drains.list();
  }

  /**
   * 取消排空任务（complete-capacity-runtime tasks 2.4，design D3.2/D3.3）：仅 admin 的
   * 单请求动作，无后端 confirm token。状态语义：
   * - draining → 事务内条件 UPDATE（status='draining' 守卫）置 cancelled + finished_at，
   *   审计（action capacity.drain）与 drain_cancelled 事件同事务落库；取消即释放候选排除
   *   （排除名单只认 draining 行，下一次 select 自动不再排除），绝不调 identities.update、
   *   不写 Redis frozen——等待中的身份排空从未下线身份。
   * - cancelled → 幂等返回原记录，零写入、零重复审计/事件（重复点击/重试安全）。
   * - completed/timeout → 409 drain_conflict（终态不可取消；completed 的撤销启用属身份
   *   管理 API 的显式操作，不在 cancel 内隐式回滚）。
   * - 条件 UPDATE 输掉并发（他方已终结/取消）→ 重读取行按终态分支（与 finish lost-race 同模式）。
   */
  async cancelDrain(
    actor: AdminActor,
    drainId: number,
    input: { reason?: string },
    ctx: AuditContext
  ): Promise<CapacityDrainRecord> {
    const drain = await this.drains.findById(drainId);
    if (!drain) throw drainNotFound(drainId);
    if (drain.status === 'cancelled') return drain;
    if (drain.status === 'completed' || drain.status === 'timeout') {
      throw drainNotCancellable(drain.status, drainId);
    }

    const finished = await this.inTransaction(async (tx) => {
      // 条件 UPDATE 挡并发双取消与「取消 vs 惰性收尾」竞态：输家拿到 null，零写入。
      const cancelled = await tx.drains.cancel(drainId, new Date(this.nowMs()));
      if (cancelled === null) return null;
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: DRAIN_AUDIT_ACTION,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        afterData: {
          drainId,
          scope: cancelled.scope,
          targetId: cancelled.targetId,
          status: 'cancelled',
          reason: input.reason ?? null,
        },
      });
      await tx.events.append({
        identityId: cancelled.scope === 'identity' ? cancelled.targetId : undefined,
        kind: 'drain_cancelled',
        reason: input.reason,
        actor: actor.actor,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        beforeState: 'draining',
        afterState: 'cancelled',
        details: { drainId, scope: cancelled.scope, targetId: cancelled.targetId },
      });
      return cancelled;
    });

    if (finished !== null) return finished;
    const current = await this.drains.findById(drainId);
    if (!current) throw drainNotFound(drainId);
    if (current.status === 'completed' || current.status === 'timeout') {
      throw drainNotCancellable(current.status, drainId);
    }
    return current;
  }

  /**
   * 枚举目标 Pod 的 pending 身份。读次纪律：粘滞绑定一次 SCAN 全池取回；countInflight
   * 只对 state.pod 命中目标 Pod 的身份读（规则短路，对齐 CandidateSelector）。
   * pending 判定（brief 逐字）：state.pod===podId 且 (inflight>0 或 sticky>0 或 busy)。
   */
  private async collectPodPending(podId: string, nowMs: number): Promise<DrainPendingIdentity[]> {
    const [records, bindings] = await Promise.all([this.identities.list(), this.sticky.bindingsByIdentity()]);
    const pending: DrainPendingIdentity[] = [];
    for (const record of records) {
      const state = await this.store.getState(record.identityId);
      if (state === null || state.pod !== podId) continue;
      const inflight = await this.store.countInflight(record.identityId, nowMs);
      const stickyCount = bindings.get(record.identityId) ?? 0;
      if (inflight > 0 || stickyCount > 0 || state.state === 'busy') {
        pending.push({ identityId: record.identityId, inflight, stickyCount });
      }
    }
    return pending;
  }

  /** Pod 排空的终结路径（completed / timeout 共用）：finish + 审计 + 终态事件同事务。 */
  private async finishPodDrain(
    drain: CapacityDrainRecord,
    status: 'completed' | 'timeout',
    pending: DrainPendingIdentity[],
    nowMs: number
  ): Promise<CapacityDrainRecord> {
    const finished = await this.inTransaction(async (tx) => {
      const row = await tx.drains.finish(drain.drainId, status, new Date(nowMs));
      if (!row) return null; // 并发下他方已终结：本方零写入。
      await tx.audit.append({
        actor: drain.requestedBy,
        actorRole: DRAIN_SYSTEM_ACTOR_ROLE,
        action: DRAIN_AUDIT_ACTION,
        afterData: {
          drainId: drain.drainId,
          scope: 'pod',
          podId: drain.targetId,
          status,
          pendingCount: pending.length,
          pendingIdentityIds: pending.map((entry) => entry.identityId),
          deadlineAtMs: drain.deadlineAt !== null ? drain.deadlineAt.getTime() : null,
        },
      });
      await tx.events.append({
        kind: status === 'completed' ? 'drain_finished' : 'drain_timeout',
        reason: drain.reason,
        beforeState: 'draining',
        afterState: status,
        details: {
          drainId: drain.drainId,
          scope: 'pod',
          targetId: drain.targetId,
          pendingCount: pending.length,
          pending,
        },
      });
      return row;
    });
    if (finished === null) {
      const current = await this.drains.findById(drain.drainId);
      return current ?? drain;
    }
    return finished;
  }

  /**
   * 提交后的 Redis 七态同步（IdentityService.syncState 同款）：state='frozen'、pod=null、
   * 代次在现值之上 +1、updatedAtMs 取注入时钟。只应在 PG 事务成功提交之后调用。
   */
  private async syncFrozen(identityId: string, knownBefore: IdentityStateEntry | null): Promise<void> {
    const entry: IdentityStateEntry = {
      state: 'frozen',
      pod: null,
      generation: (knownBefore?.generation ?? 0) + 1,
      updatedAtMs: this.nowMs(),
    };
    await this.store.setState(identityId, entry);
  }

  /**
   * 在单个事务里执行一段编排：事务客户端上经 txFactory 建仓库集合（生产缺省重建真实
   * 仓库），BEGIN/COMMIT/ROLLBACK 与连接释放镜像 IdentityService.inTransaction。
   */
  private async inTransaction<T>(work: (tx: DrainTxRepositories) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx = this.txFactory(client);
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
