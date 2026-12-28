import { Counter, type Registry } from 'prom-client';

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';

/**
 * 调度可靠性指标（harden-dispatch-state-machine tasks.md 2.2，design D7）：
 * 对账轮次/动作、租约续期/清理、事件清理与粘滞续期六个 counter。
 *
 * 命名纪律（与 scheduling-metrics.ts 同款）：指标名全部取自 shared/contracts 的
 * METRIC_CATALOG 注册表，服务内不私造 jupiter_ 新指标名（增补需走 OpenSpec 契约变更）；
 * 构造时逐名过 metricNameSchema 并对照 findMetricDefinition fail-fast，同时校验注册表
 * 声明的标签与本类使用的标签一致，契约漂移在构造即暴露。
 *
 * 标签值双闸（仿 SchedulingMetrics 的 reason 处理）：action/result/trigger 用 TS 联合
 * 类型收窄调用方（第一道闸），运行时白名单校验拦截 JS 调用方或未来接线方传错值
 * （第二道闸，越界值抛错不静默——注册表只冻结标签名，取值白名单在本类与契约描述一致）。
 *
 * 计数语义（design D7 表）：rounds 按「成功跑完一轮」+1；actions 按身份级动作次数 +1；
 * lease_renewals 按续期尝试结果各 +1；lease_cleanup 按实际删除的 field 数递增（不是
 * 按事务次数）；event_prune 按删除事件行数递增；sticky_renewals 按续期结果 +1。
 *
 * 连接纪律：Registry 由调用方注入，本类不建连接、不持有观测间的本地状态。
 */

/** 六个注册指标的常量名；构造时对照契约注册表校验。 */
export const DISPATCH_RELIABILITY_METRIC_NAMES = {
  /** 完成的对账轮次（首轮与周期轮，成功跑完一轮 +1）。 */
  reconcileRoundsTotal: 'jupiter_dispatch_reconcile_rounds_total',
  /** 对账身份级动作数（labels=action）。 */
  reconcileActionsTotal: 'jupiter_dispatch_reconcile_actions_total',
  /** 回合租约续期结果计数（labels=result）。 */
  leaseRenewalsTotal: 'jupiter_dispatch_lease_renewals_total',
  /** 惰性清理删除的过期租约 field 数（labels=trigger）。 */
  leaseCleanupTotal: 'jupiter_dispatch_lease_cleanup_total',
  /** 事件保留期清理删除的事件行数。 */
  eventPruneTotal: 'jupiter_dispatch_event_prune_total',
  /** 粘滞绑定命中续期结果计数（labels=result）。 */
  stickyRenewalsTotal: 'jupiter_sticky_renewals_total',
} as const;

/** 对账动作白名单：design D7（dead_pod_reset/rate_limit_recovered/orphan_removed）。 */
export const RECONCILE_ACTIONS = ['dead_pod_reset', 'rate_limit_recovered', 'orphan_removed'] as const;
export type ReconcileAction = (typeof RECONCILE_ACTIONS)[number];

/** 租约续期结果白名单：design D3（renewed/lost/failed）。 */
export const LEASE_RENEWAL_RESULTS = ['renewed', 'lost', 'failed'] as const;
export type LeaseRenewalResult = (typeof LEASE_RENEWAL_RESULTS)[number];

/** 惰性清理触发来源白名单：design D5（acquire/release）。 */
export const LEASE_CLEANUP_TRIGGERS = ['acquire', 'release'] as const;
export type LeaseCleanupTrigger = (typeof LEASE_CLEANUP_TRIGGERS)[number];

/** 粘滞续期结果白名单：design D4（renewed/failed）。 */
export const STICKY_RENEWAL_RESULTS = ['renewed', 'failed'] as const;
export type StickyRenewalResult = (typeof STICKY_RENEWAL_RESULTS)[number];

/** 构造依赖：Prometheus 注册表（生产传 ServiceMetrics.registry，测试传独立 Registry）。 */
export interface DispatchReliabilityMetricsDeps {
  registry: Registry;
}

export class DispatchReliabilityMetrics {
  private readonly reconcileRounds: Counter<string>;
  private readonly reconcileActions: Counter<string>;
  private readonly leaseRenewals: Counter<string>;
  private readonly leaseCleanup: Counter<string>;
  private readonly eventPrune: Counter<string>;
  private readonly stickyRenewals: Counter<string>;

  constructor(deps: DispatchReliabilityMetricsDeps) {
    // 契约守护第一层：名字必须已登记（未登记名直接抛错，防止私造名悄悄上线）。
    for (const name of Object.values(DISPATCH_RELIABILITY_METRIC_NAMES)) {
      if (!metricNameSchema.safeParse(name).success || findMetricDefinition(name) === undefined) {
        throw new Error(`metric ${name} is not registered in @jupiter/contracts METRIC_CATALOG`);
      }
    }
    // 契约守护第二层：注册表声明的标签必须与本类实际使用的标签一致（漂移即抛错）。
    const expectedLabels: Readonly<Record<string, readonly string[]>> = {
      [DISPATCH_RELIABILITY_METRIC_NAMES.reconcileRoundsTotal]: [],
      [DISPATCH_RELIABILITY_METRIC_NAMES.reconcileActionsTotal]: ['action'],
      [DISPATCH_RELIABILITY_METRIC_NAMES.leaseRenewalsTotal]: ['result'],
      [DISPATCH_RELIABILITY_METRIC_NAMES.leaseCleanupTotal]: ['trigger'],
      [DISPATCH_RELIABILITY_METRIC_NAMES.eventPruneTotal]: [],
      [DISPATCH_RELIABILITY_METRIC_NAMES.stickyRenewalsTotal]: ['result'],
    };
    for (const [name, labels] of Object.entries(expectedLabels)) {
      const definition = findMetricDefinition(name);
      if (definition === undefined) {
        throw new Error('reliability metric definitions disappeared from METRIC_CATALOG');
      }
      if (definition.labels.join(',') !== labels.join(',')) {
        throw new Error(`${name} labels drifted in METRIC_CATALOG: ${definition.labels.join(',')}`);
      }
    }

    this.reconcileRounds = new Counter({
      name: DISPATCH_RELIABILITY_METRIC_NAMES.reconcileRoundsTotal,
      help: '完成的调度状态对账轮次（首轮与周期轮，成功跑完一轮 +1）',
      registers: [deps.registry],
    });
    this.reconcileActions = new Counter({
      name: DISPATCH_RELIABILITY_METRIC_NAMES.reconcileActionsTotal,
      help: '对账身份级动作数，action 白名单 dead_pod_reset/rate_limit_recovered/orphan_removed',
      labelNames: ['action'],
      registers: [deps.registry],
    });
    this.leaseRenewals = new Counter({
      name: DISPATCH_RELIABILITY_METRIC_NAMES.leaseRenewalsTotal,
      help: '回合租约续期结果计数，result 白名单 renewed/lost/failed',
      labelNames: ['result'],
      registers: [deps.registry],
    });
    this.leaseCleanup = new Counter({
      name: DISPATCH_RELIABILITY_METRIC_NAMES.leaseCleanupTotal,
      help: '惰性清理删除的过期租约 field 数，trigger 白名单 acquire/release',
      labelNames: ['trigger'],
      registers: [deps.registry],
    });
    this.eventPrune = new Counter({
      name: DISPATCH_RELIABILITY_METRIC_NAMES.eventPruneTotal,
      help: '调度事件保留期清理删除的事件行数',
      registers: [deps.registry],
    });
    this.stickyRenewals = new Counter({
      name: DISPATCH_RELIABILITY_METRIC_NAMES.stickyRenewalsTotal,
      help: '粘滞绑定命中续期结果计数，result 白名单 renewed/failed',
      labelNames: ['result'],
      registers: [deps.registry],
    });
  }

  /** 对账成功跑完一轮（首轮与周期轮）。 */
  incReconcileRound(): void {
    this.reconcileRounds.inc();
  }

  /** 对账身份级动作 +1（action 双闸：类型收窄 + 运行时白名单）。 */
  incReconcileAction(action: ReconcileAction): void {
    this.assertWhitelist(RECONCILE_ACTIONS, action, 'reconcile action');
    this.reconcileActions.inc({ action });
  }

  /** 租约续期结果 +1。 */
  incLeaseRenewal(result: LeaseRenewalResult): void {
    this.assertWhitelist(LEASE_RENEWAL_RESULTS, result, 'lease renewal result');
    this.leaseRenewals.inc({ result });
  }

  /** 惰性清理删除的过期 field 数按触发来源累加（deleted 为本次实际删除数）。 */
  incLeaseCleanup(trigger: LeaseCleanupTrigger, deleted: number): void {
    this.assertWhitelist(LEASE_CLEANUP_TRIGGERS, trigger, 'lease cleanup trigger');
    if (!Number.isInteger(deleted) || deleted < 0) {
      throw new Error(`lease cleanup deleted count must be a non-negative integer, got '${String(deleted)}'`);
    }
    if (deleted === 0) return;
    this.leaseCleanup.inc({ trigger }, deleted);
  }

  /** 事件保留期清理删除行数累加。 */
  incEventPrune(deleted: number): void {
    if (!Number.isInteger(deleted) || deleted < 0) {
      throw new Error(`event prune deleted count must be a non-negative integer, got '${String(deleted)}'`);
    }
    if (deleted === 0) return;
    this.eventPrune.inc(deleted);
  }

  /** 粘滞续期结果 +1。 */
  incStickyRenewal(result: StickyRenewalResult): void {
    this.assertWhitelist(STICKY_RENEWAL_RESULTS, result, 'sticky renewal result');
    this.stickyRenewals.inc({ result });
  }

  /** 运行时白名单第二道闸：越界标签值抛错不静默（绝不产出孤儿序列）。 */
  private assertWhitelist(allowed: readonly string[], value: string, kind: string): void {
    if (!allowed.includes(value)) {
      throw new Error(`${kind} must be one of [${allowed.join(', ')}], got '${String(value)}'`);
    }
  }
}
