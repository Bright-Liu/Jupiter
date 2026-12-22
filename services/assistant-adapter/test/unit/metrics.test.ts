/**
 * 尝试指标单元测试（Task 9 Step 4）。
 *
 * 断言口径来自 task-9-brief.md：
 * - 三个指标名都通过 contracts metricNameSchema；
 * - observeAttempt 后 await registry.metrics() 输出含 jupiter_model_requests_total
 *   且带 caller_id="c1" 标签；
 * - 未登记名（jupiter_foo_total）被 metricNameSchema 拒绝（防自造指标）。
 *
 * 补充断言（自审口径）：
 * - status 标签推导：success→'200'、cancelled→'499'、
 *   failed 且 errorClass=upstream_status_N→N、其余 failed→'502'；
 * - 直方图观察：duration 计数随每次观察递增；firstChunkMs=null 时
 *   first_chunk 直方图不计数；
 * - 传入独立 registry 时指标登记到该 registry，多实例互不串扰。
 */
import { describe, expect, it } from 'vitest';

import { metricNameSchema } from '@jupiter/contracts';
import { Registry } from 'prom-client';

import type { AttemptLedgerDraft } from '../../src/executor/assist-executor.js';
import { createAttemptMetrics } from '../../src/server/metrics.js';

/** 基准成功尝试观察入参；各用例按需覆盖字段。 */
function makeObserved(
  overrides: Partial<AttemptLedgerDraft> = {},
): AttemptLedgerDraft & { callerId: string; model: string } {
  return {
    attemptId: 'att_123e4567-e89b-12d3-a456-426614174000',
    attemptNo: 1,
    status: 'success',
    errorClass: null,
    switchedIdentity: false,
    firstChunkMs: 120.5,
    totalMs: 300.25,
    lease: {
      identityId: 'assistant-svc-01',
      scope: 'proj-jupiter',
      internalSessionId: 'ge-session-abc',
    },
    callerId: 'c1',
    model: 'gemini-3-pro',
    ...overrides,
  };
}

/** 从 registry 文本输出中取指定指标的样本行（跳过 HELP/TYPE 注释行）。 */
function sampleLines(output: string, metricName: string): string[] {
  return output
    .split('\n')
    .filter((line) => line.startsWith(metricName) && !line.startsWith(`# `));
}

describe('指标名登记校验', () => {
  it('三个已登记指标名都通过 metricNameSchema', () => {
    expect(() => metricNameSchema.parse('jupiter_model_requests_total')).not.toThrow();
    expect(() => metricNameSchema.parse('jupiter_request_duration_ms')).not.toThrow();
    expect(() => metricNameSchema.parse('jupiter_request_first_chunk_ms')).not.toThrow();
  });

  it('未登记名 jupiter_foo_total 被 metricNameSchema 拒绝', () => {
    expect(() => metricNameSchema.parse('jupiter_foo_total')).toThrow();
  });
});

describe('createAttemptMetrics', () => {
  it('observeAttempt 后 registry.metrics() 含 jupiter_model_requests_total 且带 caller_id="c1"', async () => {
    const registry = new Registry();
    const metrics = createAttemptMetrics(registry);

    metrics.observeAttempt(makeObserved());

    const output = await registry.metrics();
    expect(output).toContain('jupiter_model_requests_total');
    expect(output).toContain('caller_id="c1"');
    // channel 固定 channel1，model 与 status 标签同步落位。
    expect(output).toContain('channel="channel1"');
    expect(output).toContain('model="gemini-3-pro"');
    expect(output).toContain('status="200"');
  });

  it('status 推导：success→200、cancelled→499、upstream_status_429→429、其余失败→502', async () => {
    const registry = new Registry();
    const metrics = createAttemptMetrics(registry);

    metrics.observeAttempt(makeObserved({ status: 'success' }));
    metrics.observeAttempt(makeObserved({ status: 'cancelled' }));
    metrics.observeAttempt(
      makeObserved({ status: 'failed', errorClass: 'upstream_status_429' }),
    );
    metrics.observeAttempt(makeObserved({ status: 'failed', errorClass: 'upstream_body' }));

    const output = await registry.metrics();
    const lines = sampleLines(output, 'jupiter_model_requests_total');
    expect(lines.join('\n')).toContain('status="200"');
    expect(lines.join('\n')).toContain('status="499"');
    expect(lines.join('\n')).toContain('status="429"');
    expect(lines.join('\n')).toContain('status="502"');
  });

  it('duration 直方图计数随观察递增，firstChunkMs=null 时 first_chunk 直方图不计数', async () => {
    const registry = new Registry();
    const metrics = createAttemptMetrics(registry);

    metrics.observeAttempt(makeObserved());
    metrics.observeAttempt(makeObserved({ firstChunkMs: null }));

    const json = await registry.getMetricsAsJSON();
    const duration = json.find((m) => m.name === 'jupiter_request_duration_ms');
    expect(duration).toBeDefined();
    const durationCount = duration?.values.find((v) => v.metricName?.endsWith('_count'));
    expect(durationCount?.value).toBe(2);

    const firstChunk = json.find((m) => m.name === 'jupiter_request_first_chunk_ms');
    expect(firstChunk).toBeDefined();
    const firstChunkCount = firstChunk?.values.find((v) => v.metricName?.endsWith('_count'));
    expect(firstChunkCount?.value).toBe(1);
  });

  it('传入独立 registry 时指标登记到该 registry，多实例互不串扰', async () => {
    const registryA = new Registry();
    const registryB = new Registry();
    const metricsA = createAttemptMetrics(registryA);
    const metricsB = createAttemptMetrics(registryB);

    metricsA.observeAttempt(makeObserved());
    metricsB.observeAttempt(makeObserved({ status: 'failed', errorClass: 'upstream_body' }));

    const outputA = await registryA.metrics();
    const outputB = await registryB.metrics();
    expect(outputA).toContain('status="200"');
    expect(outputA).not.toContain('status="502"');
    expect(outputB).toContain('status="502"');
    expect(outputB).not.toContain('status="200"');
  });
});
