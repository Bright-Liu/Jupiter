import { STICKY_KEY_SEGMENT } from '@jupiter/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, PoolClient } from 'pg';

import { resolveSourceIp } from '../admission/source-ip.js';
import { AuditRepository } from '../audit/audit-repository.js';
import { adminAuth } from '../auth/admin-auth.js';
import type { AdminActor, AuditContext } from '../callers/service.js';
import type { QueryRunner } from '../db/client.js';
import { AppError } from '../errors.js';
import { SchedulingBreakerStore } from '../scheduling/breaker-store.js';
import type { SchedulingBreakerProbe } from '../scheduling/candidate-selector.js';
import { IdentityRepository } from '../scheduling/identity-repository.js';
import { IdentityStateStore, SCHEDULING_KEY_PREFIX } from '../scheduling/identity-state-store.js';
import {
  type SchedulingEventRecord,
  SchedulingEventRepository,
} from '../scheduling/scheduling-event-repository.js';
import {
  type CapacityConfigPatch,
  type CapacityConfigRecord,
  CapacityConfigRepository,
} from './capacity-config-repository.js';
import { type CapacityDrainRecord, CapacityDrainRepository } from './capacity-drain-repository.js';
import { CapacityEventRepository } from './capacity-event-repository.js';
import { CAPACITY_EVENT_KINDS } from './capacity-events.js';
import {
  type CapacityLimitsConfig,
  type LimitCheck,
  checkActiveTarget,
  checkSlotCapacity,
  checkTurnover,
} from './capacity-limits.js';
import type { CapacityMetrics } from './capacity-metrics.js';
import { CapacityMetricsReporter } from './capacity-metrics-reporter.js';
import {
  type CapacityConfigPatchBody,
  capacityConfigPatchBodySchema,
  capacityDrainBodySchema,
  capacityDrainCancelBodySchema,
  capacityEventsQuerySchema,
  podScaleEventBodySchema,
} from './capacity-schemas.js';
import {
  type CapacitySnapshot,
  CapacitySnapshotService,
  type LoginMetricsSource,
  type QueueMetricsSource,
  type StickyCapacitySource,
} from './capacity-snapshot-service.js';
import { CapacityDrainService, type DrainConflictExtras } from './drain-service.js';
import {
  type CapacityRecommendationItem,
  CapacityRecommendationService,
} from './recommendation-service.js';

/**
 * 容量管理路由（前缀 /admin/v1/capacity，add-capacity-control tasks.md 2.1 / 3.1 / 5.1，
 * brief Task 6）。与 admin/scheduling-routes.ts 同一模式：adminAuth(deps,'admin'|'ops')
 * preHandler（ops 只读，写操作 403 admin_forbidden）、形状校验在本层（422
 * invalid_request_body）、语义校验与审计/事件落库在容量控制服务或既有排空服务
 * （400/404 由统一错误处理器映射）。DTO snake_case 对齐 scheduling-routes。
 *
 * 八端点（complete-capacity-runtime 组2 新增 cancel）：GET /capacity（快照+配置摘要+dataQuality）、
 * GET /capacity/recommendations、PATCH /capacity/config、POST /capacity/drain、
 * GET /capacity/drain、POST /capacity/drain/:drainId/cancel、GET /capacity/events、
 * POST /capacity/pod-scale-events。
 *
 * 装配（本模块完成，server.ts 只追加注册调用与专用连接）：
 * - capacity 专属 IdentityStateStore 独占注入的 redis 连接（identity-state-store 装配约定：
 *   一个 store 实例独占一条连接）；该连接与调度/准入的 redis 实例相互隔离。
 * - 粘滞绑定扫描（StickyScanSource）复用同一连接，但只用 SCAN/GET 两类只读单命令：
 *   实例级互斥契约要防的是 MULTI/EXEC 互扰——任何 EXEC 会剥掉同连接上全部 WATCH，
 *   而 SCAN/GET 不产生 MULTI/EXEC（单命令自身原子，也不改键），既剥不了任何 WATCH
 *   段，也不会与 store 的 watch 段形成丢更新通道。因此同连接只读扫描不违反
 *   「一个 store 实例独占一条连接」约定；capacity 域的全部写路径（frozen 同步等）
 *   仍只经本模块唯一的 store 实例。SCAN 与 GET 之间键过期/改值按读侧过滤处理
 *   （GET null 跳过 = 只数未过期绑定，脏值跳过不计），口径与 identity-state-store 一致。
 * - 桩源语义（Task 2 快照的源接线，brief 裁定）：queue/logins 两源为桩——排队子系统
 *   未接线、登入管道未接线，桩恒返回 0/null，对应快照 dataQuality 注记
 *   dispatch_rejects_no_queue_subsystem / login_pipeline_not_wired_stub（桩只填充占位
 *   读数，不伪装真实数据，可信度由注记承载）。
 * - 槽位源：SLOT_CAPACITY_PODS env（config.ts 解析为静态 map）→ StaticSlotCapacitySource；
 *   进程内静态，Pod 扩缩容走 POST pod-scale-events 留痕由 SRE 执行，重启进程更新。
 *
 * PATCH /capacity/config 语义裁定（brief：「语义校验在路由后 service：四上限校验（Task 3）」）：
 * - mode 仅允许 'off'|'manual'；'auto' 400 invalid_capacity_params（reason 含 E4/E7：
 *   自动模式评估窗口与缓存基线未校准，spec 4.x BLOCKED）。
 * - active_target 调整走 Task 3 的 checkActiveTarget：current 取现有配置（无行按库层
 *   默认 0）、next 取 patch 目标、四上限配置取 merged（现有值被 patch 覆盖后的终态）。
 *   下调恒放行（Task 3 边界语义）；限值收紧到当前 active_target 之下同样被拒
 *   （等号维持原值也按上限判定，config 不记录为越限状态）。reason 含上限名
 *   max_active_identities。
 * - max_total_slots 的两个执行点（complete-capacity-runtime tasks 4.1/4.2，design D6）：
 *   patch 触及 maxTotalSlots 时锁内对已声明物理槽位总和跑 checkSlotCapacity（收紧到
 *   槽位之下 400）；pod-scale 事件提供 slots 时以「槽位总和 + slots」为投影跑同一检查。
 * - max_new_logins_per_hour 与 max_identity_turnover 不在 PATCH 面运行（登入管道未接线、
 *   turnover 走 GET /capacity 的评估块与排空 202 警告，见 evaluateTurnover）；四上限的
 *   数值域校验（非负整数、百分比 0-100，镜像库层 CHECK）仍在服务内逐字段执行。
 * - 校验通过后同事务：CapacityConfigRepository.put + audit('capacity.config_update') +
 *   capacity_config_updated 事件（before/after 白名单快照）；返回新配置。
 */
export interface CapacityAdminRouteDeps {
  adminTokens: string[];
  opsTokens: string[];
  pool: Pool;
  /** capacity 专属 Redis 连接：IdentityStateStore 独占，粘滞扫描同连接只读 SCAN/GET；本模块不建连接、不关闭连接。 */
  redis: Redis;
  /** 可信代理网段（TRUSTED_PROXY_CIDRS）。审计来源 IP 据此解析 X-Forwarded-For。 */
  trustedProxyCidrs: readonly string[];
  /** 各 Pod 物理槽位容量（SLOT_CAPACITY_PODS 解析产物）；快照的静态槽位源。 */
  slotCapacityPods: Record<string, number>;
  /**
   * 容量指标观测面（complete-capacity-runtime 组3，design D5）：注入（生产传与 /metrics
   * 同 Registry 的 CapacityMetrics 实例）时模块启动周期采集 reporter；缺省（测试装配）
   * 不构造 reporter、不启动 interval。全进程只注册一次——prom-client 同名重复注册会抛错。
   */
  metrics?: CapacityMetrics;
  /** 周期采集间隔毫秒（CAPACITY_METRICS_INTERVAL_MS 解析值）；缺省 60000。 */
  capacityMetricsIntervalMs?: number;
  /** 采集失败告警（tick reject 只 warn 不崩溃，design D5）。 */
  logger?: { warn(obj: Record<string, unknown>, message: string): void };
}

/** registerCapacityAdminRoutes 的返回： reporter 停止句柄（未装配指标时为 no-op，可重复调用）。 */
export interface CapacityAdminRoutesHandle {
  stopCapacityMetrics: () => void;
}

function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function invalidRequestBody(): AppError {
  return new AppError('request body must be a JSON object with fields of valid JSON types', {
    code: 'invalid_request_body',
    statusCode: 422,
  });
}

function invalidCapacityQuery(): AppError {
  return new AppError('invalid capacity query parameters', { code: 'invalid_capacity_query', statusCode: 400 });
}

/** :drainId 路径参数解析：正整数才合法（0/负数/小数/非数字 → 400 invalid_capacity_params）。 */
function parseDrainIdParam(params: unknown): number {
  const raw = (params as { drainId?: string } | null)?.drainId;
  const value = raw !== undefined ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1) {
    throw invalidCapacityParams('drainId must be a positive integer');
  }
  return value;
}

/** preHandler 已保证管理凭证存在；缺失属装配错误，按 500 内部错误处理。 */
function adminPrincipal(request: FastifyRequest): AdminActor {
  const principal = request.adminPrincipal;
  if (!principal) {
    throw new AppError('admin authentication missing', { code: 'internal_error', statusCode: 500 });
  }
  return { actor: principal.actor, actorRole: principal.role };
}

/** 审计维度上下文：关联 ID 来自 Task 1 钩子；来源 IP 经可信代理解析（admin/routes.ts 同法）。 */
function auditContext(request: FastifyRequest, trustedProxyCidrs: readonly string[]): AuditContext {
  return {
    sourceIp: resolveSourceIp(request.ip, request.headers['x-forwarded-for'], trustedProxyCidrs),
    correlationId: request.correlationId,
  };
}

/** drain_conflict 的 AppError 携带体（drain-service.ts drainConflict 写入，路由层读取渲染）。 */
function drainConflictExtras(error: unknown): DrainConflictExtras | undefined {
  return (error as { drainConflict?: DrainConflictExtras } | null)?.drainConflict;
}

/**
 * 排空路由的错误渲染包装（complete-capacity-runtime tasks 2.3，spec「错误响应 SHALL 携带
 * active_drain_id」）：统一错误处理器只渲染 message/type/code/request_id 四键，而
 * drain_conflict（409 管理面带外码）的错误体必须携带活跃任务标识，因此路由层捕获带
 * drainConflict 扩展的冲突错误自行渲染 409 响应体（关联 ID 复用请求上下文，响应头与统一
 * 处理器同口径）；其余错误原样上抛给统一处理器。
 */
function withDrainConflictBody(
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>
): (request: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  return async (request, reply) => {
    try {
      return await handler(request, reply);
    } catch (error) {
      const extras = drainConflictExtras(error);
      if (error instanceof AppError && extras !== undefined) {
        const requestId = request.correlationId;
        request.rejectionCode = error.code;
        reply.header('x-request-id', requestId);
        reply.header('x-oneapi-request-id', requestId);
        void reply.status(error.statusCode);
        return {
          error: {
            message: error.message,
            type: error.type,
            code: error.code,
            request_id: requestId,
            active_drain_id: extras.activeDrainId,
          },
        };
      }
      throw error;
    }
  };
}

// ---- DTO（snake_case 白名单逐字段挑选） ----

/** 配置记录 DTO：十五个字段全量透出（容量配置无敏感列，库层列集合封闭由迁移测试钉住）。 */
function capacityConfigDto(record: CapacityConfigRecord): Record<string, unknown> {
  return {
    mode: record.mode,
    active_target: record.activeTarget,
    max_total_slots: record.maxTotalSlots,
    max_active_identities: record.maxActiveIdentities,
    max_new_logins_per_hour: record.maxNewLoginsPerHour,
    max_identity_turnover_percent: record.maxIdentityTurnoverPercent,
    scale_up_step_max: record.scaleUpStepMax,
    scale_down_step_max: record.scaleDownStepMax,
    scale_up_cooldown_ms: record.scaleUpCooldownMs,
    scale_down_cooldown_ms: record.scaleDownCooldownMs,
    evaluation_interval_ms: record.evaluationIntervalMs,
    daily_pool: record.dailyPool,
    version: record.version,
    updated_by: record.updatedBy,
    updated_at: record.updatedAt.toISOString(),
  };
}

/** 快照 DTO：字段一一对应 CapacitySnapshot（数据质量注记原样透出）。 */
function capacitySnapshotDto(snapshot: CapacitySnapshot): Record<string, unknown> {
  return {
    collected_at: new Date(snapshot.collectedAtMs).toISOString(),
    slot_capacity: { total: snapshot.slotCapacity.total, per_pod: snapshot.slotCapacity.perPod },
    active_target: snapshot.activeTarget,
    actual_active: snapshot.actualActive,
    state_counts: snapshot.stateCounts,
    dispatchable_concurrency: snapshot.dispatchableConcurrency,
    queue_depth: snapshot.queueDepth,
    dispatch_wait_p95_ms: snapshot.dispatchWaitP95Ms,
    slot_utilization: snapshot.slotUtilization,
    inflight_total: snapshot.inflightTotal,
    reserve: snapshot.reserve,
    logins_last_hour: snapshot.loginsLastHour,
    login_failure_rate: snapshot.loginFailureRate,
    sticky_bindings: snapshot.stickyBindings,
    rebinds_last_hour: snapshot.rebindsLastHour,
    data_quality: snapshot.dataQuality,
  };
}

/** 建议条目 DTO：action/reason 词汇原样；可选字段按分支透出（blockedBy 上限校验结果 snake 化）。 */
function recommendationItemDto(item: CapacityRecommendationItem): Record<string, unknown> {
  const common = { action: item.action, reason: item.reason };
  if (item.action === 'raise_active_target') {
    return {
      ...common,
      suggested_step: item.suggestedStep,
      blocked_by: item.blockedBy.map((check) => (check.ok ? { ok: true } : { ok: false, code: check.code, reason: check.reason })),
    };
  }
  if (item.action === 'hold') {
    return { ...common, stop_conditions: item.stopConditions };
  }
  return common;
}

/** 排空任务 DTO：capacity_drains 行全量（审计留痕字段原样，deadline/finished 可空）。 */
function drainDto(record: CapacityDrainRecord): Record<string, unknown> {
  return {
    drain_id: record.drainId,
    scope: record.scope,
    target_id: record.targetId,
    reason: record.reason,
    requested_by: record.requestedBy,
    requested_at: record.requestedAt.toISOString(),
    deadline_at: isoOrNull(record.deadlineAt),
    finished_at: isoOrNull(record.finishedAt),
    status: record.status,
  };
}

/** 容量事件 DTO：scheduling_events 台账行原样透出（与 schedulingEventDto 同形状）。 */
function capacityEventDto(record: SchedulingEventRecord): Record<string, unknown> {
  return {
    event_id: record.eventId,
    ts: record.ts.toISOString(),
    identity_id: record.identityId,
    caller_id: record.callerId,
    kind: record.kind,
    reason: record.reason,
    correlation_id: record.correlationId,
    actor: record.actor,
    source_ip: record.sourceIp,
    before_state: record.beforeState,
    after_state: record.afterState,
    details: record.details,
  };
}

// ---- 快照源实现（槽位静态源 + 粘滞只读扫描源 + 两个桩源） ----

/** 静态槽位源：SLOT_CAPACITY_PODS 静态 map 的最小包装；返回副本防调用方改写配置。 */
class StaticSlotCapacitySource {
  constructor(private readonly slotsByPod: Record<string, number>) {}

  async podSlots(): Promise<Record<string, number>> {
    return { ...this.slotsByPod };
  }
}

/**
 * 粘滞绑定的 SCAN 口径读面（StickyCapacitySource）：在 capacity 专属连接上只读
 * SCAN/GET（不违反「一个 store 实例独占一条连接」的理由见模块头注释）。只数未过期
 * 绑定：SCAN 与 GET 之间过期的键 GET 返回 null 即跳过；值不可解析或形状不符跳过
 * 不计（脏数据读侧过滤，与 identity-state-store 纪律一致），绝不回写。
 */
class StickyScanSource implements StickyCapacitySource {
  private static readonly STICKY_PATTERN = `${SCHEDULING_KEY_PREFIX}${STICKY_KEY_SEGMENT}:*`;

  constructor(private readonly redis: Redis) {}

  async bindingsByIdentity(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', StickyScanSource.STICKY_PATTERN, 'COUNT', 100);
      cursor = next;
      for (const key of keys) {
        const raw = await this.redis.get(key);
        if (raw === null) continue; // SCAN 后过期：只数未过期绑定。
        let identityId: unknown;
        try {
          identityId = (JSON.parse(raw) as Record<string, unknown>).identityId;
        } catch {
          continue; // 脏值：跳过不计。
        }
        if (typeof identityId !== 'string' || identityId.length === 0) continue;
        counts.set(identityId, (counts.get(identityId) ?? 0) + 1);
      }
    } while (cursor !== '0');
    return counts;
  }
}

/** 排队指标桩：排队子系统未接线（dataQuality.queue 注记），恒返回占位读数。 */
const stubQueueMetrics: QueueMetricsSource = {
  queueDepth: async () => 0,
  dispatchWaitP95Ms: async () => null,
};

/** 登入指标桩：登入管道未接线（dataQuality.logins 注记），恒返回占位读数。 */
const stubLoginMetrics: LoginMetricsSource = {
  loginsLastHour: async () => 0,
  failureRate: async () => null,
};

// ---- 容量控制服务（config PATCH 与 pod-scale 事件的语义校验 + 同事务落库） ----

/** 事务内使用的仓库集合：config/audit/events 绑定同一事务客户端，三行同生共死。 */
interface CapacityControlTxRepositories {
  /** 事务客户端本体（仓库依赖之外的裸查询面，pod-scale 回执读回事件行用）。 */
  runner: QueryRunner;
  config: CapacityConfigRepository;
  audit: AuditRepository;
  schedulingEvents: SchedulingEventRepository;
}

/**
 * config PATCH 的审计/事件快照白名单：十二个语义字段（camelCase，与 drain 审计
 * afterData 键风格一致）；version/updated_by/updated_at 由事件 details.version 与
 * config DTO 承载，不进 before/after 快照。config 未初始化（无行）时快照为 null。
 */
function configSnapshot(record: CapacityConfigRecord | null): Record<string, unknown> | null {
  if (record === null) return null;
  return {
    mode: record.mode,
    activeTarget: record.activeTarget,
    maxTotalSlots: record.maxTotalSlots,
    maxActiveIdentities: record.maxActiveIdentities,
    maxNewLoginsPerHour: record.maxNewLoginsPerHour,
    maxIdentityTurnoverPercent: record.maxIdentityTurnoverPercent,
    scaleUpStepMax: record.scaleUpStepMax,
    scaleDownStepMax: record.scaleDownStepMax,
    scaleUpCooldownMs: record.scaleUpCooldownMs,
    scaleDownCooldownMs: record.scaleDownCooldownMs,
    evaluationIntervalMs: record.evaluationIntervalMs,
    dailyPool: record.dailyPool,
  };
}

function invalidCapacityParams(message: string): AppError {
  return new AppError(message, { code: 'invalid_capacity_params', statusCode: 400 });
}

/** pod-scale 回执行的裸行形态（与 capacityEventDto 的行映射同字段；int8 以字符串返回）。 */
interface ReceiptRow {
  event_id: string;
  ts: Date;
  identity_id: string | null;
  caller_id: string | null;
  kind: string;
  reason: string | null;
  correlation_id: string | null;
  actor: string | null;
  source_ip: string | null;
  before_state: string | null;
  after_state: string | null;
  details: Record<string, unknown>;
}

/** 非负整数域校验（镜像库层 CHECK >= 0）；错误 reason 带字段名，不带值。 */
const NON_NEGATIVE_INT_FIELDS = [
  'activeTarget',
  'maxTotalSlots',
  'maxActiveIdentities',
  'maxNewLoginsPerHour',
  'scaleUpStepMax',
  'scaleDownStepMax',
  'scaleUpCooldownMs',
  'scaleDownCooldownMs',
] as const;

type NonNegativeIntField = (typeof NON_NEGATIVE_INT_FIELDS)[number];

type ConfigPatchFields = Omit<CapacityConfigPatchBody, 'reason'>;

function requireNonNegativeInt(patch: ConfigPatchFields, field: NonNegativeIntField): void {
  const value: number | undefined = patch[field];
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0) {
    throw invalidCapacityParams(`${field} must be a non-negative integer`);
  }
}

/**
 * GET /capacity 响应的 turnover 评估块（complete-capacity-runtime tasks 4.3，design D6）：
 * 计数真实（近一小时 completed 身份排空行），但只覆盖「排空完成」这一周转分量，
 * 字段显式标 basis 与 enforced=false，消费方不得当作完整周转口径。
 */
export interface CapacityTurnoverView {
  turnsLastHour: number;
  activeTarget: number | null;
  threshold: number | null;
  exceeded: boolean;
  enforced: false;
  basis: 'completed_identity_drains_1h';
}

/**
 * 排空 202 响应的 limit_warnings 条目（tasks 4.4）：投影越阈值时的非阻断警告。
 * code 取自 capacity-limits 的 LimitCheck 失败码联合（单一事实源，本文件不重复字面量）。
 */
export interface CapacityLimitWarning {
  code: Extract<LimitCheck, { ok: false }>['code'];
  reason: string;
}

/** turnover 评估所需的回看窗口：滚动一小时（design D6）。 */
const TURNOVER_WINDOW_MS = 3_600_000;

export class CapacityControlService {
  private readonly pool: Pool;
  private readonly config: CapacityConfigRepository;
  /** 排空计数面（turnover 真实数据源）；生产装配传 CapacityDrainRepository 的最小切片。 */
  private readonly drains: Pick<CapacityDrainRepository, 'countCompletedIdentitySince'>;
  /**
   * 已声明物理槽位总和读取面（SLOT_CAPACITY_PODS map 求和，tasks 4.1/4.2）：
   * 环境变量静态 map，非编排平台实时数据；未注入按 0 处理（0 上限语义 = 全禁，
   * 与 checkSlotCapacity 边界语义一致）。
   */
  private readonly declaredSlotTotal: () => Promise<number>;

  constructor(deps: {
    pool: Pool;
    config: CapacityConfigRepository;
    drains: Pick<CapacityDrainRepository, 'countCompletedIdentitySince'>;
    declaredSlotTotal?: () => Promise<number>;
  }) {
    this.pool = deps.pool;
    this.config = deps.config;
    this.drains = deps.drains;
    this.declaredSlotTotal = deps.declaredSlotTotal ?? (async () => 0);
  }

  /** 读当前配置（池级客户端，只读路径）。 */
  async getConfig(): Promise<CapacityConfigRecord | null> {
    return this.config.get();
  }

  /**
   * 容量配置调整：语义校验（mode / 数值域 / active_target 硬上限）→ 同事务 put +
   * 审计 + capacity_config_updated 事件（before/after 白名单快照）。裁定见模块头注释。
   */
  async updateConfig(actor: AdminActor, body: CapacityConfigPatchBody, ctx: AuditContext): Promise<CapacityConfigRecord> {
    const { reason, ...patch } = body;
    if (Object.keys(patch).length === 0) {
      throw invalidCapacityParams('capacity config update requires at least one configuration field');
    }

    // mode 取值域：auto 400（E4/E7 未校准，spec 4.x BLOCKED）；其余未知值同样 400。
    if (patch.mode !== undefined) {
      if (patch.mode === 'auto') {
        throw invalidCapacityParams(
          "mode 'auto' is not available: E4/E7 calibration pending (scale windows and cache baseline not established)"
        );
      }
      if (patch.mode !== 'off' && patch.mode !== 'manual') {
        throw invalidCapacityParams("mode must be 'off' or 'manual'");
      }
    }

    // 数值域逐字段校验（镜像库层 CHECK）：上限/步长/冷却毫秒非负整数（冷却 0 = 无冷却），
    // 百分比 0-100，评估间隔毫秒为正（0 会变成热循环）。
    for (const field of NON_NEGATIVE_INT_FIELDS) {
      requireNonNegativeInt(patch, field);
    }
    if (patch.maxIdentityTurnoverPercent !== undefined) {
      const value = patch.maxIdentityTurnoverPercent;
      if (!Number.isInteger(value) || value < 0 || value > 100) {
        throw invalidCapacityParams('maxIdentityTurnoverPercent must be an integer between 0 and 100');
      }
    }
    if (patch.evaluationIntervalMs !== undefined && (!Number.isInteger(patch.evaluationIntervalMs) || patch.evaluationIntervalMs < 1)) {
      throw invalidCapacityParams('evaluationIntervalMs must be a positive integer (milliseconds)');
    }
    // 通道一日池三元组（E8 校准前为估算展示）：域与 daily-pool.ts 公式校验一致。
    if (patch.dailyPool !== undefined && patch.dailyPool !== null) {
      const { demand, dailyCap, targetRatio } = patch.dailyPool;
      if (!Number.isInteger(demand) || demand < 0) {
        throw invalidCapacityParams('dailyPool.demand must be a non-negative integer');
      }
      if (!Number.isInteger(dailyCap) || dailyCap < 1) {
        throw invalidCapacityParams('dailyPool.dailyCap must be an integer >= 1');
      }
      if (!(targetRatio > 0) || !(targetRatio <= 1)) {
        throw invalidCapacityParams('dailyPool.targetRatio must be within (0,1]');
      }
    }

    // 事务内取行锁读 before → 硬上限校验 → put → 审计 → 事件：首读 FOR UPDATE（#30 行锁，
    // complete-capacity-runtime 组1），把「读-校验-写」临界区按 global 行串行，并发 PATCH
    // 不可能同时基于同一旧版本通过越限校验；校验失败走 ROLLBACK，零写入。
    // active_target 硬上限（Task 3 checkActiveTarget）：patch 触及 activeTarget 或
    // maxActiveIdentities 才运行；四上限配置取 merged 终态（现有值被 patch 覆盖）。
    return this.inTransaction(async (tx) => {
      const before = await tx.config.getForUpdate();
      if (patch.activeTarget !== undefined || patch.maxActiveIdentities !== undefined) {
        const current = before?.activeTarget ?? 0;
        const next = patch.activeTarget ?? current;
        const limits = {
          maxActiveIdentities: patch.maxActiveIdentities ?? before?.maxActiveIdentities ?? 0,
          maxTotalSlots: patch.maxTotalSlots ?? before?.maxTotalSlots ?? 0,
          maxNewLoginsPerHour: patch.maxNewLoginsPerHour ?? before?.maxNewLoginsPerHour ?? 0,
          maxIdentityTurnoverPercent: patch.maxIdentityTurnoverPercent ?? before?.maxIdentityTurnoverPercent ?? 0,
        };
        const check = checkActiveTarget(current, next, limits);
        if (!check.ok) throw invalidCapacityParams(check.reason);
      }
      // max_total_slots 收紧守卫（complete-capacity-runtime tasks 4.1，design D6）：patch
      // 触及 maxTotalSlots 时，用 merged 终态上限对「已声明物理槽位总和」跑
      // checkSlotCapacity——把上限收紧到已声明槽位之下即 400（与 active_target「收紧到
      // 当前值之下同样被拒」同语义，reason 含 max_total_slots 与观测/上限值）；
      // 未触及该字段不拦（该上限的运行时执行点在扩容投影，tasks 4.2）。
      if (patch.maxTotalSlots !== undefined) {
        const mergedLimits: CapacityLimitsConfig = {
          maxActiveIdentities: patch.maxActiveIdentities ?? before?.maxActiveIdentities ?? 0,
          maxTotalSlots: patch.maxTotalSlots,
          maxNewLoginsPerHour: patch.maxNewLoginsPerHour ?? before?.maxNewLoginsPerHour ?? 0,
          maxIdentityTurnoverPercent:
            patch.maxIdentityTurnoverPercent ?? before?.maxIdentityTurnoverPercent ?? 0,
        };
        const declaredTotal = await this.declaredSlotTotal();
        const slotCheck = checkSlotCapacity(declaredTotal, mergedLimits);
        if (!slotCheck.ok) throw invalidCapacityParams(slotCheck.reason);
      }
      const after = await tx.config.put(patch as CapacityConfigPatch, actor.actor);
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'capacity.config_update',
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        beforeData: configSnapshot(before),
        afterData: configSnapshot(after),
      });
      await tx.schedulingEvents.append({
        kind: 'capacity_config_updated',
        reason,
        actor: actor.actor,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        beforeState: before?.mode,
        afterState: after.mode,
        details: { before: configSnapshot(before), after: configSnapshot(after), version: after.version },
      });
      return after;
    });
  }

  /**
   * Pod 扩容事件（SRE 领地，本服务不执行任何扩容）：pod_scale_requested 事件 +
   * 审计同事务落库，返回事件行作回执。SchedulingEventRepository.append 返回 void
   * （只写不回读），回执行在事务内用 currval(pg_get_serial_sequence(...)) 读回：
   * 事件 id 是本会话 bigserial 刚分配的值，currval 是会话级（并发请求互不可见），
   * 序列名由 pg_get_serial_sequence 解析，不硬编码迁移实现细节。
   *
   * max_total_slots 投影校验（complete-capacity-runtime tasks 4.2，design D6）：请求
   * 提供 slots（拟新增 Pod 槽位数）且 config 行存在时，以「当前静态槽位总和 + slots」
   * 为 projectedTotal 跑 checkSlotCapacity，越界 400 且零事件/审计写入（校验先于任何
   * INSERT）；无 config 行跳过强制（默认 0 配置下维持既有 advisory-only 留痕行为）。
   * 不提供 slots 时维持既有行为。
   */
  async submitPodScaleEvent(
    actor: AdminActor,
    input: { reason: string; slots?: number },
    ctx: AuditContext
  ): Promise<SchedulingEventRecord> {
    return this.inTransaction(async (tx) => {
      if (input.slots !== undefined) {
        const config = await tx.config.get();
        if (config !== null) {
          const declaredTotal = await this.declaredSlotTotal();
          const projectedTotal = declaredTotal + input.slots;
          const limits: CapacityLimitsConfig = {
            maxActiveIdentities: config.maxActiveIdentities,
            maxTotalSlots: config.maxTotalSlots,
            maxNewLoginsPerHour: config.maxNewLoginsPerHour,
            maxIdentityTurnoverPercent: config.maxIdentityTurnoverPercent,
          };
          const check = checkSlotCapacity(projectedTotal, limits);
          if (!check.ok) throw invalidCapacityParams(check.reason);
        }
      }
      await tx.schedulingEvents.append({
        kind: 'pod_scale_requested',
        reason: input.reason,
        actor: actor.actor,
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        details: {
          note: 'advisory-only; seat-router does not scale pods (SRE handles the request)',
          ...(input.slots !== undefined ? { slots: input.slots } : {}),
        },
      });
      const receipt = await tx.runner.query<ReceiptRow>(
        `SELECT event_id, ts, identity_id, caller_id, kind, reason, correlation_id, actor,
                source_ip, before_state, after_state, details
         FROM scheduling_events
         WHERE event_id = currval(pg_get_serial_sequence('scheduling_events', 'event_id'))`
      );
      const row = receipt.rows[0];
      if (!row) throw new Error('pod scale event receipt row not found in transaction');
      const event: SchedulingEventRecord = {
        eventId: Number(row.event_id),
        ts: row.ts,
        identityId: row.identity_id,
        callerId: row.caller_id,
        kind: row.kind,
        reason: row.reason,
        correlationId: row.correlation_id,
        actor: row.actor,
        sourceIp: row.source_ip,
        beforeState: row.before_state,
        afterState: row.after_state,
        details: row.details,
      };
      await tx.audit.append({
        actor: actor.actor,
        actorRole: actor.actorRole,
        action: 'capacity.pod_scale_request',
        correlationId: ctx.correlationId,
        sourceIp: ctx.sourceIp,
        afterData: {
          eventId: event.eventId,
          kind: 'pod_scale_requested',
          reason: input.reason,
          ...(input.slots !== undefined ? { slots: input.slots } : {}),
        },
      });
      return event;
    });
  }

  /**
   * turnover 评估（complete-capacity-runtime tasks 4.3，design D6）：近一小时 completed
   * 身份排空计数 + config 的 active_target/百分比阈值 → checkTurnover 判定。config 无行时
   * active_target/threshold 为 null（计数仍真实返回）、按 0 上限判定（exceeded 仅在
   * 计数 > 0 时为 true）。enforced 恒 false：硬拦截属登入/激活管道（可见未来不存在），
   * 本视图不做也绝不伪装强制。
   */
  async evaluateTurnover(now: Date = new Date()): Promise<CapacityTurnoverView> {
    const [config, turnsLastHour] = await Promise.all([
      this.config.get(),
      this.drains.countCompletedIdentitySince(new Date(now.getTime() - TURNOVER_WINDOW_MS)),
    ]);
    const activeTarget = config?.activeTarget ?? null;
    const threshold = config?.maxIdentityTurnoverPercent ?? null;
    const check = checkTurnover(
      turnsLastHour,
      activeTarget ?? 0,
      this.turnoverLimits(config?.maxIdentityTurnoverPercent ?? 0)
    );
    return {
      turnsLastHour,
      activeTarget,
      threshold,
      exceeded: !check.ok,
      enforced: false,
      basis: 'completed_identity_drains_1h',
    };
  }

  /**
   * 排空 202 响应的 turnover 警告（tasks 4.4）：以「当前计数 + 1」为投影值跑
   * checkTurnover——这笔排空完成后即落入的判定。越阈值给一条非阻断警告
   * （不拒绝安全排空）；config 无行（无阈值语义）返回空数组。
   */
  async turnoverLimitWarnings(now: Date = new Date()): Promise<CapacityLimitWarning[]> {
    const config = await this.config.get();
    if (config === null) return [];
    const turnsLastHour = await this.drains.countCompletedIdentitySince(
      new Date(now.getTime() - TURNOVER_WINDOW_MS)
    );
    const check = checkTurnover(
      turnsLastHour + 1,
      config.activeTarget,
      this.turnoverLimits(config.maxIdentityTurnoverPercent)
    );
    if (check.ok) return [];
    // checkTurnover 的失败码只有 max_identity_turnover；收窄保证警告 code 恒为该值。
    return check.code === 'max_identity_turnover'
      ? [{ code: check.code, reason: check.reason }]
      : [];
  }

  /** checkTurnover 只消费 turnover 百分比；其余三上限与本评估无关，按结构要求填 0。 */
  private turnoverLimits(maxIdentityTurnoverPercent: number): CapacityLimitsConfig {
    return {
      maxActiveIdentities: 0,
      maxTotalSlots: 0,
      maxNewLoginsPerHour: 0,
      maxIdentityTurnoverPercent,
    };
  }

  /** 在单个事务里执行一段编排（镜像 CapacityDrainService.inTransaction）。 */
  private async inTransaction<T>(work: (tx: CapacityControlTxRepositories) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: CapacityControlTxRepositories = {
        runner: client,
        config: new CapacityConfigRepository(client),
        audit: new AuditRepository(client),
        schedulingEvents: new SchedulingEventRepository(client),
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

// ---- 路由注册 ----

export function registerCapacityAdminRoutes(app: FastifyInstance, deps: CapacityAdminRouteDeps): CapacityAdminRoutesHandle {
  const requireAdmin = adminAuth(deps, 'admin');
  const requireReader = adminAuth(deps, 'ops');
  const { trustedProxyCidrs } = deps;

  // 仓库与服务装配（PG 仓库共享连接池；store 独占 capacity 连接——见模块头注释）。
  const identities = new IdentityRepository(deps.pool);
  const configRepository = new CapacityConfigRepository(deps.pool);
  const drainRepository = new CapacityDrainRepository(deps.pool);
  const capacityEvents = new CapacityEventRepository(deps.pool);
  const schedulingEvents = new SchedulingEventRepository(deps.pool);
  const audit = new AuditRepository(deps.pool);
  const store = new IdentityStateStore({ redis: deps.redis });
  const sticky = new StickyScanSource(deps.redis);

  const snapshotService = new CapacitySnapshotService({
    identities,
    store,
    slots: new StaticSlotCapacitySource(deps.slotCapacityPods),
    queue: stubQueueMetrics,
    logins: stubLoginMetrics,
    sticky,
    recentEvents: capacityEvents,
    config: configRepository,
  });

  const breakers: SchedulingBreakerProbe = new SchedulingBreakerStore(deps.pool);
  const recommendationService = new CapacityRecommendationService({ breakers });

  const drainService = new CapacityDrainService({
    pool: deps.pool,
    drains: drainRepository,
    identities,
    store,
    sticky,
    events: capacityEvents,
    schedulingEvents,
    audit,
  });

  const control = new CapacityControlService({
    pool: deps.pool,
    config: configRepository,
    drains: drainRepository,
    declaredSlotTotal: async () => Object.values(deps.slotCapacityPods).reduce((sum, slots) => sum + slots, 0),
  });

  // 周期指标采集（complete-capacity-runtime 组3，design D5）：注入 CapacityMetrics 时与
  // 七端点共用同一 snapshotService 实例/数据源；立即异步触发一次 tick 再 setInterval
  // （timer unref），失败只 warn。缺省（测试装配）不构造 reporter。
  let reporter: CapacityMetricsReporter | undefined;
  if (deps.metrics !== undefined) {
    reporter = new CapacityMetricsReporter({
      snapshot: () => snapshotService.snapshot(),
      metrics: deps.metrics,
      intervalMs: deps.capacityMetricsIntervalMs ?? 60_000,
      logger: deps.logger,
    });
    reporter.start();
  }

  // ---- 读：容量总览（快照 + 配置摘要 + dataQuality + turnover 评估块） ----
  app.get('/admin/v1/capacity', { preHandler: requireReader }, async () => {
    const [snapshot, config, turnover] = await Promise.all([
      snapshotService.snapshot(),
      control.getConfig(),
      control.evaluateTurnover(),
    ]);
    return {
      snapshot: capacitySnapshotDto(snapshot),
      config: config === null ? null : capacityConfigDto(config),
      data_quality: snapshot.dataQuality,
      // complete-capacity-runtime tasks 4.3：turnover 真实计数评估块（追加键，不改既有键）。
      turnover: {
        turns_last_hour: turnover.turnsLastHour,
        active_target: turnover.activeTarget,
        threshold: turnover.threshold,
        exceeded: turnover.exceeded,
        enforced: turnover.enforced,
        basis: turnover.basis,
      },
    };
  });

  // ---- 读：有序扩容建议（off/未初始化 items=[]；recentUnavailableLast5Min 走事件台账） ----
  app.get('/admin/v1/capacity/recommendations', { preHandler: requireReader }, async () => {
    const nowMs = Date.now();
    const [snapshot, config, recentUnavailableLast5Min] = await Promise.all([
      snapshotService.snapshot(),
      control.getConfig(),
      capacityEvents.countByKindsSince(['dispatch_unavailable'], new Date(nowMs - 300_000)),
    ]);
    const recommendation = await recommendationService.recommend(snapshot, config, undefined, recentUnavailableLast5Min);
    return {
      mode: recommendation.mode,
      items: recommendation.items.map(recommendationItemDto),
      data_quality: snapshot.dataQuality,
    };
  });

  // ---- 写：容量配置调整（admin；auto 400 / 越上限 400 / 空 patch 400 归控制服务） ----
  app.patch('/admin/v1/capacity/config', { preHandler: requireAdmin }, async (request) => {
    const parsed = capacityConfigPatchBodySchema.safeParse(request.body);
    if (!parsed.success) throw invalidRequestBody();
    const record = await control.updateConfig(
      adminPrincipal(request),
      parsed.data,
      auditContext(request, trustedProxyCidrs)
    );
    return { config: capacityConfigDto(record) };
  });

  // ---- 写：提交排空任务（identity/pod 二分支归排空服务；202 = 任务已受理） ----
  app.post(
    '/admin/v1/capacity/drain',
    { preHandler: requireAdmin },
    withDrainConflictBody(async (request, reply) => {
      const parsed = capacityDrainBodySchema.safeParse(request.body);
      if (!parsed.success) throw invalidRequestBody();
      const actor = adminPrincipal(request);
      const ctx = auditContext(request, trustedProxyCidrs);
      const record =
        parsed.data.scope === 'identity'
          ? await drainService.requestIdentityDrain(actor, { identityId: parsed.data.identityId, reason: parsed.data.reason }, ctx)
          : await drainService.requestPodDrain(
              actor,
              { podId: parsed.data.podId, reason: parsed.data.reason, timeoutMs: parsed.data.timeoutMs },
              ctx
            );
      // turnover 警告（complete-capacity-runtime tasks 4.4，design D6）：身份排空在成功
      // 受理后以「计数 + 1」投影跑 checkTurnover，越阈值给非阻断警告；Pod 排空不参与
      // 身份周转口径，恒空数组（字段稳定）。警告不改变 202 语义，也绝不回滚已受理任务。
      const limitWarnings =
        parsed.data.scope === 'identity' ? await control.turnoverLimitWarnings() : [];
      void reply.status(202);
      return { drain: drainDto(record), limit_warnings: limitWarnings };
    })
  );

  // ---- 读：排空任务列表 + 逐条惰性求值（身份可退出则同事务收尾，Pod 超时落 timeout） ----
  app.get('/admin/v1/capacity/drain', { preHandler: requireReader }, async () => {
    const drains: Array<Record<string, unknown>> = [];
    for (const row of await drainService.listDrains()) {
      if (row.scope === 'identity') {
        drains.push(drainDto(await drainService.evaluateIdentityDrain(row.drainId)));
        continue;
      }
      const { drain, pending } = await drainService.evaluatePodDrain(row.drainId);
      drains.push({
        ...drainDto(drain),
        pending: pending.map((entry) => ({
          identity_id: entry.identityId,
          inflight: entry.inflight,
          sticky_count: entry.stickyCount,
        })),
      });
    }
    return { drains };
  });

  // ---- 写：取消排空任务（admin only；单请求动作无 confirm，design D3.2；取消即释放候选排除） ----
  app.post(
    '/admin/v1/capacity/drain/:drainId/cancel',
    { preHandler: requireAdmin },
    withDrainConflictBody(async (request) => {
      const drainId = parseDrainIdParam(request.params);
      // body 可省略（POST 动作）；JSON null 与缺省同义按 {} 处理，形状错 422。
      const parsed = capacityDrainCancelBodySchema.safeParse(request.body ?? {});
      if (!parsed.success) throw invalidRequestBody();
      const record = await drainService.cancelDrain(
        adminPrincipal(request),
        drainId,
        parsed.data,
        auditContext(request, trustedProxyCidrs)
      );
      return { drain: drainDto(record) };
    })
  );

  // ---- 读：容量事件台账（CAPACITY_EVENT_KINDS 过滤；kind 缺省 = 全集） ----
  app.get('/admin/v1/capacity/events', { preHandler: requireReader }, async (request) => {
    const parsed = capacityEventsQuerySchema.safeParse(request.query);
    if (!parsed.success) throw invalidCapacityQuery();
    const kinds = parsed.data.kind === undefined ? CAPACITY_EVENT_KINDS : [parsed.data.kind];
    const page = await capacityEvents.listByKinds(kinds, { limit: parsed.data.limit, offset: parsed.data.offset });
    return { events: page.events.map(capacityEventDto), total: page.total };
  });

  // ---- 写：Pod 扩容事件（admin；只留痕不扩容；slots 提供时跑 max_total_slots 投影校验） ----
  app.post('/admin/v1/capacity/pod-scale-events', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = podScaleEventBodySchema.safeParse(request.body);
    if (!parsed.success) throw invalidRequestBody();
    const event = await control.submitPodScaleEvent(
      adminPrincipal(request),
      { reason: parsed.data.reason, ...(parsed.data.slots !== undefined ? { slots: parsed.data.slots } : {}) },
      auditContext(request, trustedProxyCidrs)
    );
    void reply.status(201);
    return { event: capacityEventDto(event) };
  });

  return {
    stopCapacityMetrics: () => reporter?.stop(),
  };
}
