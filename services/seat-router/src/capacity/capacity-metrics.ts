import { Counter, Gauge, type Registry } from 'prom-client';

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';

import type { CapacitySnapshot } from './capacity-snapshot-service.js';

/**
 * 容量指标观测（add-capacity-control tasks.md 2.3 指标半边 / brief Task 2）。
 *
 * 命名纪律与 SchedulingMetrics 同款（镜像两层守护）：五个指标名全部取自
 * shared/contracts METRIC_CATALOG 的 §12.2 容量行与 complete-capacity-runtime 登记，
 * 服务内不私造 jupiter_ 新指标名（增补需走 OpenSpec 契约变更）；构造时逐名过
 * metricNameSchema 并对照注册表 fail-fast，同时校验注册表声明的标签与本类使用的标签
 * 一致，契约漂移在构造即暴露。
 *
 * 四个 gauge 的写入语义（brief 裁定）：
 * - jupiter_slot_capacity（label=pod）：每次观测先 reset 清空全部标签序列再逐 pod
 *   set（0 槽位的 pod 也出序列）——全量覆盖而非增量，观测间 pod 下线后旧序列
 *   不残留成僵尸序列。
 * - jupiter_active_target：snapshot.activeTarget=null（config 未初始化）时 set 0
 *   而非保留旧值。序列连续归 0，告警面不读陈旧目标值；「config 未初始化」的
 *   事实由快照的 activeTarget=null 承载，下游按 null 判定而非按注记猜。
 * - jupiter_queue_depth：快照 queueDepth 直传（当前队列子系统未接线，源为桩，
 *   由快照 dataQuality.queue 注记）。
 * - jupiter_slot_utilization：快照 slotUtilization 直传；null（在岗上限和为 0）
 *   时 set 0（brief 裁定），空池不产生 NaN 序列。
 *
 * 本类不观测 jupiter_dispatch_wait_ms（已登记但属排队子系统接线的直方图，本任务
 * 只有 dispatchWaitP95Ms 快照字段），构造校验只覆盖本类实际写入的四个名字。
 *
 * 连接纪律：Registry 由调用方注入（生产传 ServiceMetrics.registry 使容量指标与
 * 既有指标同口输出；测试传独立 Registry 做隔离），本类不建连接、不关闭连接、
 * 不持有观测间本地状态（观测函数以 reset+set 全量覆盖，无跨观测累加）。
 */

/** 五个注册指标的常量名；构造时对照契约注册表校验。 */
export const CAPACITY_METRIC_NAMES = {
  /** 各 Pod 物理槽位容量（gauge，label=pod）。 */
  slotCapacity: 'jupiter_slot_capacity',
  /** 实际激活身份数（gauge，无标签；与物理槽位分离，ADR-009）。 */
  activeTarget: 'jupiter_active_target',
  /** 调度排队深度（gauge，无标签）。 */
  queueDepth: 'jupiter_queue_depth',
  /** 槽位利用率（gauge，无标签）。 */
  slotUtilization: 'jupiter_slot_utilization',
  /** 排空候选排除计数（counter，无标签；complete-capacity-runtime #32）。 */
  drainExcludedTotal: 'jupiter_drain_excluded_total',
} as const;

/** 本类五个名字的预期标签（必须与 METRIC_CATALOG 声明一致，漂移即抛错）。 */
const EXPECTED_LABELS: Readonly<Record<string, readonly string[]>> = {
  [CAPACITY_METRIC_NAMES.slotCapacity]: ['pod'],
  [CAPACITY_METRIC_NAMES.activeTarget]: [],
  [CAPACITY_METRIC_NAMES.queueDepth]: [],
  [CAPACITY_METRIC_NAMES.slotUtilization]: [],
  [CAPACITY_METRIC_NAMES.drainExcludedTotal]: [],
};

/**
 * 契约守护两层校验（构造与单测共用）：名字必须已登记，且注册表声明的标签必须
 * 与本类使用的预期一致。导出为独立函数的原因：构造函数的名册固定，单测要验证
 * 「未登记名抛错」「标签漂移抛错」路径需直接调用同一校验逻辑，保证测的就是
 * 构造走的代码。
 */
export function assertRegisteredCapacityMetric(name: string, expectedLabels: readonly string[]): void {
  // 第一层：名字必须已登记（未登记名直接抛错，防止私造名悄悄上线）。
  if (!metricNameSchema.safeParse(name).success || findMetricDefinition(name) === undefined) {
    throw new Error(`metric ${name} is not registered in @jupiter/contracts METRIC_CATALOG`);
  }
  const def = findMetricDefinition(name);
  if (def === undefined) {
    throw new Error(`metric ${name} definition disappeared from METRIC_CATALOG`);
  }
  // 第二层：注册表声明的标签与本类使用的标签一致（漂移即抛错）。
  if (def.labels.join(',') !== expectedLabels.join(',')) {
    throw new Error(`${name} labels drifted in METRIC_CATALOG: ${def.labels.join(',')}`);
  }
}

/** CapacityMetrics 的构造依赖；Registry 由调用方注入。 */
export interface CapacityMetricsDeps {
  /** Prometheus 注册表（prom-client Registry）。 */
  registry: Registry;
}

export class CapacityMetrics {
  private readonly slotCapacity: Gauge<string>;
  private readonly activeTarget: Gauge<string>;
  private readonly queueDepth: Gauge<string>;
  private readonly slotUtilization: Gauge<string>;
  private readonly drainExcludedTotal: Counter<string>;

  constructor(deps: CapacityMetricsDeps) {
    // 契约守护：五个名字逐条过两层校验（未登记名与标签漂移都在构造即抛错）。
    for (const [name, labels] of Object.entries(EXPECTED_LABELS)) {
      assertRegisteredCapacityMetric(name, labels);
    }

    this.slotCapacity = new Gauge({
      name: CAPACITY_METRIC_NAMES.slotCapacity,
      help: '各 Pod 物理槽位容量',
      labelNames: ['pod'],
      registers: [deps.registry],
    });
    this.activeTarget = new Gauge({
      name: CAPACITY_METRIC_NAMES.activeTarget,
      help: '实际激活身份数（与物理槽位分离，ADR-009）',
      registers: [deps.registry],
    });
    this.queueDepth = new Gauge({
      name: CAPACITY_METRIC_NAMES.queueDepth,
      help: '调度排队深度',
      registers: [deps.registry],
    });
    this.slotUtilization = new Gauge({
      name: CAPACITY_METRIC_NAMES.slotUtilization,
      help: '槽位利用率',
      registers: [deps.registry],
    });
    this.drainExcludedTotal = new Counter({
      name: CAPACITY_METRIC_NAMES.drainExcludedTotal,
      help: 'DrainExclusionSelector 每次 select 移除的排空候选数累计',
      registers: [deps.registry],
    });
  }

  /** 观测一份容量快照：四个 gauge 全量覆盖写（见类头注释写入语义）。 */
  observeCapacity(snapshot: CapacitySnapshot): void {
    // 先 reset 再写当前 pod 集合：观测间 pod 消失后旧序列不残留。
    this.slotCapacity.reset();
    for (const [pod, slots] of Object.entries(snapshot.slotCapacity.perPod)) {
      this.slotCapacity.set({ pod }, slots);
    }
    // brief 裁定：activeTarget null（config 未初始化）→ set 0，不留陈旧目标值。
    this.activeTarget.set(snapshot.activeTarget ?? 0);
    this.queueDepth.set(snapshot.queueDepth);
    // brief 裁定：slotUtilization null（在岗上限和为 0）→ set 0，不产生 NaN 序列。
    this.slotUtilization.set(snapshot.slotUtilization ?? 0);
  }

  /**
   * 排空排除计数（D4.5）：DrainExclusionSelector 每次 select 实际移除 N>0 个候选时调用。
   * 0/负数不累计（无移除的 select 不改变计数值）；prom-client 无标签 counter 恒暴露
   * 单条 0 起点序列，观测值在其上单调累加。
   */
  recordExcluded(count: number): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.drainExcludedTotal.inc(count);
  }
}
