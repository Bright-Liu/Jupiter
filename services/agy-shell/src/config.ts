/**
 * agy-shell 生产配置（tasks.md 1.2）：zod fail-fast 解析环境变量。
 *
 * 纪律（tasks.md 1.2）：缺失必需配置时启动失败，且任何错误信息不得输出秘密值——
 * ConfigError.message 只含字段名与缺失事实，末尾拼接 redactEnv() 的变量名清单防意外。
 *
 * 环境变量（缺省值）：
 * - AGY_SHELL_IDENTITY_ID / AGY_SHELL_IDENTITY_ROOT：必需，必须成对给出；ROOT 下派生
 *   geminiDir=<root>/gemini、appDataDir=<root>/app-data（Task 6 双身份隔离的基础）。
 * - AGY_SHELL_PORT（8787）、AGY_SHELL_IDLE_MINUTES（15）、AGY_SHELL_ROUND_TIMEOUT_MS（300000）、
 *   AGY_SHELL_STARTUP_TIMEOUT_MS（30000）、AGY_SHELL_WINDOW_MS（600000）、
 *   AGY_SHELL_429_THRESHOLD（2）、AGY_SHELL_COOLDOWN_MS（600000）。
 * - AGY_SHELL_TOKEN：可选，设置后 /v1/* 要求 Bearer 鉴权（POC 01 缺陷 V1 修复的延续）。
 * - AGY_SHELL_QUOTATYPE（'arjuna'）：用量归一口径标识，Task 4 消费。
 * - AGY_SHELL_CALLER_ID（'seat-agent'）、AGY_SHELL_SCOPE（'local'）：台账 caller/scope
 *   维度（Task 6 LedgerSink 映射与 jupiter_request_duration_ms 标签消费）。
 * - AGY_SHELL_POD / AGY_SHELL_SLOT：可选，容器 Pod 标识与槽位号；缺省 null（本机
 *   进程形态无 Pod/槽位），台账 seat 组允许 null。
 * - AGY_SHELL_TOOL_PENDING_TTL_MS（600000）：挂起工具回合独立 TTL（harden-agy-runtime
 *   #22）：工具批次派出后等待续接的上限，到期取消挂起调用与 ACP prompt 并计超时指标；
 *   正数校验，0 不做「禁用」语义（避免再次出现无界挂起，需要等价停用时给极大值）。
 * - AGY_SHELL_TRAJECTORY_RETENTION_DAYS（14）/ _CLEANUP_ENABLED（true）/ _DRY_RUN（false）：
 *   轨迹会话文件保留清理（harden-agy-runtime #24）：按 mtime 清理 conversations/ 过期
 *   .db/.db-wal/.db-shm；ENABLED=false 不调度清理任务，DRY_RUN=true 只记录待删清单不删。
 * - AGY_BIN：可选，agy 可执行文件路径。
 */
import path from 'node:path';
import { z } from 'zod';

/** 配置解析失败。message 只含字段名与缺失事实，绝不回显环境变量值。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** 本服务消费的环境变量名（redactEnv 与文档清单同源，避免漂移）。 */
export const KNOWN_ENV_NAMES: readonly string[] = [
  'AGY_SHELL_IDENTITY_ID',
  'AGY_SHELL_IDENTITY_ROOT',
  'AGY_SHELL_PORT',
  'AGY_SHELL_IDLE_MINUTES',
  'AGY_SHELL_ROUND_TIMEOUT_MS',
  'AGY_SHELL_STARTUP_TIMEOUT_MS',
  'AGY_SHELL_WINDOW_MS',
  'AGY_SHELL_429_THRESHOLD',
  'AGY_SHELL_COOLDOWN_MS',
  'AGY_SHELL_TOKEN',
  'AGY_SHELL_QUOTATYPE',
  'AGY_SHELL_CALLER_ID',
  'AGY_SHELL_SCOPE',
  'AGY_SHELL_POD',
  'AGY_SHELL_SLOT',
  'AGY_SHELL_READY_FILE',
  'AGY_SHELL_TOOL_PENDING_TTL_MS',
  'AGY_SHELL_TRAJECTORY_RETENTION_DAYS',
  'AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED',
  'AGY_SHELL_TRAJECTORY_CLEANUP_DRY_RUN',
  'LEDGER_URL',
  'LEDGER_WRITER_TOKEN',
  'LEDGER_ENABLED',
  'AGY_BIN',
  'AGY_STATE_DIR',
];

/**
 * 环境变量摘要：只列变量名与 [REDACTED]/(unset) 占位符，永不输出值。
 * 用于拼进 ConfigError.message，让运维能看到哪些变量已设置而不泄漏内容。
 */
export function redactEnv(env: NodeJS.ProcessEnv): string {
  return KNOWN_ENV_NAMES.map((name) => `${name}=${env[name] !== undefined && env[name] !== '' ? '[REDACTED]' : '(unset)'}`).join(' ');
}

/** 数字字段：trim 后空串按未设置处理（回落默认值），非数字报字段名不报值。 */
function numberField(name: string, defaultValue: number, refine?: { test: (n: number) => boolean; fact: string }) {
  const base = z
    .number({ message: `${name} 必须是数字` })
    .refine((n) => refine === undefined || refine.test(n), {
      message: refine === undefined ? `${name} 数值不合法` : `${name} ${refine.fact}`,
    })
    .default(defaultValue);
  return z.preprocess((raw) => {
    if (raw === undefined) return undefined;
    const s = String(raw).trim();
    if (s === '') return undefined;
    const n = Number(s);
    return Number.isNaN(n) ? raw : n;
  }, base);
}

/** 可选字符串字段：trim 后空串按未设置处理。 */
function optionalString(name: string) {
  return z.preprocess((raw) => {
    if (raw === undefined) return undefined;
    const s = String(raw).trim();
    return s === '' ? undefined : s;
  }, z.string().min(1, { message: `${name} 不能为空` }).optional());
}

/** 可选非负整数字段（槽位号）：trim 后空串按未设置处理，输出 number | undefined。 */
function optionalNonNegativeInt(name: string) {
  return z.preprocess((raw) => {
    if (raw === undefined) return undefined;
    const s = String(raw).trim();
    if (s === '') return undefined;
    const n = Number(s);
    return Number.isNaN(n) ? raw : n;
  }, z.number({ message: `${name} 必须是数字` }).int().nonnegative({ message: `${name} 必须是非负整数` }).optional());
}

/**
 * 布尔字段（harden-agy-runtime 开关）：'1'/'true' → true，'0'/'false' → false，
 * 未设置/空串取缺省值；其他值报字段名不报值。
 */
function booleanField(name: string, defaultValue: boolean) {
  return z.preprocess((raw) => {
    if (raw === undefined) return defaultValue;
    const s = String(raw).trim();
    if (s === '') return defaultValue;
    if (s === '1' || s.toLowerCase() === 'true') return true;
    if (s === '0' || s.toLowerCase() === 'false') return false;
    return raw;
  }, z.boolean({ message: `${name} 必须是布尔（1/true/0/false）` }).default(defaultValue));
}

const envSchema = z
  .object({
    AGY_SHELL_IDENTITY_ID: optionalString('AGY_SHELL_IDENTITY_ID'),
    AGY_SHELL_IDENTITY_ROOT: optionalString('AGY_SHELL_IDENTITY_ROOT'),
    AGY_SHELL_PORT: numberField('AGY_SHELL_PORT', 8787, {
      test: (n) => Number.isInteger(n) && n >= 0 && n <= 65535,
      fact: '必须是 0-65535 的整数',
    }),
    AGY_SHELL_IDLE_MINUTES: numberField('AGY_SHELL_IDLE_MINUTES', 15, {
      test: (n) => Number.isFinite(n) && n > 0,
      fact: '必须大于 0',
    }),
    AGY_SHELL_ROUND_TIMEOUT_MS: numberField('AGY_SHELL_ROUND_TIMEOUT_MS', 300_000, {
      test: (n) => Number.isFinite(n) && n > 0,
      fact: '必须大于 0',
    }),
    AGY_SHELL_STARTUP_TIMEOUT_MS: numberField('AGY_SHELL_STARTUP_TIMEOUT_MS', 30_000, {
      test: (n) => Number.isFinite(n) && n > 0,
      fact: '必须大于 0',
    }),
    AGY_SHELL_WINDOW_MS: numberField('AGY_SHELL_WINDOW_MS', 600_000, {
      test: (n) => Number.isFinite(n) && n > 0,
      fact: '必须大于 0',
    }),
    AGY_SHELL_429_THRESHOLD: numberField('AGY_SHELL_429_THRESHOLD', 2, {
      test: (n) => Number.isInteger(n) && n >= 1,
      fact: '必须是大于等于 1 的整数',
    }),
    AGY_SHELL_COOLDOWN_MS: numberField('AGY_SHELL_COOLDOWN_MS', 600_000, {
      test: (n) => Number.isFinite(n) && n > 0,
      fact: '必须大于 0',
    }),
    AGY_SHELL_TOKEN: optionalString('AGY_SHELL_TOKEN'),
    AGY_SHELL_QUOTATYPE: optionalString('AGY_SHELL_QUOTATYPE'),
    AGY_SHELL_CALLER_ID: optionalString('AGY_SHELL_CALLER_ID'),
    AGY_SHELL_SCOPE: optionalString('AGY_SHELL_SCOPE'),
    AGY_SHELL_POD: optionalString('AGY_SHELL_POD'),
    AGY_SHELL_SLOT: optionalNonNegativeInt('AGY_SHELL_SLOT'),
    AGY_SHELL_TOOL_PENDING_TTL_MS: numberField('AGY_SHELL_TOOL_PENDING_TTL_MS', 600_000, {
      test: (n) => Number.isFinite(n) && n > 0,
      fact: '必须大于 0',
    }),
    AGY_SHELL_TRAJECTORY_RETENTION_DAYS: numberField('AGY_SHELL_TRAJECTORY_RETENTION_DAYS', 14, {
      test: (n) => Number.isInteger(n) && n > 0,
      fact: '必须是大于 0 的整数',
    }),
    AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED: booleanField('AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED', true),
    AGY_SHELL_TRAJECTORY_CLEANUP_DRY_RUN: booleanField('AGY_SHELL_TRAJECTORY_CLEANUP_DRY_RUN', false),
    // 图像输入配置（add-multimodal-image-input tasks 2.3，design D5 缺省保守值）：
    // 开关缺省 true（harden-agy-runtime 1.4 已上线 data URI 单图）；限制缺省值与
    // 契约 DEFAULT_IMAGE_* 常量一致；远程 URL 缺省 deny（fetch 实现落地前
    // allowlist-proxy/passthrough 仅登记配置，翻译层仍按 deny 拒绝远程 URL）。
    AGY_SHELL_IMAGE_INPUT_ENABLED: booleanField('AGY_SHELL_IMAGE_INPUT_ENABLED', true),
    AGY_SHELL_IMAGE_MAX_COUNT: numberField('AGY_SHELL_IMAGE_MAX_COUNT', 4, {
      test: (n) => Number.isInteger(n) && n >= 0,
      fact: '必须是非负整数',
    }),
    AGY_SHELL_IMAGE_MAX_BYTES: numberField('AGY_SHELL_IMAGE_MAX_BYTES', 4 * 1024 * 1024, {
      test: (n) => Number.isInteger(n) && n > 0,
      fact: '必须是大于 0 的整数',
    }),
    AGY_SHELL_IMAGE_TOTAL_MAX_ENCODED_BYTES: numberField(
      'AGY_SHELL_IMAGE_TOTAL_MAX_ENCODED_BYTES',
      6 * 1024 * 1024,
      { test: (n) => Number.isInteger(n) && n > 0, fact: '必须是大于 0 的整数' },
    ),
    AGY_SHELL_VISION_MODELS: optionalString('AGY_SHELL_VISION_MODELS'),
    AGY_SHELL_IMAGE_REMOTE_URL_MODE: z.preprocess(
      (raw) => (raw === undefined || String(raw).trim() === '' ? undefined : String(raw).trim()),
      z.enum(['deny', 'allowlist-proxy', 'passthrough']).optional(),
    ),
    AGY_SHELL_IMAGE_REMOTE_ALLOWED_HOSTS: optionalString('AGY_SHELL_IMAGE_REMOTE_ALLOWED_HOSTS'),
    AGY_SHELL_IMAGE_FETCH_CONNECT_TIMEOUT_MS: numberField('AGY_SHELL_IMAGE_FETCH_CONNECT_TIMEOUT_MS', 5_000, {
      test: (n) => Number.isInteger(n) && n > 0,
      fact: '必须是大于 0 的整数',
    }),
    AGY_SHELL_IMAGE_FETCH_TOTAL_TIMEOUT_MS: numberField('AGY_SHELL_IMAGE_FETCH_TOTAL_TIMEOUT_MS', 10_000, {
      test: (n) => Number.isInteger(n) && n > 0,
      fact: '必须是大于 0 的整数',
    }),
    AGY_SHELL_IMAGE_FETCH_MAX_REDIRECT_HOPS: numberField('AGY_SHELL_IMAGE_FETCH_MAX_REDIRECT_HOPS', 2, {
      test: (n) => Number.isInteger(n) && n >= 0,
      fact: '必须是非负整数',
    }),
    // 台账 HTTP 上报（complete-ledger-pipeline tasks 2.5）：URL 缺省不上报；
    // LEDGER_WRITER_TOKEN 是服务间写令牌（redactEnv 只列名不列值）；enabled
    // 缺省 true（URL 存在即上报），字面量 false 是部署回滚开关。
    LEDGER_URL: optionalString('LEDGER_URL'),
    LEDGER_WRITER_TOKEN: optionalString('LEDGER_WRITER_TOKEN'),
    LEDGER_ENABLED: booleanField('LEDGER_ENABLED', true),
    AGY_BIN: optionalString('AGY_BIN'),
  })
  .superRefine((val, ctx) => {
    const idGiven = val.AGY_SHELL_IDENTITY_ID !== undefined;
    const rootGiven = val.AGY_SHELL_IDENTITY_ROOT !== undefined;
    if (idGiven && !rootGiven) {
      ctx.addIssue({
        code: 'custom',
        message: 'AGY_SHELL_IDENTITY_ID 与 AGY_SHELL_IDENTITY_ROOT 必须成对配置：当前仅配置了 AGY_SHELL_IDENTITY_ID，缺少 AGY_SHELL_IDENTITY_ROOT',
      });
      return;
    }
    if (!idGiven && rootGiven) {
      ctx.addIssue({
        code: 'custom',
        message: 'AGY_SHELL_IDENTITY_ID 与 AGY_SHELL_IDENTITY_ROOT 必须成对配置：当前仅配置了 AGY_SHELL_IDENTITY_ROOT，缺少 AGY_SHELL_IDENTITY_ID',
      });
      return;
    }
    if (!idGiven && !rootGiven) {
      ctx.addIssue({
        code: 'custom',
        message: '缺少必需配置：AGY_SHELL_IDENTITY_ID 与 AGY_SHELL_IDENTITY_ROOT 必须成对给出',
      });
    }
  });

/** 生产配置解析结果。geminiDir/appDataDir/extraAgyArgs 由 identityRoot 派生。 */
export interface ProductionConfig {
  identityId: string;
  identityRoot: string;
  /** agy 会话状态目录：<identityRoot>/gemini。 */
  geminiDir: string;
  /** agy 应用数据目录：<identityRoot>/app-data。 */
  appDataDir: string;
  /** 注入 agy 的隔离参数（worker-pool 拼在 --process-per-session 之前）。 */
  extraAgyArgs: readonly string[];
  agyPath?: string;
  port: number;
  idleMinutes: number;
  idleTtlMs: number;
  /** 单回合超时（毫秒），0 之外的正数；Task 3 的回合超时取消消费。 */
  roundTimeoutMs: number;
  startupTimeoutMs: number;
  authToken?: string;
  /** 用量归一口径标识（Task 4 normalizeUsage 消费）。 */
  quotatype: string;
  /** 台账 caller 维度（Task 6 LedgerSink 与请求耗时指标标签消费）。 */
  callerId: string;
  /** 台账 scope 维度（项目/许可域）。 */
  scope: string;
  /** 容器 Pod 标识；本机进程形态为 null。 */
  pod: string | null;
  /** 物理槽位号；本机进程形态为 null。 */
  slot: number | null;
  /** 挂起工具回合独立 TTL（毫秒，harden-agy-runtime #22）；正数，无 0 禁用语义。 */
  toolPendingTtlMs: number;
  /** 图像输入配置（add-multimodal-image-input tasks 2.3/2.5）：缺省与契约 D5 一致。 */
  image: {
    /** 总开关（AGY_SHELL_IMAGE_INPUT_ENABLED，缺省 true）。 */
    inputEnabled: boolean;
    /** 单请求图片数上限（AGY_SHELL_IMAGE_MAX_COUNT，缺省 4）。 */
    maxCount: number;
    /** 单图解码字节上限（AGY_SHELL_IMAGE_MAX_BYTES，缺省 4 MiB）。 */
    maxBytes: number;
    /** 单请求 base64 编码总量上限（AGY_SHELL_IMAGE_TOTAL_MAX_ENCODED_BYTES，缺省 6 MiB）。 */
    totalMaxEncodedBytes: number;
    /** 视觉白名单模型（AGY_SHELL_VISION_MODELS，逗号分隔，缺省空=无视觉模型）。 */
    visionModels: readonly string[];
    /** 远程 URL 模式（AGY_SHELL_IMAGE_REMOTE_URL_MODE，缺省 deny）。 */
    remoteUrlMode: 'deny' | 'allowlist-proxy' | 'passthrough';
    /** 远程白名单主机（AGY_SHELL_IMAGE_REMOTE_ALLOWED_HOSTS，逗号分隔）。 */
    remoteAllowedHosts: readonly string[];
    /** 远程抓取连接超时毫秒（AGY_SHELL_IMAGE_FETCH_CONNECT_TIMEOUT_MS，缺省 5000）。 */
    fetchConnectTimeoutMs: number;
    /** 远程抓取总体超时毫秒（AGY_SHELL_IMAGE_FETCH_TOTAL_TIMEOUT_MS，缺省 10000）。 */
    fetchTotalTimeoutMs: number;
    /** 重定向最大跳数（AGY_SHELL_IMAGE_FETCH_MAX_REDIRECT_HOPS，缺省 2）。 */
    fetchMaxRedirectHops: number;
  };
  /** 轨迹会话文件保留期（天，harden-agy-runtime #24）。 */
  trajectoryRetentionDays: number;
  /** 轨迹清理开关：false 时清理任务不调度。 */
  trajectoryCleanupEnabled: boolean;
  /** 轨迹清理 dry-run：true 时只记录待删清单不删除。 */
  trajectoryCleanupDryRun: boolean;
  /** 台账 HTTP 上报配置（complete-ledger-pipeline tasks 2.5）：url null=不上报。 */
  ledger: {
    /** seat-ledger 基地址（LEDGER_URL）；null 为未配置（不上报）。 */
    url: string | null;
    /** 服务间写令牌（LEDGER_WRITER_TOKEN，与 seat-ledger LEDGER_WRITER_TOKENS 某项同值）。 */
    token: string | null;
    /** 显式开关（LEDGER_ENABLED，缺省 true；false 是部署回滚开关）。 */
    enabled: boolean;
  };
  breaker: {
    windowMs: number;
    rateLimitThreshold: number;
    cooldownMs: number;
  };
}

/** 解析生产配置；任何失败抛 ConfigError，message 不含环境变量值。 */
export function loadProductionConfig(env: NodeJS.ProcessEnv = process.env): ProductionConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const facts = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new ConfigError(`agy-shell 配置解析失败：${facts}\n[env] ${redactEnv(env)}`);
  }
  const v = parsed.data;
  // superRefine 已保证成对；这里做类型收窄。
  const identityId = v.AGY_SHELL_IDENTITY_ID;
  const identityRoot = v.AGY_SHELL_IDENTITY_ROOT;
  if (identityId === undefined || identityRoot === undefined) {
    throw new ConfigError(`agy-shell 配置解析失败：身份配置缺失\n[env] ${redactEnv(env)}`);
  }
  const geminiDir = path.join(identityRoot, 'gemini');
  const appDataDir = path.join(identityRoot, 'app-data');
  return {
    identityId,
    identityRoot,
    geminiDir,
    appDataDir,
    extraAgyArgs: ['--gemini-dir', geminiDir, '--app-data-dir', appDataDir],
    ...(v.AGY_BIN !== undefined ? { agyPath: v.AGY_BIN } : {}),
    port: v.AGY_SHELL_PORT,
    idleMinutes: v.AGY_SHELL_IDLE_MINUTES,
    idleTtlMs: Math.round(v.AGY_SHELL_IDLE_MINUTES * 60_000),
    roundTimeoutMs: v.AGY_SHELL_ROUND_TIMEOUT_MS,
    startupTimeoutMs: v.AGY_SHELL_STARTUP_TIMEOUT_MS,
    ...(v.AGY_SHELL_TOKEN !== undefined ? { authToken: v.AGY_SHELL_TOKEN } : {}),
    quotatype: v.AGY_SHELL_QUOTATYPE ?? 'arjuna',
    callerId: v.AGY_SHELL_CALLER_ID ?? 'seat-agent',
    scope: v.AGY_SHELL_SCOPE ?? 'local',
    pod: v.AGY_SHELL_POD ?? null,
    slot: v.AGY_SHELL_SLOT ?? null,
    toolPendingTtlMs: v.AGY_SHELL_TOOL_PENDING_TTL_MS,
    image: {
      inputEnabled: v.AGY_SHELL_IMAGE_INPUT_ENABLED,
      maxCount: v.AGY_SHELL_IMAGE_MAX_COUNT,
      maxBytes: v.AGY_SHELL_IMAGE_MAX_BYTES,
      totalMaxEncodedBytes: v.AGY_SHELL_IMAGE_TOTAL_MAX_ENCODED_BYTES,
      visionModels: (v.AGY_SHELL_VISION_MODELS ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ''),
      remoteUrlMode: v.AGY_SHELL_IMAGE_REMOTE_URL_MODE ?? 'deny',
      remoteAllowedHosts: (v.AGY_SHELL_IMAGE_REMOTE_ALLOWED_HOSTS ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ''),
      fetchConnectTimeoutMs: v.AGY_SHELL_IMAGE_FETCH_CONNECT_TIMEOUT_MS,
      fetchTotalTimeoutMs: v.AGY_SHELL_IMAGE_FETCH_TOTAL_TIMEOUT_MS,
      fetchMaxRedirectHops: v.AGY_SHELL_IMAGE_FETCH_MAX_REDIRECT_HOPS,
    },
    trajectoryRetentionDays: v.AGY_SHELL_TRAJECTORY_RETENTION_DAYS,
    trajectoryCleanupEnabled: v.AGY_SHELL_TRAJECTORY_CLEANUP_ENABLED,
    trajectoryCleanupDryRun: v.AGY_SHELL_TRAJECTORY_CLEANUP_DRY_RUN,
    ledger: {
      url: v.LEDGER_URL ?? null,
      token: v.LEDGER_WRITER_TOKEN ?? null,
      enabled: v.LEDGER_ENABLED,
    },
    breaker: {
      windowMs: v.AGY_SHELL_WINDOW_MS,
      rateLimitThreshold: v.AGY_SHELL_429_THRESHOLD,
      cooldownMs: v.AGY_SHELL_COOLDOWN_MS,
    },
  };
}
