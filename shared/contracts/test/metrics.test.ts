import { describe, expect, it } from 'vitest';

import {
  CALLER_LABEL,
  GE_CREDENTIAL_REFRESH_RESULT_VALUES,
  METRIC_CATALOG,
  REJECTION_REASON_LABEL,
  REJECTION_REASONS,
  credentialRefreshResultSchema,
  credentialStateLabelSchema,
  findMetricDefinition,
  identityStateLabelSchema,
  metricDefinitionSchema,
  metricNameSchema,
  rejectionReasonSchema,
} from '../src/metrics.js';

describe('指标注册表', () => {
  it('全部条目符合 metricDefinitionSchema', () => {
    for (const metric of METRIC_CATALOG) {
      expect(metricDefinitionSchema.safeParse(metric).success, metric.name).toBe(true);
    }
  });

  it('已登记名通过校验，未登记名与不合形态名被拒绝', () => {
    expect(metricNameSchema.safeParse('jupiter_request_rejections_total').success).toBe(true);
    expect(metricNameSchema.safeParse('jupiter_unknown_metric').success).toBe(false);
    expect(metricNameSchema.safeParse('requests_total').success).toBe(false);
    expect(metricNameSchema.safeParse('jupiter_CamelCase').success).toBe(false);
  });

  it('按接入方区分拒绝：rejections 指标带 caller_id 与 reason 标签', () => {
    const rejections = findMetricDefinition('jupiter_request_rejections_total');
    expect(rejections).toBeDefined();
    expect(rejections?.labels).toContain(CALLER_LABEL);
    expect(rejections?.labels).toContain(REJECTION_REASON_LABEL);
  });

  it('拒绝原因只接受 401、403、429、503', () => {
    for (const reason of REJECTION_REASONS) {
      expect(rejectionReasonSchema.safeParse(reason).success).toBe(true);
    }
    expect(rejectionReasonSchema.safeParse('500').success).toBe(false);
    expect(rejectionReasonSchema.safeParse('throttled').success).toBe(false);
  });

  it('state 标签取值即七态枚举，未知状态被拒绝', () => {
    expect(identityStateLabelSchema.safeParse('warm_idle').success).toBe(true);
    expect(identityStateLabelSchema.safeParse('dead').success).toBe(false);
  });

  it('harden-dispatch-state-machine 新增 6 个可靠性指标已登记且标签正确', () => {
    const expected = [
      { name: 'jupiter_dispatch_reconcile_rounds_total', labels: [] },
      { name: 'jupiter_dispatch_reconcile_actions_total', labels: ['action'] },
      { name: 'jupiter_dispatch_lease_renewals_total', labels: ['result'] },
      { name: 'jupiter_dispatch_lease_cleanup_total', labels: ['trigger'] },
      { name: 'jupiter_dispatch_event_prune_total', labels: [] },
      { name: 'jupiter_sticky_renewals_total', labels: ['result'] },
    ] as const;
    for (const { name, labels } of expected) {
      expect(metricNameSchema.safeParse(name).success, name).toBe(true);
      const definition = findMetricDefinition(name);
      expect(definition, name).toBeDefined();
      expect(definition?.type).toBe('counter');
      expect(definition?.labels).toEqual(labels);
      expect(definition?.source).toContain('harden-dispatch-state-machine');
    }
  });
});

describe('jupiter_multimodal_images_total（add-multimodal-image-input）', () => {
  it('已登记且标签集合正确', () => {
    const metric = findMetricDefinition('jupiter_multimodal_images_total');
    expect(metric).toBeDefined();
    expect(metric?.type).toBe('counter');
    expect(metric?.labels).toEqual(['channel', 'format', 'size_bucket', 'result', 'reason']);
    expect(metricNameSchema.parse('jupiter_multimodal_images_total')).toBe(
      'jupiter_multimodal_images_total',
    );
  });
});

describe('GE 凭据生命周期指标（add-ge-credential-refresh tasks 1.1）', () => {
  it('四个新指标已登记且类型与标签正确', () => {
    const expected = [
      { name: 'jupiter_ge_token_expires_in_seconds', type: 'gauge', labels: [] },
      { name: 'jupiter_ge_credential_refresh_total', type: 'counter', labels: ['result'] },
      { name: 'jupiter_ge_credential_refresh_consecutive_failures', type: 'gauge', labels: [] },
      { name: 'jupiter_ge_credential_state', type: 'gauge', labels: ['state'] },
    ] as const;
    for (const { name, type, labels } of expected) {
      expect(metricNameSchema.safeParse(name).success, name).toBe(true);
      const definition = findMetricDefinition(name);
      expect(definition, name).toBeDefined();
      expect(definition?.type, name).toBe(type);
      expect(definition?.labels, name).toEqual(labels);
      expect(definition?.source, name).toContain('add-ge-credential-refresh');
    }
  });

  it('刷新结果 result 白名单封闭：八值可过，未知值被拒', () => {
    for (const result of GE_CREDENTIAL_REFRESH_RESULT_VALUES) {
      expect(credentialRefreshResultSchema.safeParse(result).success, result).toBe(true);
    }
    expect(credentialRefreshResultSchema.safeParse('throttled').success).toBe(false);
    expect(credentialRefreshResultSchema.safeParse('http_3xx').success).toBe(false);
  });

  it('凭据状态 state 标签取值即令牌状态机七态，未知状态被拒', () => {
    expect(credentialStateLabelSchema.safeParse('invalid_grant').success).toBe(true);
    expect(credentialStateLabelSchema.safeParse('dead').success).toBe(false);
  });
});
