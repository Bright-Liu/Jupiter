/**
 * 服务运行配置（task 9 的 loadConfig；complete-ledger-pipeline tasks 1.4 扩展）。
 *
 * 全部来自环境变量，禁止默认连接串与默认令牌。鉴权语义对齐 seat-router 的
 * ADMIN_TOKENS/OPS_TOKENS：逗号分隔环境变量；writer 平面新增
 * LEDGER_WRITER_TOKENS（服务间写令牌，D2），跨字段规则为三组至少一组非空。
 */

export interface LedgerConfig {
  /** 台账库连接串，例如 postgres://postgres:postgres@localhost:5433/seat_ledger */
  databaseUrl: string;
  /** admin 角色 token 集合（可查询全部数据并触发对账，也可写 ingest）。 */
  adminTokens: string[];
  /** ops 角色 token 集合（只读运维视角，写 ingest 403）。 */
  opsTokens: string[];
  /** 服务间写入方 token 集合（仅 ingest 端点可写；D2 独立于 admin/ops 配置）。 */
  writerTokens: string[];
  /** HTTP 监听端口，默认 3100。 */
  port: number;
  /** 悬挂尝试判定超时（毫秒），默认 300000。 */
  hungTimeoutMs: number;
  /** 悬挂尝试扫描间隔（毫秒），默认 30000。 */
  hungScanIntervalMs: number;
  /** 对账差额告警阈值（百分比），默认 5。 */
  reconciliationDiffThresholdPct: number;
  /** ingest 单批事件条数上限，默认 200（design.md D1，与 contracts 常量同值）。 */
  ingestMaxBatch: number;
  /** ingest 请求体字节上限（Fastify bodyLimit），默认 1 MiB；超限保留框架 413。 */
  bodyLimitBytes: number;
  /** 查询/聚合/对账窗口最大跨度（天），默认 31（#43，组 3 消费）。 */
  queryMaxRangeDays: number;
  /** attempts 流水保留天数，默认 180；0 关闭流水清理（#44，组 3 消费）。 */
  retentionDays: number;
  /** 聚合表/快照/对账报告保留天数，默认 400；0 关闭该类清理（#44，组 3 消费）。 */
  aggregateRetentionDays: number;
  /** 保留期作业 dry-run：只统计将删行数不执行 DELETE（首次现场启用前先用 true）。 */
  retentionDryRun: boolean;
  /** 结构化日志级别（LOG_LEVEL，缺省 info；tasks 4.1）。 */
  logLevel: string;
}

/** 配置校验失败。message 只包含缺失或非法的环境变量名，绝不包含变量值。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** 逗号分隔的环境变量列表 → 去除空白与空项后的字符串数组。 */
function splitEnvList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * 解析可选的正整数环境变量。缺省返回 undefined（由调用方套默认值）；
 * 提供了但不是正整数时把变量名记入 invalidNames。
 */
function parseOptionalPositiveInt(
  value: string | undefined,
  name: string,
  invalidNames: Set<string>
): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    invalidNames.add(name);
    return undefined;
  }
  return parsed;
}

/**
 * 解析可选的非负整数环境变量（0 是合法值，语义为「关闭该类行为」，
 * 保留期清理用）。缺省返回 undefined；非法时把变量名记入 invalidNames。
 */
function parseOptionalNonNegativeInt(
  value: string | undefined,
  name: string,
  invalidNames: Set<string>
): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed < 0) {
    invalidNames.add(name);
    return undefined;
  }
  return parsed;
}

/**
 * 从进程环境加载并校验配置。
 * 校验失败时抛出 ConfigError，message 只列出缺失或非法的环境变量名，不含任何值。
 */
export function loadConfig(env: NodeJS.ProcessEnv): LedgerConfig {
  const missingOrInvalid = new Set<string>();

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) missingOrInvalid.add('DATABASE_URL');

  const adminTokens = splitEnvList(env.ADMIN_TOKENS);
  const opsTokens = splitEnvList(env.OPS_TOKENS);
  const writerTokens = splitEnvList(env.LEDGER_WRITER_TOKENS);
  // 跨字段规则：admin/ops/writer 三组至少一组非空（tasks 1.4；
  // 仅部署 ingest 写入面的最小形态允许只配 LEDGER_WRITER_TOKENS）
  if (adminTokens.length === 0 && opsTokens.length === 0 && writerTokens.length === 0) {
    missingOrInvalid.add('ADMIN_TOKENS');
    missingOrInvalid.add('OPS_TOKENS');
    missingOrInvalid.add('LEDGER_WRITER_TOKENS');
  }

  const invalidNames = new Set<string>();
  const port = parseOptionalPositiveInt(env.PORT, 'PORT', invalidNames) ?? 3100;
  const hungTimeoutMs =
    parseOptionalPositiveInt(env.HUNG_TIMEOUT_MS, 'HUNG_TIMEOUT_MS', invalidNames) ?? 300_000;
  const hungScanIntervalMs =
    parseOptionalPositiveInt(env.HUNG_SCAN_INTERVAL_MS, 'HUNG_SCAN_INTERVAL_MS', invalidNames) ??
    30_000;
  const reconciliationDiffThresholdPct =
    parseOptionalPositiveInt(
      env.RECONCILIATION_DIFF_THRESHOLD_PCT,
      'RECONCILIATION_DIFF_THRESHOLD_PCT',
      invalidNames
    ) ?? 5;
  const ingestMaxBatch =
    parseOptionalPositiveInt(env.LEDGER_INGEST_MAX_BATCH, 'LEDGER_INGEST_MAX_BATCH', invalidNames) ??
    200;
  const bodyLimitBytes =
    parseOptionalPositiveInt(env.LEDGER_BODY_LIMIT_BYTES, 'LEDGER_BODY_LIMIT_BYTES', invalidNames) ??
    1_048_576;
  const queryMaxRangeDays =
    parseOptionalPositiveInt(
      env.LEDGER_QUERY_MAX_RANGE_DAYS,
      'LEDGER_QUERY_MAX_RANGE_DAYS',
      invalidNames
    ) ?? 31;
  const retentionDays =
    parseOptionalNonNegativeInt(env.LEDGER_RETENTION_DAYS, 'LEDGER_RETENTION_DAYS', invalidNames) ??
    180;
  const aggregateRetentionDays =
    parseOptionalNonNegativeInt(
      env.LEDGER_AGGREGATE_RETENTION_DAYS,
      'LEDGER_AGGREGATE_RETENTION_DAYS',
      invalidNames
    ) ?? 400;
  for (const name of invalidNames) missingOrInvalid.add(name);

  if (missingOrInvalid.size > 0) {
    const names = [...missingOrInvalid].sort();
    throw new ConfigError(`missing or invalid environment variables: ${names.join(', ')}`);
  }

  // DATABASE_URL 缺失时已在 missingOrInvalid 记录并于上方抛出，此处必非空
  return {
    databaseUrl: databaseUrl as string,
    adminTokens,
    opsTokens,
    writerTokens,
    port,
    hungTimeoutMs,
    hungScanIntervalMs,
    reconciliationDiffThresholdPct,
    ingestMaxBatch,
    bodyLimitBytes,
    queryMaxRangeDays,
    retentionDays,
    aggregateRetentionDays,
    // 只认字面量 true：拼错的取值在显式比较下不会误开 dry-run（与 adapter 的
    // dropUnsupportedParams 同一姿态）。缺省 false=真正执行删除。
    retentionDryRun: env.LEDGER_RETENTION_DRY_RUN === 'true',
    // 空串/缺省退回 info（src/logging.ts 再次兜底）
    logLevel: env.LOG_LEVEL?.trim() || 'info',
  };
}
