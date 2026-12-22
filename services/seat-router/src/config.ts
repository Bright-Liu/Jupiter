import { z } from 'zod';

/**
 * 服务运行配置。全部来自环境变量或部署平台的密钥注入，禁止出现默认连接串或默认令牌。
 */
export interface AppConfig {
  databaseUrl: string;
  redisUrl: string;
  adminTokens: string[];
  opsTokens: string[];
  trustedProxyCidrs: string[];
  port: number;
  nodeEnv?: string;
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

const EnvSchema = z.object({
  DATABASE_URL: z.string().trim().min(1),
  REDIS_URL: z.string().trim().min(1),
  ADMIN_TOKENS: z.string().optional(),
  OPS_TOKENS: z.string().optional(),
  TRUSTED_PROXY_CIDRS: z.string().optional(),
  PORT: z.coerce.number().int().positive().optional(),
  NODE_ENV: z.string().optional(),
});

/**
 * 从进程环境加载并校验配置。
 * 校验失败时抛出 ConfigError，message 只列出缺失或非法的环境变量名。
 */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const missingOrInvalid = new Set<string>();
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      for (const part of issue.path) {
        if (typeof part === 'string' && part.length > 0) missingOrInvalid.add(part);
      }
    }
  }

  // 跨字段规则放在 schema 外：zod 的 refine 在基础校验失败时会被跳过。
  const adminTokens = splitEnvList(env.ADMIN_TOKENS);
  const opsTokens = splitEnvList(env.OPS_TOKENS);
  if (adminTokens.length === 0 && opsTokens.length === 0) {
    missingOrInvalid.add('ADMIN_TOKENS');
    missingOrInvalid.add('OPS_TOKENS');
  }

  if (!parsed.success || missingOrInvalid.size > 0) {
    const names = [...missingOrInvalid].sort();
    throw new ConfigError(`missing or invalid environment variables: ${names.join(', ')}`);
  }

  const values = parsed.data;
  return {
    databaseUrl: values.DATABASE_URL,
    redisUrl: values.REDIS_URL,
    adminTokens: splitEnvList(values.ADMIN_TOKENS),
    opsTokens: splitEnvList(values.OPS_TOKENS),
    trustedProxyCidrs: splitEnvList(values.TRUSTED_PROXY_CIDRS),
    port: values.PORT ?? 3000,
    nodeEnv: values.NODE_ENV,
  };
}
