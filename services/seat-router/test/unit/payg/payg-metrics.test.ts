import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';

import { metricNameSchema } from '@jupiter/contracts';

import {
  PAYG_ALERT_TYPES,
  PAYG_FALLBACK_RESULTS,
  PAYG_METRIC_NAMES,
  PAYG_PERIODS,
  PAYG_TOKEN_KINDS,
  PaygMetrics,
} from '../../../src/payg/payg-metrics.js';

/**
 * PAYG 指标单测（tasks.md 4.5：design 7.2 八指标）：
 * - 全部 8 个指标名进 registry（构造不抛错，逐名 getSingleMetric 可见）；
 * - 契约 fail-fast：未登记名在构造即抛（用动态假名注册表注入方式验证守护逻辑）；
 * - 标签正确（counter/gauge/histogram 按标签取值断言）；
 * - 白名单双闸：越界 result/type/kind/period 抛错且不产生孤儿序列；
 * - 标签值纪律：样本无密钥形态（AIza/ya29/key=）。
 */

const POLICY = 'pol-test-policy';
const CALLER = 'new-api-1';
const MODEL = 'agy-gemini-*'; // 授权 pattern（非客户端原始模型串，design 7.2 标签值纪律）

/** 8 个契约指标名清单（逐字来自 METRIC_CATALOG，测试直接对照契约再查一遍）。 */
const ALL_NAMES = Object.values(PAYG_METRIC_NAMES);

async function getSeries(
  registry: Registry,
  name: string,
  labels: Record<string, string>
): Promise<number | undefined> {
  const metric = registry.getSingleMetric(name);
  if (metric === undefined) return undefined;
  const { values } = await metric.get();
  for (const value of values) {
    const match = Object.entries(labels).every(([key, expected]) => value.labels?.[key] === expected);
    if (match) return value.value;
  }
  return undefined;
}

/** 密钥形态红线（design 8.1/7.2：指标标签绝不出现密钥）。 */
const SECRET_SHAPES: RegExp[] = [/AIza[0-9A-Za-z_-]{10,}/, /ya29\./, /[?&]key=/, /BEGIN PRIVATE KEY/];

/** 直方图 get() 值项的运行时形态（prom-client 在 _bucket/_sum/_count 项上带 metricName）。 */
interface HistogramValue {
  readonly metricName?: string;
  readonly labels?: Record<string, string | number>;
  readonly value: number;
}

describe('PaygMetrics 构造与契约守护', () => {
  it('构造成功且 registry 含全部 8 个契约指标', () => {
    const registry = new Registry();
    expect(() => new PaygMetrics({ registry })).not.toThrow();
    for (const name of ALL_NAMES) {
      expect(registry.getSingleMetric(name), name).toBeDefined();
      // 双保险：名字逐个过契约 schema（与构造守护同源，防常量表漂移）。
      expect(metricNameSchema.safeParse(name).success, name).toBe(true);
    }
    expect(ALL_NAMES).toHaveLength(8);
  });

  it('常量名逐字来自 @jupiter/contracts METRIC_CATALOG', async () => {
    // 直接从契约包逐名 findMetricDefinition，类型也要对上 design 7.2 表。
    const { findMetricDefinition } = await import('@jupiter/contracts');
    const expectedTypes: Record<string, string> = {
      [PAYG_METRIC_NAMES.fallbackTotal]: 'counter',
      [PAYG_METRIC_NAMES.fallbackDurationMs]: 'histogram',
      [PAYG_METRIC_NAMES.budgetUsageRatio]: 'gauge',
      [PAYG_METRIC_NAMES.budgetTokensUsed]: 'gauge',
      [PAYG_METRIC_NAMES.spendMicroUsd]: 'gauge',
      [PAYG_METRIC_NAMES.enabled]: 'gauge',
      [PAYG_METRIC_NAMES.killSwitch]: 'gauge',
      [PAYG_METRIC_NAMES.alertsTotal]: 'counter',
    };
    for (const name of ALL_NAMES) {
      const definition = findMetricDefinition(name);
      expect(definition, name).toBeDefined();
      expect(definition!.type, name).toBe(expectedTypes[name]);
    }
  });

  it('未登记名 fail-fast：把常量表换成假名后构造抛错（守护逻辑覆盖）', () => {
    // 守护读的是模块导出的常量表对象；运行时改写一个键值即可复现「私造名」场景
    // （再改回来，避免污染其他用例）。
    const original = PAYG_METRIC_NAMES.enabled;
    const forged = 'jupiter_payg_enabled_forged';
    Object.defineProperty(PAYG_METRIC_NAMES, 'enabled', { value: forged, configurable: true });
    try {
      // 假名必须确实未登记（断言前提）。
      expect(metricNameSchema.safeParse(forged).success).toBe(false);
      expect(() => new PaygMetrics({ registry: new Registry() })).toThrow(
        /not registered in @jupiter\/contracts METRIC_CATALOG/
      );
    } finally {
      Object.defineProperty(PAYG_METRIC_NAMES, 'enabled', { value: original, configurable: true });
    }
  });
});

describe('PaygMetrics 计数与标签', () => {
  it('incFallback 按 caller_id/model/policy_id/result 四标签计数并累加', async () => {
    const registry = new Registry();
    const metrics = new PaygMetrics({ registry });
    metrics.incFallback({ callerId: CALLER, model: MODEL, policyId: POLICY, result: 'success' });
    metrics.incFallback({ callerId: CALLER, model: MODEL, policyId: POLICY, result: 'success' });
    metrics.incFallback({ callerId: CALLER, model: MODEL, policyId: POLICY, result: 'budget_denied' });

    expect(
      await getSeries(registry, PAYG_METRIC_NAMES.fallbackTotal, {
        caller_id: CALLER,
        model: MODEL,
        policy_id: POLICY,
        result: 'success',
      })
    ).toBe(2);
    expect(
      await getSeries(registry, PAYG_METRIC_NAMES.fallbackTotal, {
        caller_id: CALLER,
        model: MODEL,
        policy_id: POLICY,
        result: 'budget_denied',
      })
    ).toBe(1);
  });

  it('observeDuration 写直方图 count/sum（毫秒桶）', async () => {
    const registry = new Registry();
    const metrics = new PaygMetrics({ registry });
    metrics.observeDuration({ callerId: CALLER, model: MODEL, result: 'success', durationMs: 120 });
    metrics.observeDuration({ callerId: CALLER, model: MODEL, result: 'success', durationMs: 80 });

    const metric = registry.getSingleMetric(PAYG_METRIC_NAMES.fallbackDurationMs)!;
    const { values } = await metric.get();
    // prom-client 直方图 get() 的 value 项带 metricName（xxx_bucket/xxx_sum/xxx_count）：
    // 按标签族过滤后断言 _count=2、_sum=200。
    const series = (values as unknown as HistogramValue[]).filter((v) => v.labels?.['result'] === 'success');
    expect(series.find((v) => v.metricName?.endsWith('_count'))?.value).toBe(2);
    expect(series.find((v) => v.metricName?.endsWith('_sum'))?.value).toBe(200);
    // 毫秒桶：120 与 80 都落进 <=250 的桶，未落 <=50 桶（prom-client 的 le 是数值，+Inf 除外）。
    expect(series.find((v) => v.metricName?.endsWith('_bucket') && v.labels?.['le'] === 250)?.value).toBe(2);
    expect(series.find((v) => v.metricName?.endsWith('_bucket') && v.labels?.['le'] === 50)?.value).toBe(0);
  });

  it('gauge 三兄弟：usage_ratio 整值 set、tokens_used 按 kind、spend 微美元', async () => {
    const registry = new Registry();
    const metrics = new PaygMetrics({ registry });
    metrics.setUsageRatio(POLICY, 'day', 0.82);
    metrics.setUsageRatio(POLICY, 'month', 0.13);
    metrics.setTokensUsed(POLICY, 'day', 'used', 8200);
    metrics.setTokensUsed(POLICY, 'day', 'reserved', 300);
    metrics.setSpendMicroUsd(POLICY, 'day', 123456);

    expect(await getSeries(registry, PAYG_METRIC_NAMES.budgetUsageRatio, { policy_id: POLICY, period: 'day' })).toBe(0.82);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.budgetUsageRatio, { policy_id: POLICY, period: 'month' })).toBe(0.13);
    expect(
      await getSeries(registry, PAYG_METRIC_NAMES.budgetTokensUsed, { policy_id: POLICY, period: 'day', kind: 'used' })
    ).toBe(8200);
    expect(
      await getSeries(registry, PAYG_METRIC_NAMES.budgetTokensUsed, { policy_id: POLICY, period: 'day', kind: 'reserved' })
    ).toBe(300);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.spendMicroUsd, { policy_id: POLICY, period: 'day' })).toBe(123456);
  });

  it('enabled/kill_switch 无标签 gauge set 0/1', async () => {
    const registry = new Registry();
    const metrics = new PaygMetrics({ registry });
    metrics.setEnabled(0);
    metrics.setKillSwitch(0);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.enabled, {})).toBe(0);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.killSwitch, {})).toBe(0);

    metrics.setEnabled(1);
    metrics.setKillSwitch(1);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.enabled, {})).toBe(1);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.killSwitch, {})).toBe(1);
  });

  it('incAlert 按 type 白名单计数', async () => {
    const registry = new Registry();
    const metrics = new PaygMetrics({ registry });
    metrics.incAlert('near_limit');
    metrics.incAlert('near_limit');
    metrics.incAlert('hard_stop');
    metrics.incAlert('config_enabled');

    expect(await getSeries(registry, PAYG_METRIC_NAMES.alertsTotal, { type: 'near_limit' })).toBe(2);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.alertsTotal, { type: 'hard_stop' })).toBe(1);
    expect(await getSeries(registry, PAYG_METRIC_NAMES.alertsTotal, { type: 'config_enabled' })).toBe(1);
  });
});

describe('PaygMetrics 白名单双闸与取值校验（越界抛错不静默）', () => {
  it('result 越界 → 抛错且不产生序列', async () => {
    const registry = new Registry();
    const metrics = new PaygMetrics({ registry });
    expect(() =>
      metrics.incFallback({ callerId: CALLER, model: MODEL, policyId: POLICY, result: 'silent_success' as never })
    ).toThrow(/payg fallback result/);
    expect(() =>
      metrics.observeDuration({ callerId: CALLER, model: MODEL, result: 'unknown' as never, durationMs: 1 })
    ).toThrow(/payg fallback result/);
    const { values } = await registry.getSingleMetric(PAYG_METRIC_NAMES.fallbackTotal)!.get();
    expect(values).toHaveLength(0);
  });

  it('type/kind/period 越界 → 抛错', () => {
    const metrics = new PaygMetrics({ registry: new Registry() });
    expect(() => metrics.incAlert('unexpected' as never)).toThrow(/payg alert type/);
    expect(() => metrics.setTokensUsed(POLICY, 'day', 'both' as never, 1)).toThrow(/payg token kind/);
    expect(() => metrics.setUsageRatio(POLICY, 'week' as never, 0.5)).toThrow(/payg budget period/);
    expect(() => metrics.setSpendMicroUsd(POLICY, 'hour' as never, 1)).toThrow(/payg budget period/);
  });

  it('空串标签（接线事故）→ 抛错', () => {
    const metrics = new PaygMetrics({ registry: new Registry() });
    expect(() => metrics.incFallback({ callerId: '', model: MODEL, policyId: POLICY, result: 'success' })).toThrow(
      /caller_id/
    );
    expect(() => metrics.setUsageRatio('', 'day', 0.5)).toThrow(/policy_id/);
  });

  it('取值校验：负数/非有限抛错，token 必须整数', () => {
    const metrics = new PaygMetrics({ registry: new Registry() });
    expect(() => metrics.setUsageRatio(POLICY, 'day', Number.NaN)).toThrow(/ratio/);
    expect(() => metrics.setUsageRatio(POLICY, 'day', -0.1)).toThrow(/ratio/);
    expect(() => metrics.setTokensUsed(POLICY, 'day', 'used', 1.5)).toThrow(/tokens value/);
    expect(() => metrics.setTokensUsed(POLICY, 'day', 'used', -1)).toThrow(/tokens value/);
    expect(() => metrics.setSpendMicroUsd(POLICY, 'day', Number.POSITIVE_INFINITY)).toThrow(/spend micro usd/);
    expect(() => metrics.observeDuration({ callerId: CALLER, model: MODEL, result: 'success', durationMs: -1 })).toThrow(
      /durationMs/
    );
  });
});

describe('PaygMetrics 白名单与 design 7.2 有界集逐字一致', () => {
  it('result 白名单九值', () => {
    expect([...PAYG_FALLBACK_RESULTS]).toEqual([
      'success',
      'budget_denied',
      'kill_switch',
      'unauthorized',
      'provider_auth_error',
      'provider_rate_limited',
      'provider_error',
      'provider_timeout',
      'invalid_request',
    ]);
  });

  it('period/kind/type 白名单', () => {
    expect([...PAYG_PERIODS]).toEqual(['day', 'month']);
    expect([...PAYG_TOKEN_KINDS]).toEqual(['used', 'reserved']);
    expect([...PAYG_ALERT_TYPES]).toEqual(['near_limit', 'hard_stop', 'config_enabled']);
  });
});

describe('指标样本无密钥形态（design 7.2 标签值纪律 / design 8.1 红线）', () => {
  it('registry.metrics() 文本不含密钥形态（以含密钥样式的假值调用必被白名单/校验拦下）', async () => {
    const registry = new Registry();
    const metrics = new PaygMetrics({ registry });
    // 全部合法取值跑一遍，让每个指标至少产出一条样本。
    metrics.incFallback({ callerId: CALLER, model: MODEL, policyId: POLICY, result: 'success' });
    metrics.observeDuration({ callerId: CALLER, model: MODEL, result: 'success', durationMs: 42 });
    metrics.setUsageRatio(POLICY, 'day', 0.5);
    metrics.setTokensUsed(POLICY, 'day', 'used', 100);
    metrics.setSpendMicroUsd(POLICY, 'day', 1);
    metrics.setEnabled(1);
    metrics.setKillSwitch(0);
    metrics.incAlert('near_limit');

    const text = await registry.metrics();
    for (const pattern of SECRET_SHAPES) {
      expect(text).not.toMatch(pattern);
    }
    // 8 个指标名都出现在输出里。
    for (const name of ALL_NAMES) {
      expect(text).toContain(name);
    }
  });
});
