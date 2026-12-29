import type { IdentityState } from '@jupiter/contracts';

import type { IdentityFaultRecord, IdentityFaultRecordInput } from './breaker-store.js';
import type { IdentityRepository } from './identity-repository.js';
import type { IdentityStateEntry, IdentityStateStore } from './identity-state-store.js';
import type { SchedulingEventRepository } from './scheduling-event-repository.js';
import type { IdentityCooldownMetrics } from './scheduling-metrics.js';
import type { ClassificationRules, UpstreamErrorKind } from './upstream-error-classifier.js';

/**
 * 上游故障处置器（tasks.md 3.1：429 分类处置；3.2：403 四分类、双重确认与熔断）。
 *
 * `handle429` 的三条语义（brief 逐字）：
 * - quota_429 配额类：一次判完。PG 权威标记 quotaExhausted=true 且
 *   cooldownUntil = resetTime ?? now + defaultQuotaCooldownMs（默认 7 天，design D6 兜底），
 *   Redis 状态强制写 cooldown（pod 清空，cooldown 不占槽位），事件 kind=quota_exhausted，
 *   指标 identity_rejections{reason='429'}，返回 'exhausted'。
 * - rate_limit_429 限速类：10 分钟窗口内计数（store.recordRate429，600_000ms 窗口）。
 *   窗口内第 1 次只计数：不迁移状态、不写冷却、不落事件、不递增指标，返回 'recorded'
 *  （事件 kind 全集只有本任务指定的三种，计数动作本身即「记录」）。第 2 次起（count≥2）
 *   状态强制写 rate_limited（pod 保留，限速仍占槽位），冷却截止取
 *   resetTime ?? now + 退避阶梯[count]（reset_time 优先，spec「冷却截止优先使用服务端
 *   reset_time」），事件 kind=rate_limited_cooldown，返回 'rate_limited'。
 * - unknown 未知 429：只追加事件 kind=upstream_unknown_429，返回 'recorded'。
 *   Redis 状态与 PG 一律不动（spec「未知类别只记录不误判」）。
 *
 * `handle403` 的四类处置语义（brief 逐字）：
 * - tos_403 条款类：PG tosFrozen=true（持久权威）+ Redis frozen（pod 清空）+
 *   breakers.freeze('channel:channel2') → 返回 'frozen_channel'。熔断事件
 *   kind=channel_frozen（actor、correlationId、前后状态由熔断存储落库）。
 * - auth_403 认证类：scheduling_identity_faults 无记录或 30s 宽限窗外（first_at 锚定）
 *   → 重置 confirm_count=1 → 'auth_pending'（身份保持可用，等宽限复探）；30s 内第二
 *   次确认 → confirm_count+1 且 PG enabled=false + Redis frozen → 'auth_isolated'
 *   （无自动到期，解除走 4.1 人工 API）。
 * - model_deny_403 模型白名单拒绝：upsert scheduling_model_blocks（until=now+24h）→
 *   'model_blocked'；身份与通道一律不动（spec：只把该模型对该身份标记不可用）。
 *   ctx.model 必填（封锁行的键之一），缺省属调用方接线错误，抛错不静默。
 * - human_verification_403 人机验证：身份隔离 10 分钟——PG 故障行 until=now+10min
 *   （持久记录）+ Redis rate429 冷却 10 分钟（运行期靠候选过滤的 rate429 规则挡单）；
 *   24h 窗口内存在**不同身份**的 hv 故障记录（≥1）→ breakers.freeze('pool')（事件
 *   kind=pool_breaked）→ 'pool_breaked'，否则 'hv_isolated'。
 * - server_5xx 传进来（防御性入参）→ 'ignored'：不换号、不冻结、无状态迁移、无指标
 *   （spec 红线：Google 5xx 不算身份问题）。
 *
 * 事件 kind 纪律：handle403 只经熔断存储落 channel_frozen / pool_breaked /
 * channel_restored 三种事件（brief 事件 kind 全集，与 T9 指标白名单断言对齐）；身份级
 * 处置（认证隔离、模型封锁、hv 隔离）不另造事件 kind，审计落在 PG 持久标记
 * （tos_frozen/enabled/fault 行/封锁行）与熔断事件。
 *
 * 403 依赖注入纪律：faults / breakers / modelBlocks 三个依赖只服务 handle403，均可
 * 缺省（T7 的 429 构造点不受影响）；对应分类到达而依赖未装配时抛错（接线错误必须
 * 显式暴露，不做静默降级——静默会让处置失效而派发继续打进已故障身份）。
 *
 * 指标契约：SchedulingMetrics 归 3.3/T9 交付，本类经注入的 IdentityRejectionMetrics
 * 最小接口消费，缺省（undefined）时跳过。按 brief 处置语义只有 quota 分支递增
 * identity_rejections{reason='429'}；rate_limited 与 unknown 不递增。403 四类处置都
 * 递增 reason='403'（T7 头注释预留的复用点，上游确实拒绝了该身份）；server_5xx 不递增。
 *
 * Redis 状态写入口径（与 state-reconciler 同款）：先 getState 读现值（作事件 beforeState
 * 与代次锚），再 setState 盲写 generation+1。处置写是权威接管——配额/限速处置必须赢过
 * 并发状态迁移，CAS 落空反而会把故障处置丢掉；PG 侧持久标记是最终权威，重启后由
 * reconciler 按 PG 重建。并发重复 429 的双写结果相同（幂等终态），代价是代次可能少记
 * 一次推进，可接受且与 reconciler 口径一致。
 *
 * PG 查无身份的防御分支：quota 分支若 identities.update 返回 null（身份已被并发删除），
 * 跳过 Redis 状态写（不造 reconciler 清不掉之前就扩散的幽灵键）与指标，事件照记
 * （details.identityMissingInPg=true，审计不丢），返回 'recorded'。
 *
 * rate_limit 分支不查 PG：限速是纯运行期计数处置（Redis 窗口 + 状态，PG 无对应持久
 * 标记），也不做 PG 查无身份的读侧防御——幽灵 rate429/状态键统一归 state-reconciler
 * 按 PG 清扫。
 *
 * 连接纪律：三类仓库（PG/Redis/事件）由调用方注入，本类不建连接、不关闭连接。
 */

/** 分类规则默认表（design D5 样本 + 常见文本形态）。E3 核实 GE 实际错误形态后只改配置，
 * 不改代码：生产规则应放进 scheduling_policy JSON 的 classification 键。匹配大小写不敏感，
 * 空模式会被分类器跳过。 */
export const DEFAULT_CLASSIFICATION_RULES: ClassificationRules = {
  quota429Patterns: ['RESOURCE_EXHAUSTED', 'QuotaFailure', 'quota exceeded'],
  rateLimit429Patterns: ['RATE_LIMIT_EXCEEDED', 'rate limit', 'too many requests'],
  tos403Patterns: ['terms of service', 'terms_of_service', 'account suspended', 'policy violation'],
  auth403Patterns: ['unauthenticated', 'invalid api key', 'api key not valid', 'unauthorized', 'authentication'],
  modelDeny403Patterns: [
    'not allowed to access model',
    'does not have access to model',
    'not available for',
    'model is not supported',
    'unsupported model',
  ],
  humanVerification403Patterns: ['unusual traffic', 'captcha', 'human verification', 'verify you are human'],
};

/** 限速类 429 的计数窗口：10 分钟（spec「限速类在 10 分钟窗口内达到配置次数后进入限速冷却」）。 */
export const RATE429_WINDOW_MS = 600_000;

/** 进入限速冷却的窗口内计数阈值：第 2 次（spec 场景「单次限速」只记录不冷却）。 */
export const RATE_LIMIT_COOLDOWN_THRESHOLD = 2;

/**
 * 限速冷却退避阶梯（毫秒），数组按窗口内计数索引：
 * count=2 → 5 分钟，count≥3 → 30 分钟（越界取末位）。索引 0/1 不会被用到
 * （count≥2 才触发冷却），占位 0 仅为「按次数索引」的直观对齐。E3 核实后可经配置覆盖。
 */
export const DEFAULT_RATE_BACKOFF_LADDER_MS: readonly number[] = [0, 0, 300_000, 1_800_000];

/** 配额类冷却兜底时长：7 天（design D6「退出时刻 + 7 天为兜底」，reset_time 优先）。 */
export const DEFAULT_QUOTA_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** handle429 接受的分类子集：429 两类 + unknown。403 四类与 server_5xx 在类型上进不来。 */
export type Handle429Classification = Extract<UpstreamErrorKind, 'quota_429' | 'rate_limit_429' | 'unknown'>;

/** handle429 的处置结果：exhausted=判用完，rate_limited=进入限速冷却，recorded=只记录。 */
export type Handle429Outcome = 'exhausted' | 'rate_limited' | 'recorded';

/** handle429 的调用上下文：服务端 reset_time（优先采用）、链路关联 ID 与当前毫秒（测试注入）。 */
export interface Handle429Context {
  /** 上游给出的限速/配额重置时刻；null 或缺省时按默认兜底推算。 */
  resetTime?: Date | null;
  correlationId?: string;
  /** 当前毫秒；缺省取 Date.now()，测试注入固定值保证断言稳定。 */
  nowMs?: number;
}

/** 身份拒绝指标最小接口（T9 的 SchedulingMetrics 满足该结构）；缺省时跳过递增。 */
export interface IdentityRejectionMetrics {
  incIdentityRejection(identityId: string, reason: '403' | '429'): void;
}

// ---- 403 处置（tasks.md 3.2）的常量与类型 ----

/** 认证类双重确认的宽限窗口：30 秒，锚定故障行 first_at（brief）。 */
export const AUTH_CONFIRM_WINDOW_MS = 30_000;

/** 人机验证的单身份隔离时长：10 分钟（design D5）。 */
export const HV_ISOLATION_MS = 600_000;

/** 人机验证多身份整池熔断的回看窗口：24 小时（design D5）。 */
export const HV_POOL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** model_deny_403 的模型封锁兜底时长：24 小时（brief）。 */
export const DEFAULT_MODEL_BLOCK_MS = 24 * 60 * 60 * 1000;

/** scheduling_identity_faults.fault_class 取值：认证类与人机验证类（两大计数场景）。 */
export const FAULT_CLASS_AUTH = 'auth_403';
export const FAULT_CLASS_HUMAN_VERIFICATION = 'human_verification_403';

/**
 * handle403 接受的分类子集：403 四类 + server_5xx（防御性入参，处置为 ignored）。
 * 429 两类与 unknown 在类型上进不来：429 归 handle429；未知 403 无处置语义，由调用方
 * 自行记录。
 */
export type Handle403Classification = Extract<
  UpstreamErrorKind,
  'tos_403' | 'auth_403' | 'model_deny_403' | 'human_verification_403' | 'server_5xx'
>;

/** handle403 的处置结果（brief 七元）。 */
export type Handle403Outcome =
  | 'frozen_channel'
  | 'auth_pending'
  | 'auth_isolated'
  | 'model_blocked'
  | 'hv_isolated'
  | 'pool_breaked'
  | 'ignored';

/** handle403 的调用上下文：链路关联 ID、审计动作人与当前毫秒（测试注入）。 */
export interface Handle403Context {
  correlationId?: string;
  /** 审计动作人：熔断事件（channel_frozen/pool_breaked）的 actor 字段来源。 */
  actor?: string;
  /** 当前毫秒；缺省取 Date.now()，测试注入固定值保证断言稳定。 */
  nowMs?: number;
  /** model_deny_403 处置必需：被上游拒绝的模型名（scheduling_model_blocks 的键之一）。 */
  model?: string;
}

/** 熔断冻结的最小接口（SchedulingBreakerStore 满足）；条款通道冻结与 hv 整池熔断经它落库并写审计事件。 */
export interface SchedulingBreakerFreezer {
  freeze(
    scope: 'pool' | 'channel:channel2',
    input: { reasonClass: string; correlationId?: string; actor?: string }
  ): Promise<void>;
}

/** 模型封锁写入的最小接口（ModelBlockStore 满足）；model_deny_403 处置经它 upsert 封锁行。 */
export interface ModelBlockWriter {
  upsertBlock(identityId: string, model: string, until: Date): Promise<void>;
}

/** 身份故障计数的最小接口（IdentityFaultRepository 满足）；认证双重确认与 hv 多身份熔断的计数来源。 */
export interface IdentityFaultStore {
  findByIdentityAndClass(identityId: string, faultClass: string): Promise<IdentityFaultRecord | null>;
  record(input: IdentityFaultRecordInput): Promise<void>;
  /** 窗口内（last_at > sinceMs）有过该类故障、且排除当前身份的不同身份数。 */
  countDistinctIdentities(faultClass: string, sinceMs: number, excludeIdentityId: string): Promise<number>;
}

/** 查表取退避阶梯：count 越界取末位；阶梯为空或命中项非法抛配置错误（不静默兜底）。 */
function backoffLadderMs(ladder: readonly number[], count: number): number {
  const index = Math.min(Math.max(count, 0), ladder.length - 1);
  const value = ladder[index];
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    throw new Error(`rate backoff ladder has no usable entry for count ${count}`);
  }
  return value;
}

/**
 * resetTime 入口校验（T7 遗留 minor 顺修）：非有限时间（如 new Date(NaN)）一律降级为
 * null，两个分支都按「无服务端 reset_time」走各自兜底；null/undefined 语义不变。
 */
function normalizeResetTime(resetTime: Date | null | undefined): Date | null {
  if (resetTime === null || resetTime === undefined) return null;
  return Number.isFinite(resetTime.getTime()) ? resetTime : null;
}

export class FaultHandler {
  private readonly identities: IdentityRepository;
  private readonly store: IdentityStateStore;
  private readonly events: SchedulingEventRepository;
  private readonly metrics?: IdentityRejectionMetrics;
  private readonly cooldownMetrics?: IdentityCooldownMetrics;
  private readonly defaultQuotaCooldownMs: number;
  private readonly rateBackoffLadderMs: readonly number[];
  private readonly faults?: IdentityFaultStore;
  private readonly breakers?: SchedulingBreakerFreezer;
  private readonly modelBlocks?: ModelBlockWriter;
  private readonly defaultModelBlockMs: number;

  constructor(deps: {
    /** pool_identities 数据访问（quota 持久标记的 PG 权威）。 */
    identities: IdentityRepository;
    /** 身份状态存储；一个实例独占一条注入连接（见 identity-state-store 头注释）。 */
    store: IdentityStateStore;
    /** 调度台账事件仓库（只追加）。 */
    events: SchedulingEventRepository;
    /** 身份拒绝指标，可缺省（undefined 时跳过递增）。 */
    metrics?: IdentityRejectionMetrics;
    /** 冷却迁移埋点（tasks 6.2），可缺省（undefined 时不发指标）。 */
    cooldownMetrics?: IdentityCooldownMetrics;
    /** 配额类冷却兜底毫秒，默认 DEFAULT_QUOTA_COOLDOWN_MS；生产可经策略配置覆盖。 */
    defaultQuotaCooldownMs?: number;
    /** 限速退避阶梯（毫秒，按计数索引），默认 DEFAULT_RATE_BACKOFF_LADDER_MS。 */
    rateBackoffLadderMs?: readonly number[];
    /** 身份故障计数存储，可缺省；auth_403 / human_verification_403 处置必需（缺省时到达即抛错）。 */
    faults?: IdentityFaultStore;
    /** 熔断冻结口，可缺省；tos_403 / human_verification_403 处置必需（缺省时到达即抛错）。 */
    breakers?: SchedulingBreakerFreezer;
    /** 模型封锁写入口，可缺省；model_deny_403 处置必需（缺省时到达即抛错）。 */
    modelBlocks?: ModelBlockWriter;
    /** 模型封锁兜底毫秒，默认 DEFAULT_MODEL_BLOCK_MS；生产可经策略配置覆盖。 */
    defaultModelBlockMs?: number;
  }) {
    this.identities = deps.identities;
    this.store = deps.store;
    this.events = deps.events;
    this.metrics = deps.metrics;
    this.cooldownMetrics = deps.cooldownMetrics;
    this.defaultQuotaCooldownMs = deps.defaultQuotaCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    this.rateBackoffLadderMs = deps.rateBackoffLadderMs ?? DEFAULT_RATE_BACKOFF_LADDER_MS;
    this.faults = deps.faults;
    this.breakers = deps.breakers;
    this.modelBlocks = deps.modelBlocks;
    this.defaultModelBlockMs = deps.defaultModelBlockMs ?? DEFAULT_MODEL_BLOCK_MS;
  }

  /** 按 classifyUpstreamError 的 429 判定结果处置一次 429。5xx 与 403 类不进本方法。 */
  async handle429(
    identityId: string,
    classification: Handle429Classification,
    ctx: Handle429Context = {}
  ): Promise<Handle429Outcome> {
    const nowMs = ctx.nowMs ?? Date.now();
    // resetTime 非法值在入口统一降级为 null（见 normalizeResetTime），分支内不再各自防御。
    const resetTime = normalizeResetTime(ctx.resetTime);
    if (classification === 'quota_429') return this.handleQuota429(identityId, { ...ctx, resetTime }, nowMs);
    if (classification === 'rate_limit_429') return this.handleRateLimit429(identityId, { ...ctx, resetTime }, nowMs);
    return this.handleUnknown429(identityId, ctx.correlationId);
  }

  /** 配额类：一次判完（PG 权威标记 → Redis cooldown → 事件 → 指标）。 */
  private async handleQuota429(
    identityId: string,
    ctx: Handle429Context,
    nowMs: number
  ): Promise<Handle429Outcome> {
    const cooldownUntil = ctx.resetTime ?? new Date(nowMs + this.defaultQuotaCooldownMs);
    const updated = await this.identities.update(identityId, { quotaExhausted: true, cooldownUntil });
    const existing = await this.store.getState(identityId);

    // 身份已被并发删除：不写 Redis 状态与指标（防幽灵键），事件照记，按「只记录」返回。
    if (updated === null) {
      await this.events.append({
        identityId,
        kind: 'quota_exhausted',
        correlationId: ctx.correlationId,
        beforeState: existing?.state,
        details: { classification: 'quota_429', identityMissingInPg: true },
      });
      return 'recorded';
    }

    const written = await this.writeTransition(identityId, existing, 'cooldown', { clearPod: true, nowMs });
    await this.events.append({
      identityId,
      kind: 'quota_exhausted',
      correlationId: ctx.correlationId,
      beforeState: existing?.state,
      afterState: 'cooldown',
      details: {
        classification: 'quota_429',
        resetTimeIso: ctx.resetTime?.toISOString() ?? null,
        cooldownUntilIso: cooldownUntil.toISOString(),
        // frozen 守卫跳过 Redis 写时如实标注：afterState 是 PG 权威的处置目标，Redis 视图仍为 frozen。
        ...(written ? {} : { redisWriteSkippedFrozen: true }),
      },
    });
    this.metrics?.incIdentityRejection(identityId, '429');
    // 冷却判入（tasks 6.2）：PG 权威冷却标记已落（updated !== null 保证身份存在），
    // Redis 写被 frozen 守卫跳过也如实计 enter（判入事实已成立）。
    this.cooldownMetrics?.incIdentityCooldown(identityId, 'enter');
    return 'exhausted';
  }

  /** 限速类：窗口内计数，第 2 次起进入限速冷却（reset_time 优先，否则按退避阶梯）。 */
  private async handleRateLimit429(
    identityId: string,
    ctx: Handle429Context,
    nowMs: number
  ): Promise<Handle429Outcome> {
    const snapshot = await this.store.recordRate429(identityId, RATE429_WINDOW_MS, nowMs);
    // 窗口内第 1 次只计数：状态、冷却、事件、指标全不动（spec 场景「单次限速」）。
    if (snapshot.count < RATE_LIMIT_COOLDOWN_THRESHOLD) return 'recorded';

    const backoffMs = backoffLadderMs(this.rateBackoffLadderMs, snapshot.count);
    const usedServerResetTime = ctx.resetTime !== null && ctx.resetTime !== undefined;
    const cooldownUntilMs = usedServerResetTime ? ctx.resetTime!.getTime() : nowMs + backoffMs;

    const existing = await this.store.getState(identityId);
    const written = await this.writeTransition(identityId, existing, 'rate_limited', { clearPod: false, nowMs });
    await this.store.setRate429Cooldown(identityId, cooldownUntilMs, nowMs);
    await this.events.append({
      identityId,
      kind: 'rate_limited_cooldown',
      correlationId: ctx.correlationId,
      beforeState: existing?.state,
      afterState: 'rate_limited',
      details: {
        classification: 'rate_limit_429',
        count: snapshot.count,
        windowMs: RATE429_WINDOW_MS,
        cooldownUntilMs,
        resetTimeSource: usedServerResetTime ? 'server_reset_time' : 'backoff_ladder',
        backoffLadderMs: usedServerResetTime ? null : backoffMs,
        // frozen 守卫跳过 Redis 写时如实标注（计数与冷却截止已真实落 rate429 键）。
        ...(written ? {} : { redisWriteSkippedFrozen: true }),
      },
    });
    // 冷却判入（tasks 6.2）：仅首次判入计数（count===阈值）；count>2 是退避阶梯延长
    // 冷却截止，不是新一次判入，不重复计 enter。
    if (snapshot.count === RATE_LIMIT_COOLDOWN_THRESHOLD) {
      this.cooldownMetrics?.incIdentityCooldown(identityId, 'enter');
    }
    return 'rate_limited';
  }

  /** 未知 429：只落台账事件，PG/Redis 一律不动（spec「未知类别只记录不误判」）。 */
  private async handleUnknown429(identityId: string, correlationId: string | undefined): Promise<Handle429Outcome> {
    await this.events.append({
      identityId,
      kind: 'upstream_unknown_429',
      correlationId,
      details: { classification: 'unknown' },
    });
    return 'recorded';
  }

  /** 按 classifyUpstreamError 的 403 判定结果处置一次 403。429 两类与 unknown 不进本方法；
   * server_5xx 可传入（防御性），处置为 ignored。 */
  async handle403(
    identityId: string,
    classification: Handle403Classification,
    ctx: Handle403Context = {}
  ): Promise<Handle403Outcome> {
    const nowMs = ctx.nowMs ?? Date.now();
    if (classification === 'server_5xx') return 'ignored';
    if (classification === 'tos_403') return this.handleTos403(identityId, ctx, nowMs);
    if (classification === 'auth_403') return this.handleAuth403(identityId, ctx, nowMs);
    if (classification === 'model_deny_403') return this.handleModelDeny403(identityId, ctx, nowMs);
    return this.handleHumanVerification403(identityId, ctx, nowMs);
  }

  /** 条款类：PG tosFrozen=true（权威）→ Redis frozen（pod 清空）→ 冻结 channel:channel2。 */
  private async handleTos403(
    identityId: string,
    ctx: Handle403Context,
    nowMs: number
  ): Promise<Handle403Outcome> {
    const breakers = this.requireBreakers('tos_403');
    const updated = await this.identities.update(identityId, { tosFrozen: true });
    if (updated !== null) {
      const existing = await this.store.getState(identityId);
      await this.writeTransition(identityId, existing, 'frozen', { clearPod: true, nowMs });
    }
    // PG 查无身份（并发删除）：跳过 Redis 写（防幽灵键），通道冻结照常——熔断是通道级
    // 保护动作、PG 侧无幽灵键风险，且可经 restore API 恢复。
    await breakers.freeze('channel:channel2', {
      reasonClass: 'tos_403',
      correlationId: ctx.correlationId,
      actor: ctx.actor,
    });
    this.metrics?.incIdentityRejection(identityId, '403');
    return 'frozen_channel';
  }

  /** 认证类：30s 宽限（first_at 锚定）内第二次确认才隔离；无记录或窗外重置计数只 pending。 */
  private async handleAuth403(identityId: string, ctx: Handle403Context, nowMs: number): Promise<Handle403Outcome> {
    const faults = this.requireFaults('auth_403');
    const existing = await faults.findByIdentityAndClass(identityId, FAULT_CLASS_AUTH);
    const inWindow = existing !== null && nowMs - existing.firstAt.getTime() <= AUTH_CONFIRM_WINDOW_MS;
    const now = new Date(nowMs);

    // 无记录或宽限窗外：重置计数为 1（first_at 锚点重启），身份保持可用，等宽限复探。
    if (!inWindow) {
      await faults.record({
        identityId,
        faultClass: FAULT_CLASS_AUTH,
        confirmCount: 1,
        firstAt: now,
        lastAt: now,
        until: null,
      });
      return 'auth_pending';
    }

    // 宽限窗口内第二次确认：隔离。enabled=false 是持久权威（候选过滤与 reconciler 都读它），
    // Redis frozen 是运行期视图；until 不设（无自动到期，解除走 4.1 人工 API）。
    await faults.record({
      identityId,
      faultClass: FAULT_CLASS_AUTH,
      confirmCount: existing.confirmCount + 1,
      firstAt: existing.firstAt,
      lastAt: now,
      until: null,
    });
    const updated = await this.identities.update(identityId, { enabled: false });
    if (updated !== null) {
      const state = await this.store.getState(identityId);
      await this.writeTransition(identityId, state, 'frozen', { clearPod: true, nowMs });
    }
    this.metrics?.incIdentityRejection(identityId, '403');
    return 'auth_isolated';
  }

  /** 模型白名单拒绝：只 upsert 模型封锁（until=now+24h），身份与通道一律不动。 */
  private async handleModelDeny403(
    identityId: string,
    ctx: Handle403Context,
    nowMs: number
  ): Promise<Handle403Outcome> {
    if (ctx.model === undefined || ctx.model.length === 0) {
      throw new Error('handle403 model_deny_403 requires ctx.model (scheduling_model_blocks key)');
    }
    const modelBlocks = this.requireModelBlocks('model_deny_403');
    await modelBlocks.upsertBlock(identityId, ctx.model, new Date(nowMs + this.defaultModelBlockMs));
    this.metrics?.incIdentityRejection(identityId, '403');
    return 'model_blocked';
  }

  /**
   * 人机验证：身份隔离 10 分钟（故障行 until + Redis rate429 冷却 10 分钟，运行期由候选
   * 过滤的 rate429 规则挡单）；24h 内已有**不同身份**触发过 hv → 整池熔断并返回
   * pool_breaked（隔离动作本身已先行完成）。
   */
  private async handleHumanVerification403(
    identityId: string,
    ctx: Handle403Context,
    nowMs: number
  ): Promise<Handle403Outcome> {
    // 依赖先全部校验（fail-fast）：隔离动作已落库后再发现熔断口未装配，会留下半截处置。
    const faults = this.requireFaults('human_verification_403');
    const breakers = this.requireBreakers('human_verification_403');
    const existing = await faults.findByIdentityAndClass(identityId, FAULT_CLASS_HUMAN_VERIFICATION);
    const now = new Date(nowMs);
    // 故障行累计：confirm_count 递增（hv 无双重确认，计数只作审计），first_at 保留首次。
    await faults.record({
      identityId,
      faultClass: FAULT_CLASS_HUMAN_VERIFICATION,
      confirmCount: (existing?.confirmCount ?? 0) + 1,
      firstAt: existing?.firstAt ?? now,
      lastAt: now,
      until: new Date(nowMs + HV_ISOLATION_MS),
    });
    // rate429 冷却 10 分钟 = 运行期隔离；候选过滤的 rate429 规则按 cooldownUntilMs > now 排除。
    await this.store.setRate429Cooldown(identityId, nowMs + HV_ISOLATION_MS, nowMs);
    this.metrics?.incIdentityRejection(identityId, '403');

    // 整池熔断判定：24h 窗口内排除当前身份后仍有 hv 触发者（≥1 个不同身份）。
    const otherCount = await faults.countDistinctIdentities(
      FAULT_CLASS_HUMAN_VERIFICATION,
      nowMs - HV_POOL_WINDOW_MS,
      identityId
    );
    if (otherCount >= 1) {
      await breakers.freeze('pool', {
        reasonClass: 'human_verification_403',
        correlationId: ctx.correlationId,
        actor: ctx.actor,
      });
      return 'pool_breaked';
    }
    return 'hv_isolated';
  }

  /** 403 依赖缺省防御：对应分类到达而依赖未装配属接线错误，抛错显式暴露（不做静默降级）。 */
  private requireFaults(classification: 'auth_403' | 'human_verification_403'): IdentityFaultStore {
    if (this.faults === undefined) {
      throw new Error(`FaultHandler missing faults dependency required for ${classification}`);
    }
    return this.faults;
  }

  private requireBreakers(classification: 'tos_403' | 'human_verification_403'): SchedulingBreakerFreezer {
    if (this.breakers === undefined) {
      throw new Error(`FaultHandler missing breakers dependency required for ${classification}`);
    }
    return this.breakers;
  }

  private requireModelBlocks(classification: 'model_deny_403'): ModelBlockWriter {
    if (this.modelBlocks === undefined) {
      throw new Error(`FaultHandler missing modelBlocks dependency required for ${classification}`);
    }
    return this.modelBlocks;
  }

  /**
   * 权威接管式状态迁移：读到的现值之上盲写 generation+1（口径与 state-reconciler 的
   * forceWriteState 一致，理由见类头注释「Redis 状态写入口径」）。
   * clearPod=true 用于迁移到不占槽位的状态（cooldown）；rate_limited 仍占槽位，pod 保留。
   * 返回 false = 命中 frozen 守卫（T7 遗留 minor 顺修）：frozen 是非槽位终态（条款冻结、
   * 停用、管理员锁定），不被 429 处置写覆盖回 cooldown/rate_limited——覆盖会产生
   * 「冻结身份占槽位」的运行期视图。跳过 Redis 写时 PG 处置标记照常生效、事件照记，
   * 调用方以 details.redisWriteSkippedFrozen 标注 Redis 实际未迁移；Redis 视图由
   * reconciler 按 PG 重建（frozen 优先级最高，重建即回 frozen）。
   */
  private async writeTransition(
    identityId: string,
    existing: IdentityStateEntry | null,
    nextState: IdentityState,
    opts: { clearPod: boolean; nowMs: number }
  ): Promise<boolean> {
    if (existing?.state === 'frozen') return false;
    const entry: IdentityStateEntry = {
      state: nextState,
      pod: opts.clearPod ? null : (existing?.pod ?? null),
      generation: (existing?.generation ?? 0) + 1,
      updatedAtMs: opts.nowMs,
    };
    await this.store.setState(identityId, entry);
    return true;
  }
}
