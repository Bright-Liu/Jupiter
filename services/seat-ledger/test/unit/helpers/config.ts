/**
 * 单测共用配置工厂（tasks 4.5）：与 config.ts 的 LedgerConfig 字段一一对应，
 * 各纯单测按需覆盖字段，避免每份测试复制一份字面量。
 */

import type { LedgerConfig } from '../../../src/config.js';

export function makeConfig(overrides: Partial<LedgerConfig> = {}): LedgerConfig {
  return {
    databaseUrl: 'postgres://postgres:postgres@localhost:5433/seat_ledger',
    adminTokens: ['unit-admin-token'],
    opsTokens: ['unit-ops-token'],
    writerTokens: ['unit-writer-token'],
    port: 0,
    hungTimeoutMs: 300_000,
    hungScanIntervalMs: 30_000,
    reconciliationDiffThresholdPct: 5,
    ingestMaxBatch: 200,
    bodyLimitBytes: 1_048_576,
    queryMaxRangeDays: 31,
    retentionDays: 180,
    aggregateRetentionDays: 400,
    retentionDryRun: false,
    logLevel: 'info',
    ...overrides,
  };
}
