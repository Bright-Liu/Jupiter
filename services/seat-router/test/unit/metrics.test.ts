import { describe, expect, it } from 'vitest';

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';

import {
  ANONYMOUS_CALLER_ID,
  METRIC_NAMES,
  ServiceMetrics,
  UNROUTED_CHANNEL,
} from '../../src/observability/metrics.js';

/**
 * 指标模块单元测试（specs/platform-operations「可观测与敏感信息保护」、brief Task 8 Step 2）。
 *
 * 命名纪律：三个指标名全部来自 shared/contracts 的注册表（jupiter_ 前缀），
 * 服务内不私造指标名；构造时对照注册表做 fail-fast 校验。
 */

/** 读取某指标在指定标签组合下的当前值；不存在该序列时按 0 处理。 */
async function seriesValue(
  metrics: ServiceMetrics,
  name: string,
  labels: Record<string, string>
): Promise<number> {
  const metric = metrics.registry.getSingleMetric(name);
  if (!metric) return 0;
  const values = (await metric.get()).values;
  const hit = values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

describe('指标命名契约', () => {
  it('三个指标名都已登记在 shared/contracts 注册表，标签与契约一致', () => {
    expect(Object.values(METRIC_NAMES).every((name) => metricNameSchema.safeParse(name).success)).toBe(true);

    expect(findMetricDefinition(METRIC_NAMES.requestRejections)?.labels).toEqual(['caller_id', 'reason']);
    expect(findMetricDefinition(METRIC_NAMES.callerConcurrentRounds)?.labels).toEqual(['caller_id']);
    expect(findMetricDefinition(METRIC_NAMES.modelRequests)?.labels).toEqual([
      'caller_id',
      'model',
      'channel',
      'status',
    ]);
  });

  it('匿名占位 caller_id 不可能与真实 caller_id 冲突（真实 ID 形态为 ^[a-z][a-z0-9-]{2,63}$）', () => {
    expect(ANONYMOUS_CALLER_ID).toMatch(/[A-Z_]/);
    expect(/^[a-z][a-z0-9-]{2,63}$/.test(ANONYMOUS_CALLER_ID)).toBe(false);
  });
});

describe('拒绝计数（jupiter_request_rejections_total）', () => {
  it('401/403/429/503 分别按 caller_id 与 reason 计数', async () => {
    const metrics = new ServiceMetrics();
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 401 });
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 401, callerId: 'new-api-1' });
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 403, callerId: 'new-api-1' });
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 429, callerId: 'new-api-1' });
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 503 });

    await expect(
      seriesValue(metrics, METRIC_NAMES.requestRejections, { caller_id: ANONYMOUS_CALLER_ID, reason: '401' })
    ).resolves.toBe(1);
    await expect(
      seriesValue(metrics, METRIC_NAMES.requestRejections, { caller_id: 'new-api-1', reason: '401' })
    ).resolves.toBe(1);
    await expect(
      seriesValue(metrics, METRIC_NAMES.requestRejections, { caller_id: 'new-api-1', reason: '403' })
    ).resolves.toBe(1);
    await expect(
      seriesValue(metrics, METRIC_NAMES.requestRejections, { caller_id: 'new-api-1', reason: '429' })
    ).resolves.toBe(1);
    await expect(
      seriesValue(metrics, METRIC_NAMES.requestRejections, { caller_id: ANONYMOUS_CALLER_ID, reason: '503' })
    ).resolves.toBe(1);
  });

  it('非拒绝状态（404/500/501/200）不产生拒绝计数', async () => {
    const metrics = new ServiceMetrics();
    metrics.observeResponse({ route: '/nope', statusCode: 404 });
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 500 });
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 501, callerId: 'new-api-1' });
    metrics.observeResponse({ route: '/health/live', statusCode: 200 });

    const metric = metrics.registry.getSingleMetric(METRIC_NAMES.requestRejections);
    const values = metric ? (await metric.get()).values : [];
    expect(values).toHaveLength(0);
  });

  it('同一 caller 的同 reason 多次拒绝累加', async () => {
    const metrics = new ServiceMetrics();
    for (let i = 0; i < 3; i += 1) {
      metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 429, callerId: 'new-api-1' });
    }
    await expect(
      seriesValue(metrics, METRIC_NAMES.requestRejections, { caller_id: 'new-api-1', reason: '429' })
    ).resolves.toBe(3);
  });
});

describe('准入通过计数（jupiter_model_requests_total）', () => {
  it('携带 admittedModel 的请求按 caller/model/channel/status 计数', async () => {
    const metrics = new ServiceMetrics();
    metrics.observeResponse({
      route: '/v1/chat/completions',
      statusCode: 501,
      callerId: 'new-api-1',
      admittedModel: 'agy-gemini-4-carbon',
    });
    await expect(
      seriesValue(metrics, METRIC_NAMES.modelRequests, {
        caller_id: 'new-api-1',
        model: 'agy-gemini-4-carbon',
        channel: UNROUTED_CHANNEL,
        status: '501',
      })
    ).resolves.toBe(1);
  });

  it('未过准入的请求（无 admittedModel）不计入模型请求', async () => {
    const metrics = new ServiceMetrics();
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 401 });
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 403, callerId: 'new-api-1' });
    const metric = metrics.registry.getSingleMetric(METRIC_NAMES.modelRequests);
    const values = metric ? (await metric.get()).values : [];
    expect(values).toHaveLength(0);
  });
});

describe('并发占用仪表（jupiter_caller_concurrent_rounds）', () => {
  it('占用加一、释放减一，caller 之间互相独立', async () => {
    const metrics = new ServiceMetrics();
    metrics.concurrencyUp('new-api-1');
    metrics.concurrencyUp('new-api-1');
    metrics.concurrencyUp('new-api-2');
    await expect(
      seriesValue(metrics, METRIC_NAMES.callerConcurrentRounds, { caller_id: 'new-api-1' })
    ).resolves.toBe(2);
    await expect(
      seriesValue(metrics, METRIC_NAMES.callerConcurrentRounds, { caller_id: 'new-api-2' })
    ).resolves.toBe(1);

    metrics.concurrencyDown('new-api-1');
    await expect(
      seriesValue(metrics, METRIC_NAMES.callerConcurrentRounds, { caller_id: 'new-api-1' })
    ).resolves.toBe(1);
  });

  it('仪表数值随占用与释放收敛回零，不留负值序列', async () => {
    const metrics = new ServiceMetrics();
    metrics.concurrencyUp('new-api-1');
    metrics.concurrencyDown('new-api-1');
    await expect(
      seriesValue(metrics, METRIC_NAMES.callerConcurrentRounds, { caller_id: 'new-api-1' })
    ).resolves.toBe(0);
  });
});

describe('/metrics 暴露', () => {
  it('render 输出包含三个注册指标名，内容类型为 Prometheus 文本', async () => {
    const metrics = new ServiceMetrics();
    metrics.observeResponse({ route: '/v1/chat/completions', statusCode: 401 });
    const body = await metrics.render();
    expect(body).toContain('jupiter_request_rejections_total');
    expect(body).toContain('jupiter_caller_concurrent_rounds');
    expect(body).toContain('jupiter_model_requests_total');
    expect(metrics.contentType).toContain('text/plain');
  });

  it('指标输出不含请求体内容或密钥形态字符串（安全红线）', async () => {
    const metrics = new ServiceMetrics();
    metrics.observeResponse({
      route: '/v1/chat/completions',
      statusCode: 501,
      callerId: 'new-api-1',
      admittedModel: 'agy-gemini-4-carbon',
    });
    const body = await metrics.render();
    expect(body).not.toContain('sk-seat-');
    expect(body).not.toContain('prompt');
    expect(body).not.toContain('Bearer');
  });
});
