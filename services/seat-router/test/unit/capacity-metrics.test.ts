import { describe, expect, it } from 'vitest';
import { Registry } from 'prom-client';

import { findMetricDefinition } from '@jupiter/contracts';

import {
  CAPACITY_METRIC_NAMES,
  CapacityMetrics,
  assertRegisteredCapacityMetric,
} from '../../src/capacity/capacity-metrics.js';
import type { CapacitySnapshot } from '../../src/capacity/capacity-snapshot-service.js';

/**
 * CapacityMetrics 单元测试（add-capacity-control brief Task 2 Step 3）。
 *
 * 用独立 Registry 隔离验证：构造的两层契约守护（四名登记 + 未登记名抛错 +
 * 标签漂移抛错）与 observeCapacity 的全量覆盖语义（pod 消失不残留旧序列、
 * null 落 0 不保留陈旧值）。经 getMetricsAsArray 读序列断言。
 */

/** 构造一份合法快照（空池全零、null 字段为 null），测试按需覆盖字段。 */
function makeSnapshot(overrides: Partial<CapacitySnapshot> = {}): CapacitySnapshot {
  return {
    collectedAtMs: 1_700_000_000_000,
    slotCapacity: { total: 0, perPod: {} },
    activeTarget: null,
    actualActive: 0,
    stateCounts: {
      reserve: 0,
      cold: 0,
      warm_idle: 0,
      busy: 0,
      rate_limited: 0,
      cooldown: 0,
      frozen: 0,
    },
    dispatchableConcurrency: 0,
    queueDepth: 0,
    dispatchWaitP95Ms: null,
    slotUtilization: null,
    inflightTotal: 0,
    reserve: 0,
    loginsLastHour: 0,
    loginFailureRate: null,
    stickyBindings: 0,
    rebindsLastHour: 0,
    dataQuality: {
      queue: 'dispatch_rejects_no_queue_subsystem',
      logins: 'login_pipeline_not_wired_stub',
      cache: 'baseline_not_established_e7_pending',
    },
    ...overrides,
  };
}

/** 读注册表里某指标的全部序列（getMetricsAsArray 路径）；指标不存在返回空数组。 */
async function gaugeSeries(
  registry: Registry,
  name: string
): Promise<Array<{ labels: Record<string, string>; value: number }>> {
  const metric = registry.getMetricsAsArray().find((m) => m.name === name);
  if (metric === undefined) return [];
  const { values } = await metric.get();
  return values.map((v) => ({ labels: v.labels as Record<string, string>, value: v.value }));
}

describe('构造契约校验（镜像 SchedulingMetrics 两层守护）', () => {
  it('五名构造校验：四个登记名全部通过，第 5 名（未登记名）经同一校验函数抛错', () => {
    // 构造成功即四个名字全部通过「已登记 + 标签一致」两层校验。
    expect(() => new CapacityMetrics({ registry: new Registry() })).not.toThrow();
    expect(() => assertRegisteredCapacityMetric(CAPACITY_METRIC_NAMES.slotCapacity, ['pod'])).not.toThrow();
    expect(() => assertRegisteredCapacityMetric(CAPACITY_METRIC_NAMES.activeTarget, [])).not.toThrow();
    expect(() => assertRegisteredCapacityMetric(CAPACITY_METRIC_NAMES.queueDepth, [])).not.toThrow();
    expect(() => assertRegisteredCapacityMetric(CAPACITY_METRIC_NAMES.slotUtilization, [])).not.toThrow();
    // 未登记名：第一道闸（metricNameSchema + 注册表查找）直接抛错。
    expect(() => assertRegisteredCapacityMetric('jupiter_not_registered', [])).toThrow(/not registered/);
    // 已登记但标签与本类使用漂移：第二道闸抛错。
    expect(() => assertRegisteredCapacityMetric(CAPACITY_METRIC_NAMES.queueDepth, ['pod'])).toThrow(
      /labels drifted/
    );
  });

  it('注册表类型核对：四个容量 gauge + 排空排除 counter，标签与登记一致', () => {
    // 四个容量 gauge。
    for (const name of [
      CAPACITY_METRIC_NAMES.slotCapacity,
      CAPACITY_METRIC_NAMES.activeTarget,
      CAPACITY_METRIC_NAMES.queueDepth,
      CAPACITY_METRIC_NAMES.slotUtilization,
    ] as const) {
      expect(findMetricDefinition(name)?.type).toBe('gauge');
    }
    // complete-capacity-runtime 登记的排空排除 counter。
    expect(findMetricDefinition(CAPACITY_METRIC_NAMES.drainExcludedTotal)?.type).toBe('counter');
    expect(findMetricDefinition(CAPACITY_METRIC_NAMES.slotCapacity)?.labels).toEqual(['pod']);
    expect(findMetricDefinition(CAPACITY_METRIC_NAMES.activeTarget)?.labels).toEqual([]);
    expect(findMetricDefinition(CAPACITY_METRIC_NAMES.queueDepth)?.labels).toEqual([]);
    expect(findMetricDefinition(CAPACITY_METRIC_NAMES.slotUtilization)?.labels).toEqual([]);
    expect(findMetricDefinition(CAPACITY_METRIC_NAMES.drainExcludedTotal)?.labels).toEqual([]);
  });
});

describe('recordExcluded（排空排除 counter，D4.5）', () => {
  it('正数按值累计；多次调用单调累加', async () => {
    const registry = new Registry();
    const metrics = new CapacityMetrics({ registry });

    metrics.recordExcluded(2);
    metrics.recordExcluded(1);

    const series = await gaugeSeries(registry, CAPACITY_METRIC_NAMES.drainExcludedTotal);
    expect(series).toEqual([{ labels: {}, value: 3 }]);
  });

  it('0 与负数不累计：计数值停留在 prom-client 无标签 counter 的 0 起点', async () => {
    const registry = new Registry();
    const metrics = new CapacityMetrics({ registry });

    metrics.recordExcluded(0);
    metrics.recordExcluded(-1);
    metrics.recordExcluded(Number.NaN);
    metrics.recordExcluded(Number.POSITIVE_INFINITY);

    // prom-client 无标签 counter 恒暴露单条序列（0 起点），跳过非法入参即停在 0。
    expect(await gaugeSeries(registry, CAPACITY_METRIC_NAMES.drainExcludedTotal)).toEqual([
      { labels: {}, value: 0 },
    ]);
  });
});

describe('observeCapacity（全量覆盖）', () => {
  it('逐 pod set（含 0 槽位 pod 也出序列）；观测间 pod 消失后旧序列不残留', async () => {
    const registry = new Registry();
    const metrics = new CapacityMetrics({ registry });

    metrics.observeCapacity(
      makeSnapshot({
        slotCapacity: { total: 5, perPod: { 'pod-a': 2, 'pod-b': 3 } },
        activeTarget: 3,
        queueDepth: 2,
        slotUtilization: 0.5,
      })
    );

    let series = await gaugeSeries(registry, CAPACITY_METRIC_NAMES.slotCapacity);
    expect(series).toHaveLength(2);
    let byPod = new Map(series.map((s) => [s.labels.pod, s.value]));
    expect(byPod.get('pod-a')).toBe(2);
    expect(byPod.get('pod-b')).toBe(3);

    // pod-b 下线、pod-c 上线且 0 槽位：reset 后重写，pod-b 序列消失、pod-c 以 0 出序列。
    metrics.observeCapacity(
      makeSnapshot({ slotCapacity: { total: 2, perPod: { 'pod-a': 2, 'pod-c': 0 } } })
    );

    series = await gaugeSeries(registry, CAPACITY_METRIC_NAMES.slotCapacity);
    expect(series).toHaveLength(2);
    byPod = new Map(series.map((s) => [s.labels.pod, s.value]));
    expect(byPod.get('pod-a')).toBe(2);
    expect(byPod.get('pod-c')).toBe(0);
    expect(byPod.has('pod-b')).toBe(false);
  });

  it('无标签三指标逐次覆盖：activeTarget null→0、slotUtilization null→0（brief 裁定），不留旧值', async () => {
    const registry = new Registry();
    const metrics = new CapacityMetrics({ registry });

    metrics.observeCapacity(
      makeSnapshot({ activeTarget: 3, queueDepth: 2, slotUtilization: 0.5 })
    );
    expect(await gaugeSeries(registry, CAPACITY_METRIC_NAMES.activeTarget)).toEqual([
      { labels: {}, value: 3 },
    ]);
    expect(await gaugeSeries(registry, CAPACITY_METRIC_NAMES.queueDepth)).toEqual([
      { labels: {}, value: 2 },
    ]);
    expect(await gaugeSeries(registry, CAPACITY_METRIC_NAMES.slotUtilization)).toEqual([
      { labels: {}, value: 0.5 },
    ]);

    // 再次观测（空池：activeTarget=null、utilization=null、queueDepth=0）——全落 0 序列。
    metrics.observeCapacity(makeSnapshot({}));
    expect(await gaugeSeries(registry, CAPACITY_METRIC_NAMES.activeTarget)).toEqual([
      { labels: {}, value: 0 },
    ]);
    expect(await gaugeSeries(registry, CAPACITY_METRIC_NAMES.queueDepth)).toEqual([
      { labels: {}, value: 0 },
    ]);
    expect(await gaugeSeries(registry, CAPACITY_METRIC_NAMES.slotUtilization)).toEqual([
      { labels: {}, value: 0 },
    ]);
  });
});
