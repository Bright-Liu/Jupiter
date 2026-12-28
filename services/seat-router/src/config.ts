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
  /** 各 Pod 物理槽位容量（SLOT_CAPACITY_PODS 解析产物，podId → 槽位数）；未配置为空 map。 */
  slotCapacityPods: Record<string, number>;
  port: number;
  nodeEnv?: string;
  /**
   * seat-agent 服务基址（SEAT_AGENT_URL）。与 seatAgentToken 同时配置时启用
   * `/v1/chat/completions` 真实分发；任一缺省该路由按 501 占位运行（部署/回滚开关在装配层）。
   */
  seatAgentUrl?: string;
  /** seat-agent 服务间 Bearer 令牌（SEAT_AGENT_SERVICE_TOKEN，Secret 注入）。 */
  seatAgentToken?: string;
  /** 本地回合超时（DISPATCH_ROUND_TIMEOUT_MS）；缺省 90 秒，须小于并发租约 TTL。 */
  dispatchRoundTimeoutMs: number;
  /**
   * 本副本标识（POD_ID，缺省 HOSTNAME）：DispatchService 写身份状态 busy 时的 pod 值，
   * 与 SLOT_CAPACITY_PODS 的 pod 名段同口径。缺省（两者都无）时派发栈不装配，
   * `/v1/chat/completions` 维持 501 占位。
   */
  podId?: string;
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
 * podId 格式（SLOT_CAPACITY_PODS 的 pod 名段）：与排空域 podId 约束同口径
 * （小写字母数字与 .-，1-64 字符），管理面配置不进任何客户端可控键组件。
 */
const SLOT_CAPACITY_POD_PATTERN = /^[-a-z0-9.]{1,64}$/;

/** 槽位数字段：正整数（无符号、无小数点），'0' 与负数都拒绝。 */
const SLOT_CAPACITY_SLOTS_PATTERN = /^\d+$/;

/**
 * 解析 SLOT_CAPACITY_PODS：格式 'pod-a:4,pod-b:4' → podId → 槽位数。
 * 未设置或空白为空 map；非法条目抛 ConfigError，消息只含变量名与条目序号，
 * 绝不回显变量值（与 ConfigError 纪律一致）。重复 pod 名按非法处理
 * （取后者获胜会掩盖配置错误）。
 */
function parseSlotCapacityPods(value: string | undefined): Record<string, number> {
  const entries = (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const pods: Record<string, number> = {};
  for (const [index, entry] of entries.entries()) {
    const separator = entry.indexOf(':');
    const name = separator === -1 ? '' : entry.slice(0, separator);
    const slots = separator === -1 ? '' : entry.slice(separator + 1).trim();
    const slotsNumber = Number(slots);
    const valid =
      SLOT_CAPACITY_POD_PATTERN.test(name) &&
      SLOT_CAPACITY_SLOTS_PATTERN.test(slots) &&
      Number.isInteger(slotsNumber) &&
      slotsNumber >= 1 &&
      !Object.hasOwn(pods, name);
    if (!valid) {
      throw new ConfigError(
        'invalid environment variable: SLOT_CAPACITY_PODS ' +
          `(entry ${index + 1}; expected format 'pod-name:slots' with a pod name of 1-64 chars in [a-z0-9.-] ` +
          'and a positive integer slot count, each pod listed at most once)'
      );
    }
    pods[name] = slotsNumber;
  }
  return pods;
}

const EnvSchema = z.object({
  DATABASE_URL: z.string().trim().min(1),
  REDIS_URL: z.string().trim().min(1),
  ADMIN_TOKENS: z.string().optional(),
  OPS_TOKENS: z.string().optional(),
  TRUSTED_PROXY_CIDRS: z.string().optional(),
  SLOT_CAPACITY_PODS: z.string().optional(),
  PORT: z.coerce.number().int().positive().optional(),
  NODE_ENV: z.string().optional(),
  SEAT_AGENT_URL: z.string().trim().min(1).optional(),
  SEAT_AGENT_SERVICE_TOKEN: z.string().trim().min(1).optional(),
  DISPATCH_ROUND_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  POD_ID: z.string().trim().min(1).optional(),
});

/** 本地回合超时缺省值（毫秒）：须小于 DEFAULT_LEASE_TTL_MS（并发租约 TTL 120 秒）。 */
export const DEFAULT_DISPATCH_ROUND_TIMEOUT_MS = 90_000;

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
    slotCapacityPods: parseSlotCapacityPods(values.SLOT_CAPACITY_PODS),
    port: values.PORT ?? 3000,
    nodeEnv: values.NODE_ENV,
    seatAgentUrl: values.SEAT_AGENT_URL,
    seatAgentToken: values.SEAT_AGENT_SERVICE_TOKEN,
    dispatchRoundTimeoutMs: values.DISPATCH_ROUND_TIMEOUT_MS ?? DEFAULT_DISPATCH_ROUND_TIMEOUT_MS,
    podId: values.POD_ID ?? normalizeHostnamePodId(env.HOSTNAME),
  };
}

/** HOSTNAME → podId 兜底：空白串视为未配置（k8s 下 HOSTNAME 即 Pod 名）。 */
function normalizeHostnamePodId(hostname: string | undefined): string | undefined {
  if (typeof hostname !== 'string') return undefined;
  const trimmed = hostname.trim();
  return trimmed === '' ? undefined : trimmed;
}
