import { Counter, Gauge, type Registry } from 'prom-client';

import {
  IDENTITY_STATE_VALUES,
  findMetricDefinition,
  identityStateLabelSchema,
  metricNameSchema,
  type IdentityState,
} from '@jupiter/contracts';

import type { IdentityRepository } from './identity-repository.js';
import type { IdentityStateStore } from './identity-state-store.js';
import type { SchedulingEventRepository } from './scheduling-event-repository.js';

/**
 * 调度指标（tasks.md 3.3 / brief Task 9）：身份七态 gauge 与身份拒绝计数。
 *
 * 命名纪律（与 src/observability/metrics.ts 同款）：两个指标名全部取自
 * shared/contracts 的 METRIC_CATALOG 注册表，服务内不私造 jupiter_ 新指标名
 * （增补需走 OpenSpec 契约变更）；构造时逐名过 metricNameSchema 并对照注册表
 * fail-fast，同时校验注册表声明的标签与本类使用的标签一致，契约漂移在构造即暴露。
 *
 * jupiter_identity_state_count（gauge，label=state）：observeIdentityStates 逐身份
 * 读 Redis 七态并聚合各 state 计数。枚举权威是 contracts 的 IDENTITY_STATE_VALUES
 * （七态：reserve/cold/warm_idle/busy/rate_limited/cooldown/frozen）；每次观测对七个
 * state 全量 set（出现过的 state 写实际计数，未出现的 state 写 0）——全量覆盖而非
 * 增量，身份状态迁移或身份删除后的旧值不会残留成僵尸序列。
 *
 * 枚举口径（裁定，见测试同款断言）：身份数据面是「PG 登记 × Redis 运行态」，
 * 身份清单以 identities.list()（PG 登记）为枚举权威——已从 PG 删除的身份的残留
 * Redis 键不计数（幽灵键由 state-reconciler 清扫，指标如实反映登记库存的运行态）；
 * PG 已登记但 Redis 尚无状态键的身份（未播种/键被清）不落入任何 state（播种前
 * 它不属于七态中任何一态，reserve 是播种动作的结果而非缺省推断）。
 *
 * jupiter_identity_rejections_total（counter，labels=identity_id/reason）：
 * incIdentityRejection 供 FaultHandler 的注入点（IdentityRejectionMetrics 结构）。
 * reason 只允许 '403' | '429'：类型收窄是第一道闸（TS 调用方传不进其他值），
 * 运行时校验是第二道闸（JS 调用方或未来接线方传错值直接抛错，绝不静默造出
 * 越界 reason 序列——注册表声明 reason 取 403/429 子集，越界值违反契约标签语义）。
 * 5xx 不递增本指标（spec 红线：Google 5xx 不算身份问题，FaultHandler 对
 * server_5xx 的处置是 ignored 且不递增），本类对 5xx 无对应指标（注册表无
 * 上游 5xx 指标条目，增补需契约变更）。
 *
 * events 依赖（brief 构造签名逐字保留）：本类当前不消费事件仓库——熔断/恢复
 * 审计事件（channel_frozen/channel_restored/pool_breaked）由 SchedulingBreakerStore
 * （T8）落库，指标观测本身不写事件。依赖位保留使装配点可直接传入完整依赖形状，
 * 未来若指标需联动台账（如观测摘要事件）不必改构造签名。
 *
 * 连接纪律：Registry 与数据面依赖（PG 身份清单、Redis 状态存储）全部由调用方
 * 注入，本类不建连接、不关闭连接、不持有观测间的本地状态。
 */

/** 五个注册指标的常量名；构造时对照契约注册表校验。 */
export const SCHEDULING_METRIC_NAMES = {
  /** 各状态身份数（gauge，label=state，七态枚举值）。 */
  identityStateCount: 'jupiter_identity_state_count',
  /** 按身份统计的 403 与 429 次数（counter，labels=identity_id/reason）。 */
  identityRejectionsTotal: 'jupiter_identity_rejections_total',
  /** 身份冷却状态迁移（counter，labels=identity_id/direction；tasks 6.2）。 */
  identityCooldownTotal: 'jupiter_identity_cooldown_total',
  /** 粘滞重绑定（counter，labels=reason；tasks 6.2）。 */
  stickyRebindsTotal: 'jupiter_sticky_rebinds_total',
  /** 熔断与恢复迁移（counter，labels=scope/direction；tasks 6.2）。 */
  breakerTransitionsTotal: 'jupiter_breaker_transitions_total',
} as const;

/** incIdentityRejection 允许的拒绝原因：与契约注册表声明的 403/429 子集一致。 */
export type IdentityRejectionReason = '403' | '429';

/** 冷却迁移方向白名单：enter=故障处置判入冷却，exit=冷却截止到期恢复。 */
export const IDENTITY_COOLDOWN_DIRECTIONS = ['enter', 'exit'] as const;
export type IdentityCooldownDirection = (typeof IDENTITY_COOLDOWN_DIRECTIONS)[number];

/**
 * 粘滞重绑定指标的 reason 白名单：与 sticky_rebind 审计事件的实际取值同源——
 * REBIND_ELIGIBLE_REASONS（dispatch-service 的排除原因子集）+ binding_dangling
 * （悬挂绑定修复）。StickyManager 发埋点前按本白名单过滤（未知 reason 只记
 * 事件不进指标，保证标签基数有界）；本类再校验一次作为第二道闸。
 */
export const STICKY_REBIND_METRIC_REASONS = [
  'binding_dangling',
  'state_frozen',
  'tos_frozen',
  'disabled',
  'quota_exhausted',
] as const;

/** 熔断迁移方向白名单：open=判入熔断/冻结，restore=恢复。 */
export const BREAKER_TRANSITION_DIRECTIONS = ['open', 'restore'] as const;
export type BreakerTransitionDirection = (typeof BREAKER_TRANSITION_DIRECTIONS)[number];

/** reason 的运行时白名单（第二道闸的判定来源）。 */
const ALLOWED_REJECTION_REASONS: readonly string[] = ['403', '429'];

/** SchedulingMetrics 的构造依赖；identities/store 取最小结构面，测试可用桩实现。 */
export interface SchedulingMetricsDeps {
  /** Prometheus 注册表（prom-client Registry）：生产传 ServiceMetrics.registry 使
   * 调度指标与既有指标同口输出；测试传独立 Registry 做隔离。 */
  registry: Registry;
  /** PG 身份库存的最小读取面（list 是 gauge 的枚举权威）。 */
  identities: Pick<IdentityRepository, 'list'>;
  /** 身份状态存储的最小读取面（getState 逐身份读七态）。 */
  store: Pick<IdentityStateStore, 'getState'>;
  /** 调度台账事件仓库；本类当前不消费（见类头注释），brief 构造签名预留位。 */
  events?: SchedulingEventRepository;
}

export class SchedulingMetrics {
  private readonly identities: SchedulingMetricsDeps['identities'];
  private readonly store: SchedulingMetricsDeps['store'];
  private readonly identityStateCount: Gauge<string>;
  private readonly identityRejections: Counter<string>;
  private readonly identityCooldown: Counter<string>;
  private readonly stickyRebinds: Counter<string>;
  private readonly breakerTransitions: Counter<string>;
  /** brief 构造签名预留位（当前不消费，见类头注释）。 */
  private readonly events?: SchedulingEventRepository;

  constructor(deps: SchedulingMetricsDeps) {
    // 契约守护第一层：名字必须已登记（未登记名直接抛错，防止私造名悄悄上线）。
    for (const name of Object.values(SCHEDULING_METRIC_NAMES)) {
      if (!metricNameSchema.safeParse(name).success || findMetricDefinition(name) === undefined) {
        throw new Error(`metric ${name} is not registered in @jupiter/contracts METRIC_CATALOG`);
      }
    }
    // 契约守护第二层：注册表声明的标签必须与本类实际使用的标签一致（漂移即抛错）。
    const stateDef = findMetricDefinition(SCHEDULING_METRIC_NAMES.identityStateCount);
    const rejectionsDef = findMetricDefinition(SCHEDULING_METRIC_NAMES.identityRejectionsTotal);
    if (stateDef === undefined || rejectionsDef === undefined) {
      throw new Error('scheduling metric definitions disappeared from METRIC_CATALOG');
    }
    if (stateDef.labels.join(',') !== 'state') {
      throw new Error(`jupiter_identity_state_count labels drifted in METRIC_CATALOG: ${stateDef.labels.join(',')}`);
    }
    if (rejectionsDef.labels.join(',') !== 'identity_id,reason') {
      throw new Error(
        `jupiter_identity_rejections_total labels drifted in METRIC_CATALOG: ${rejectionsDef.labels.join(',')}`
      );
    }
    const cooldownDef = findMetricDefinition(SCHEDULING_METRIC_NAMES.identityCooldownTotal);
    const rebindDef = findMetricDefinition(SCHEDULING_METRIC_NAMES.stickyRebindsTotal);
    const breakerDef = findMetricDefinition(SCHEDULING_METRIC_NAMES.breakerTransitionsTotal);
    if (cooldownDef === undefined || rebindDef === undefined || breakerDef === undefined) {
      throw new Error('scheduling policy metric definitions disappeared from METRIC_CATALOG');
    }
    if (cooldownDef.labels.join(',') !== 'identity_id,direction') {
      throw new Error(
        `jupiter_identity_cooldown_total labels drifted in METRIC_CATALOG: ${cooldownDef.labels.join(',')}`
      );
    }
    if (rebindDef.labels.join(',') !== 'reason') {
      throw new Error(`jupiter_sticky_rebinds_total labels drifted in METRIC_CATALOG: ${rebindDef.labels.join(',')}`);
    }
    if (breakerDef.labels.join(',') !== 'scope,direction') {
      throw new Error(
        `jupiter_breaker_transitions_total labels drifted in METRIC_CATALOG: ${breakerDef.labels.join(',')}`
      );
    }

    this.identities = deps.identities;
    this.store = deps.store;
    this.identityStateCount = new Gauge({
      name: SCHEDULING_METRIC_NAMES.identityStateCount,
      help: '各状态身份数，state 取七态枚举值',
      labelNames: ['state'],
      registers: [deps.registry],
    });
    this.identityRejections = new Counter({
      name: SCHEDULING_METRIC_NAMES.identityRejectionsTotal,
      help: '按身份统计的 403 与 429 次数，reason 取 403/429 子集',
      labelNames: ['identity_id', 'reason'],
      registers: [deps.registry],
    });
    this.identityCooldown = new Counter({
      name: SCHEDULING_METRIC_NAMES.identityCooldownTotal,
      help: '身份冷却状态迁移计数，direction 取 enter/exit',
      labelNames: ['identity_id', 'direction'],
      registers: [deps.registry],
    });
    this.stickyRebinds = new Counter({
      name: SCHEDULING_METRIC_NAMES.stickyRebindsTotal,
      help: '粘滞重绑定计数，reason 取重绑定原因白名单',
      labelNames: ['reason'],
      registers: [deps.registry],
    });
    this.breakerTransitions = new Counter({
      name: SCHEDULING_METRIC_NAMES.breakerTransitionsTotal,
      help: '熔断与恢复迁移计数，scope 取 pool/channel，direction 取 open/restore',
      labelNames: ['scope', 'direction'],
      registers: [deps.registry],
    });
    this.events = deps.events;
  }

  /**
   * 观测一次全池身份状态：逐身份读 Redis 七态，聚合各 state 计数后全量 set gauge。
   * 七个 state 每次都写（含 0），观测前后状态分布的变化不会留下旧值序列。
   * nowMs 为 brief 接口预留参数：当前聚合与时间无关（七态计数不含陈旧度判定），
   * 保留参数位使未来加「陈旧态归并」类语义时不必改调用方。
   */
  async observeIdentityStates(nowMs?: number): Promise<void> {
    void nowMs;
    const records = await this.identities.list();
    const counts = new Map<IdentityState, number>(IDENTITY_STATE_VALUES.map((state) => [state, 0]));
    for (const record of records) {
      const entry = await this.store.getState(record.identityId);
      // PG 已登记但 Redis 无状态键（未播种/键被清）：不落入任何 state（见类头注释枚举口径）。
      if (entry === null) continue;
      // 防御：store 契约保证返回合法七态，这里仍校验一次——越界值绝不进 gauge 标签
      //（标签值是序列基数边界，一个越界 state 就是一条无法告警的孤儿序列）。
      const parsed = identityStateLabelSchema.safeParse(entry.state);
      if (!parsed.success) continue;
      counts.set(parsed.data, (counts.get(parsed.data) ?? 0) + 1);
    }
    for (const [state, count] of counts) {
      this.identityStateCount.set({ state }, count);
    }
  }

  /**
   * 递增一次身份拒绝计数（FaultHandler 注入点，IdentityRejectionMetrics 结构）。
   * reason 双闸：编译期类型收窄 + 运行时白名单校验，越界值抛错不静默；
   * identity_id 为空串时抛错（空标签值只会造出无法归因的序列）。
   */
  incIdentityRejection(identityId: string, reason: IdentityRejectionReason): void {
    if (!ALLOWED_REJECTION_REASONS.includes(reason)) {
      throw new Error(`identity rejection reason must be '403' or '429', got '${String(reason)}'`);
    }
    if (identityId.length === 0) {
      throw new Error('identity rejection requires a non-empty identity_id label value');
    }
    this.identityRejections.inc({ identity_id: identityId, reason });
  }

  /**
   * 冷却状态迁移计数（tasks 6.2）。配额类判入与限速类判入都计 enter（spec 语境
   * 「限速冷却/配额冷却」同属冷却机制族）；exit 当前只有限速冷却到期迁回
   * （reconciler rate_limit_recovered）一个既有机制——配额 7 天冷却的到期预热恢复
   * 属 tasks 5.3（BLOCKED-ON-E3），落地后在此口径上追加 exit 发埋点。
   * 启动恢复（reconciler 按 PG 权威重写 cooldown）不算迁移，不发本指标（每次重启
   * 都会重写，计进去会让同一判入被重复计数）。
   */
  incIdentityCooldown(identityId: string, direction: IdentityCooldownDirection): void {
    if (!IDENTITY_COOLDOWN_DIRECTIONS.includes(direction)) {
      throw new Error(`identity cooldown direction must be 'enter' or 'exit', got '${String(direction)}'`);
    }
    if (identityId.length === 0) {
      throw new Error('identity cooldown requires a non-empty identity_id label value');
    }
    this.identityCooldown.inc({ identity_id: identityId, direction });
  }

  /**
   * 粘滞重绑定计数（tasks 6.2）。reason 越界抛错（第二道闸）：调用方 StickyManager
   * 已按 STICKY_REBIND_METRIC_REASONS 过滤，越界到达这里说明词汇表漂移，宁可抛错
   * 也不静默造出无界标签值。
   */
  incStickyRebind(reason: string): void {
    if (!(STICKY_REBIND_METRIC_REASONS as readonly string[]).includes(reason)) {
      throw new Error(`sticky rebind reason '${reason}' is outside the metric whitelist`);
    }
    this.stickyRebinds.inc({ reason });
  }

  /**
   * 熔断/恢复迁移计数（tasks 6.2）。scope 归一：'pool' 原样；'channel:*' 归一为
   * 'channel'（当前仅 channel2 一个通道，通道维度区分留给后续多通道契约增补）；
   * 其他形态抛错，绝不把任意 scope 串放进标签基数。
   */
  incBreakerTransition(scope: string, direction: BreakerTransitionDirection): void {
    if (!BREAKER_TRANSITION_DIRECTIONS.includes(direction)) {
      throw new Error(`breaker transition direction must be 'open' or 'restore', got '${String(direction)}'`);
    }
    const scopeLabel = scope === 'pool' ? 'pool' : /^channel:/.test(scope) ? 'channel' : null;
    if (scopeLabel === null) {
      throw new Error(`breaker transition scope '${scope}' is outside the metric whitelist`);
    }
    this.breakerTransitions.inc({ scope: scopeLabel, direction });
  }
}

/** 冷却迁移埋点最小端口（SchedulingMetrics 满足；消费者按结构面依赖）。 */
export interface IdentityCooldownMetrics {
  incIdentityCooldown(identityId: string, direction: IdentityCooldownDirection): void;
}

/** 粘滞重绑定埋点最小端口。 */
export interface StickyRebindMetrics {
  incStickyRebind(reason: string): void;
}

/** 熔断迁移埋点最小端口。 */
export interface BreakerTransitionMetrics {
  incBreakerTransition(scope: string, direction: BreakerTransitionDirection): void;
}
