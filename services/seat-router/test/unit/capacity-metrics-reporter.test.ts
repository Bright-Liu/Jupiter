import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CapacityMetricsReporter } from '../../src/capacity/capacity-metrics-reporter.js';
import type { CapacityMetrics } from '../../src/capacity/capacity-metrics.js';
import type { CapacitySnapshot } from '../../src/capacity/capacity-snapshot-service.js';

/**
 * CapacityMetricsReporter 单元测试（complete-capacity-runtime tasks 3.3，design D5）。
 *
 * 假定时器驱动（不真实等待 60s）：验证 start 的立即采集 + 周期采集、stop 后不再
 * 采集且幂等、采集失败被吞并 warn 且周期不中断。快照源与 metrics 用最小假件注入。
 */

/** 构造一份最小合法快照。 */
function makeSnapshot(): CapacitySnapshot {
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
  };
}

/** 记录 observeCapacity 收到的快照（CapacityMetrics 有私有字段，假件走类型断言）。 */
function makeFakeMetrics(observed: CapacitySnapshot[]): CapacityMetrics {
  return {
    observeCapacity: (snapshot: CapacitySnapshot) => {
      observed.push(snapshot);
    },
  } as unknown as CapacityMetrics;
}

describe('CapacityMetricsReporter（周期采集）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('start 立即采集一次，随后每过一个间隔再采集', async () => {
    const observed: CapacitySnapshot[] = [];
    let calls = 0;
    const snapshot = vi.fn(async () => {
      calls += 1;
      return makeSnapshot();
    });
    const reporter = new CapacityMetricsReporter({
      snapshot,
      metrics: makeFakeMetrics(observed),
      intervalMs: 60_000,
    });

    reporter.start();
    // 立即 tick 是异步微任务，推进 0ms 同时冲刷微任务队列。
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(observed).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(snapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(snapshot).toHaveBeenCalledTimes(4);
    expect(observed).toHaveLength(4);
  });

  it('stop 后不再采集且重复 stop 幂等', async () => {
    const observed: CapacitySnapshot[] = [];
    const snapshot = vi.fn(async () => makeSnapshot());
    const reporter = new CapacityMetricsReporter({
      snapshot,
      metrics: makeFakeMetrics(observed),
      intervalMs: 60_000,
    });

    reporter.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshot).toHaveBeenCalledTimes(1);

    reporter.stop();
    reporter.stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(observed).toHaveLength(1);
  });

  it('采集失败被吞并 warn，周期在下次间隔恢复采集', async () => {
    const observed: CapacitySnapshot[] = [];
    const warn = vi.fn();
    let fail = true;
    const snapshot = vi.fn(async () => {
      if (fail) throw new Error('snapshot source down');
      return makeSnapshot();
    });
    const reporter = new CapacityMetricsReporter({
      snapshot,
      metrics: makeFakeMetrics(observed),
      intervalMs: 60_000,
      logger: { warn },
    });

    reporter.start();
    await vi.advanceTimersByTimeAsync(0);
    // 失败 tick：进程不被拖垮（无 unhandled rejection），warn 报告一次。
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toBe('capacity metrics tick failed');
    expect(observed).toHaveLength(0);

    fail = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(observed).toHaveLength(1);
  });
});
