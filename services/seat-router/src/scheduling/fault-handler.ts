import type { IdentityState } from '@jupiter/contracts';

import type { IdentityRepository } from './identity-repository.js';
import type { IdentityStateEntry, IdentityStateStore } from './identity-state-store.js';
import type { SchedulingEventRepository } from './scheduling-event-repository.js';
import type { ClassificationRules, UpstreamErrorKind } from './upstream-error-classifier.js';

/**
 * 上游故障处置器（tasks.md 3.1：429 分类处置）。
 *
 * 本任务只实现 `handle429`。403 四类处置（条款冻结、认证两次确认、模型白名单禁用、
 * 人机验证隔离）与熔断联动归 3.2 后续在本类追加 `handle403`；5xx 不进本类（spec：
 * Google 5xx 不换身份、不判用完，只记录上游故障）。扩展点已留好：分类器产出的 403
 * 四类与 server_5xx kind 被 Handle429Classification 的 Extract 收窄挡在类型之外，
 * 调用方把它们传给 handle429 会直接编译失败。
 *
 * 三条 429 处置语义（brief 逐字）：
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
 * 指标契约：SchedulingMetrics 归 3.3/T9 交付，本类经注入的 IdentityRejectionMetrics
 * 最小接口消费，缺省（undefined）时跳过。按 brief 处置语义只有 quota 分支递增
 * identity_rejections{reason='429'}；rate_limited 与 unknown 不递增，后续 403 分支将以
 * reason='403' 复用同一接口。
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
  private readonly defaultQuotaCooldownMs: number;
  private readonly rateBackoffLadderMs: readonly number[];

  constructor(deps: {
    /** pool_identities 数据访问（quota 持久标记的 PG 权威）。 */
    identities: IdentityRepository;
    /** 身份状态存储；一个实例独占一条注入连接（见 identity-state-store 头注释）。 */
    store: IdentityStateStore;
    /** 调度台账事件仓库（只追加）。 */
    events: SchedulingEventRepository;
    /** 身份拒绝指标，可缺省（undefined 时跳过递增）。 */
    metrics?: IdentityRejectionMetrics;
    /** 配额类冷却兜底毫秒，默认 DEFAULT_QUOTA_COOLDOWN_MS；生产可经策略配置覆盖。 */
    defaultQuotaCooldownMs?: number;
    /** 限速退避阶梯（毫秒，按计数索引），默认 DEFAULT_RATE_BACKOFF_LADDER_MS。 */
    rateBackoffLadderMs?: readonly number[];
  }) {
    this.identities = deps.identities;
    this.store = deps.store;
    this.events = deps.events;
    this.metrics = deps.metrics;
    this.defaultQuotaCooldownMs = deps.defaultQuotaCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
    this.rateBackoffLadderMs = deps.rateBackoffLadderMs ?? DEFAULT_RATE_BACKOFF_LADDER_MS;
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
