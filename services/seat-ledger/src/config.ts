/**
 * 服务运行配置（task 9 的 loadConfig）。
 *
 * 全部来自环境变量，禁止默认连接串与默认令牌。鉴权语义对齐 seat-router 的
 * ADMIN_TOKENS/OPS_TOKENS：逗号分隔环境变量，两组至少一组非空。
 */

export interface LedgerConfig {
  /** 台账库连接串，例如 postgres://postgres:postgres@localhost:5433/seat_ledger */
  databaseUrl: string;
  /** admin 角色 token 集合（可查询全部数据并触发对账）。 */
  adminTokens: string[];
  /** ops 角色 token 集合（只读运维视角）。 */
  opsTokens: string[];
  /** HTTP 监听端口，默认 3100。 */
  port: number;
  /** 悬挂尝试判定超时（毫秒），默认 300000。 */
  hungTimeoutMs: number;
  /** 悬挂尝试扫描间隔（毫秒），默认 30000。 */
  hungScanIntervalMs: number;
  /** 对账差额告警阈值（百分比），默认 5。 */
  reconciliationDiffThresholdPct: number;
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
 * 从进程环境加载并校验配置。
 * 校验失败时抛出 ConfigError，message 只列出缺失或非法的环境变量名，不含任何值。
 */
export function loadConfig(env: NodeJS.ProcessEnv): LedgerConfig {
  const missingOrInvalid = new Set<string>();

  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) missingOrInvalid.add('DATABASE_URL');

  const adminTokens = splitEnvList(env.ADMIN_TOKENS);
  const opsTokens = splitEnvList(env.OPS_TOKENS);
  // 跨字段规则：两组 token 至少一组非空（对齐 seat-router 的语义）
  if (adminTokens.length === 0 && opsTokens.length === 0) {
    missingOrInvalid.add('ADMIN_TOKENS');
    missingOrInvalid.add('OPS_TOKENS');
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
    port,
    hungTimeoutMs,
    hungScanIntervalMs,
    reconciliationDiffThresholdPct,
  };
}
