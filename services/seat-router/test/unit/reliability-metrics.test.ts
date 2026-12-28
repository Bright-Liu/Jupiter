import { Counter, Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';

import {
  DispatchReliabilityMetrics,
  LEASE_CLEANUP_TRIGGERS,
  LEASE_RENEWAL_RESULTS,
  RECONCILE_ACTIONS,
  STICKY_RENEWAL_RESULTS,
} from '../../src/scheduling/reliability-metrics.js';

/**
 * 调度可靠性指标单测（harden-dispatch-state-machine tasks.md 2.2）：
 * 六个指标名全部过契约注册表（构造 fail-fast 验证）、标签双闸（越界抛错不静默）、
 * 计数语义（cleanup/prune 按删除数累加，0 不计数）。
 */

async function getCounterValue(
  registry: Registry,
  name: string,
  labels: Record<string, string>
): Promise<number | undefined> {
  const metric = registry.getSingleMetric(name) as Counter<string> | undefined;
  if (metric === undefined) return undefined;
  const { values } = await metric.get();
  for (const value of values) {
    const match = Object.entries(labels).every(([key, expected]) => value.labels?.[key] === expected);
    if (match) return value.value;
  }
  return undefined;
}

describe('DispatchReliabilityMetrics（harden-dispatch-state-machine D7）', () => {
  it('constructs against the contract registry with documented labels', () => {
    const registry = new Registry();
    expect(() => new DispatchReliabilityMetrics({ registry })).not.toThrow();
    for (const name of [
      'jupiter_dispatch_reconcile_rounds_total',
      'jupiter_dispatch_reconcile_actions_total',
      'jupiter_dispatch_lease_renewals_total',
      'jupiter_dispatch_lease_cleanup_total',
      'jupiter_dispatch_event_prune_total',
      'jupiter_sticky_renewals_total',
    ]) {
      expect(registry.getSingleMetric(name), name).toBeDefined();
    }
  });

  it('increments rounds without labels and actions with whitelisted action labels', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });

    metrics.incReconcileRound();
    metrics.incReconcileRound();
    expect(await getCounterValue(registry, 'jupiter_dispatch_reconcile_rounds_total', {})).toBe(2);

    for (const action of RECONCILE_ACTIONS) {
      metrics.incReconcileAction(action);
    }
    expect(await getCounterValue(registry, 'jupiter_dispatch_reconcile_actions_total', { action: 'dead_pod_reset' })).toBe(1);
    expect(await getCounterValue(registry, 'jupiter_dispatch_reconcile_actions_total', { action: 'rate_limit_recovered' })).toBe(1);
    expect(await getCounterValue(registry, 'jupiter_dispatch_reconcile_actions_total', { action: 'orphan_removed' })).toBe(1);
  });

  it('throws on out-of-whitelist action values (runtime gate)', () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });

    expect(() => metrics.incReconcileAction('unknown_action' as never)).toThrow(/reconcile action/);
    expect(() => metrics.incLeaseRenewal('ok' as never)).toThrow(/lease renewal result/);
    expect(() => metrics.incLeaseCleanup('other' as never, 1)).toThrow(/lease cleanup trigger/);
    expect(() => metrics.incStickyRenewal('lost' as never)).toThrow(/sticky renewal result/);
    // 越界值绝不产生指标序列。
    expect(registry.getSingleMetric('jupiter_dispatch_reconcile_actions_total')?.get().values ?? []).toHaveLength(0);
  });

  it('accumulates lease cleanup and event prune by deleted count, skipping zero', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });

    metrics.incLeaseCleanup('acquire', 3);
    metrics.incLeaseCleanup('acquire', 2);
    metrics.incLeaseCleanup('release', 1);
    metrics.incLeaseCleanup('release', 0); // 0 不产生序列。

    expect(await getCounterValue(registry, 'jupiter_dispatch_lease_cleanup_total', { trigger: 'acquire' })).toBe(5);
    expect(await getCounterValue(registry, 'jupiter_dispatch_lease_cleanup_total', { trigger: 'release' })).toBe(1);

    metrics.incEventPrune(0);
    expect(registry.getSingleMetric('jupiter_dispatch_event_prune_total')?.get().values ?? []).toHaveLength(0);
    metrics.incEventPrune(7);
    expect(await getCounterValue(registry, 'jupiter_dispatch_event_prune_total', {})).toBe(7);
  });

  it('counts lease renewals per result and sticky renewals per result', async () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });

    metrics.incLeaseRenewal('renewed');
    metrics.incLeaseRenewal('renewed');
    metrics.incLeaseRenewal('lost');
    metrics.incLeaseRenewal('failed');
    expect(await getCounterValue(registry, 'jupiter_dispatch_lease_renewals_total', { result: 'renewed' })).toBe(2);
    expect(await getCounterValue(registry, 'jupiter_dispatch_lease_renewals_total', { result: 'lost' })).toBe(1);
    expect(await getCounterValue(registry, 'jupiter_dispatch_lease_renewals_total', { result: 'failed' })).toBe(1);

    metrics.incStickyRenewal('renewed');
    metrics.incStickyRenewal('failed');
    expect(await getCounterValue(registry, 'jupiter_sticky_renewals_total', { result: 'renewed' })).toBe(1);
    expect(await getCounterValue(registry, 'jupiter_sticky_renewals_total', { result: 'failed' })).toBe(1);
  });

  it('rejects negative or non-integer deleted counts', () => {
    const registry = new Registry();
    const metrics = new DispatchReliabilityMetrics({ registry });
    expect(() => metrics.incLeaseCleanup('acquire', -1)).toThrow(/non-negative integer/);
    expect(() => metrics.incLeaseCleanup('acquire', 1.5)).toThrow(/non-negative integer/);
    expect(() => metrics.incEventPrune(-3)).toThrow(/non-negative integer/);
  });

  it('keeps the whitelists aligned with design D7', () => {
    expect([...RECONCILE_ACTIONS]).toEqual(['dead_pod_reset', 'rate_limit_recovered', 'orphan_removed']);
    expect([...LEASE_RENEWAL_RESULTS]).toEqual(['renewed', 'lost', 'failed']);
    expect([...LEASE_CLEANUP_TRIGGERS]).toEqual(['acquire', 'release']);
    expect([...STICKY_RENEWAL_RESULTS]).toEqual(['renewed', 'failed']);
  });
});
