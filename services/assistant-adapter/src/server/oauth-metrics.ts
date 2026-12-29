/**
 * GE 凭据生命周期指标（add-ge-credential-refresh tasks 1.1/2.6/design D9）。
 *
 * 与 contracts METRIC_CATALOG 新增四项一一对应：
 * - jupiter_ge_token_expires_in_seconds（gauge，无标签）；
 * - jupiter_ge_credential_refresh_total{result}（counter，八值白名单）；
 * - jupiter_ge_credential_refresh_consecutive_failures（gauge，无标签）；
 * - jupiter_ge_credential_state{state}（gauge，七态互斥单序列）。
 *
 * 纪律：
 * - 指标名必须登记在 contracts METRIC_CATALOG（metricNameSchema 启动即校验，
 *   漂移时进程拒绝启动，与 src/server/metrics.ts 同纪律）；
 * - help 文案取自 METRIC_CATALOG description，避免两处维护漂移；
 * - state gauge 预创建全部七态序列并置 0，当前态置 1：/metrics 任意时刻都能
 *   读到完整状态集（告警按 state="invalid_grant"==1 写规则，序列恒存在）。
 */

import { GE_CREDENTIAL_STATE_VALUES, findMetricDefinition, metricNameSchema } from '@jupiter/contracts';
import type { GeCredentialRefreshResult, GeCredentialState } from '@jupiter/contracts';
import { Counter, Gauge, Registry } from 'prom-client';

import type { GeCredentialMetricsSink } from '../upstream/oauth-token-provider.js';

/** 取登记指标 help 文案；未登记启动即失败（同 src/server/metrics.ts）。 */
function registeredHelp(name: string): string {
  metricNameSchema.parse(name);
  const definition = findMetricDefinition(name);
  if (definition === undefined) {
    throw new Error(`指标 ${name} 未登记在 METRIC_CATALOG，拒绝创建`);
  }
  return definition.description;
}

/** 创建 GE 凭据指标实现；registry 缺省内部新建（测试隔离用）。 */
export function createGeCredentialMetrics(registry?: Registry): GeCredentialMetricsSink {
  const reg = registry ?? new Registry();

  const refreshTotal = new Counter({
    name: 'jupiter_ge_credential_refresh_total',
    help: registeredHelp('jupiter_ge_credential_refresh_total'),
    labelNames: ['result'],
    registers: [reg],
  });

  const expiresInSeconds = new Gauge({
    name: 'jupiter_ge_token_expires_in_seconds',
    help: registeredHelp('jupiter_ge_token_expires_in_seconds'),
    registers: [reg],
  });

  const consecutiveFailures = new Gauge({
    name: 'jupiter_ge_credential_refresh_consecutive_failures',
    help: registeredHelp('jupiter_ge_credential_refresh_consecutive_failures'),
    registers: [reg],
  });

  const stateGauge = new Gauge({
    name: 'jupiter_ge_credential_state',
    help: registeredHelp('jupiter_ge_credential_state'),
    labelNames: ['state'],
    registers: [reg],
  });

  // 预创建七态序列并置 0：未命中状态也在 /metrics 可见（值 0）。
  for (const state of GE_CREDENTIAL_STATE_VALUES) {
    stateGauge.set({ state }, 0);
  }
  let currentState: GeCredentialState | null = null;

  return {
    recordRefresh(result: GeCredentialRefreshResult): void {
      refreshTotal.inc({ result }, 1);
    },
    recordState(state: GeCredentialState): void {
      if (currentState !== null) {
        stateGauge.set({ state: currentState }, 0);
      }
      stateGauge.set({ state }, 1);
      currentState = state;
    },
    recordExpiresInSeconds(seconds: number): void {
      expiresInSeconds.set(seconds);
    },
    recordConsecutiveFailures(count: number): void {
      consecutiveFailures.set(count);
    },
  };
}
