/**
 * POC 形态配置（Task 2 起从生产配置派生）。
 *
 * loadShellConfig 现在内部走 loadProductionConfig（zod fail-fast）：身份配置缺失或
 * 成对校验不过时直接抛 ConfigError，满足 tasks.md 1.2「缺失必需配置时启动失败且
 * 不输出秘密值」。直接构造 ShellConfig 的旧路径保留为 shellConfigFromProduction，
 * 供测试与后续任务注入派生值。
 */
import { loadProductionConfig, type ProductionConfig } from './config.js';
import type { ResolvedAgyAcpConfig } from './vendor/types.js';

/** Server-side configuration resolved from environment variables (no schema library in the POC). */
export interface ShellConfig {
  agy: ResolvedAgyAcpConfig;
  port: number;
  /** When set, /v1/* requires `Authorization: Bearer <token>`. Fixes POC 01 defect V1. */
  authToken?: string;
  /** Serving identity (Task 2 起)：透传给台账事件与 /healthz 观测面。 */
  identityId?: string;
  /** Identity directory root；存在时 agy.extraAgyArgs 注入目录隔离参数。 */
  identityRoot?: string;
  /** 单回合超时（毫秒）；>0 时回合超时 abort 并以 504 终止（Task 3）。 */
  roundTimeoutMs: number;
  /** 用量归一口径标识（Task 5）：normalizeUsage 消费，取 ProductionConfig.quotatype。 */
  quotatype: string;
  /** 台账 caller/scope/pod/slot 维度（Task 6 LedgerSink 映射与指标标签消费）。 */
  callerId: string;
  scope: string;
  pod: string | null;
  slot: number | null;
  /** 挂起工具回合独立 TTL（毫秒，harden-agy-runtime #22）：worker-pool 消费。 */
  toolPendingTtlMs: number;
  /** 图像输入配置（add-multimodal-image-input tasks 2.3）：翻译层门控与限制消费。 */
  image: {
    inputEnabled: boolean;
    maxCount: number;
    maxBytes: number;
    totalMaxEncodedBytes: number;
    visionModels: readonly string[];
    remoteUrlMode: 'deny' | 'allowlist-proxy' | 'passthrough';
    remoteAllowedHosts: readonly string[];
    fetchConnectTimeoutMs: number;
    fetchTotalTimeoutMs: number;
    fetchMaxRedirectHops: number;
  };
  /** 轨迹会话文件保留清理（harden-agy-runtime #24）：server 调度与清理模块消费。 */
  trajectoryRetentionDays: number;
  trajectoryCleanupEnabled: boolean;
  trajectoryCleanupDryRun: boolean;
  /** 台账 HTTP 上报配置（complete-ledger-pipeline tasks 2.5）：server sink 装配消费。 */
  ledger: {
    url: string | null;
    token: string | null;
    enabled: boolean;
  };
  breaker: {
    /** Rolling window (ms) for counting upstream 429s. Default 10 min per production design 6.2. */
    windowMs: number;
    /** Number of 429s within the window that trips identity cooldown. Default 2. */
    rateLimitThreshold: number;
    /** Cooldown duration (ms) once tripped. Default 10 min. */
    cooldownMs: number;
  };
}

/** 从生产配置派生 POC ShellConfig；identityRoot 存在时注入 agy 目录隔离参数。 */
export function shellConfigFromProduction(cfg: ProductionConfig): ShellConfig {
  const agy: ResolvedAgyAcpConfig = {
    providerId: 'agy-shell',
    providerName: 'Agy Shell (POC 03)',
    agyPath: cfg.agyPath,
    // agy 1.6.2 语言服务器拒绝绝对路径目录参数（2026-12-29 真机实锤「must not be
    // absolute」），且绝对路径会被 agy 另行改写出 app-/gemini 嵌套目录。改用
    // 「每身份一个普通用户家目录」形态：cwd=identityRoot + HOME=identityRoot
    // （main.ts 启动时钉入），agy 全部状态按缺省布局落 <identityRoot>/.gemini，
    // 与手动签发（cd <root> 且 HOME=<root> 裸 acp --login）完全一致；
    // 不再传 --gemini-dir/--app-data-dir。identityRoot 未配置时维持 POC 行为
    // （临时 cwd、宿主 HOME）。
    workingDirectory: cfg.identityRoot,
    // 生产身份路径放开 agy 工具权限门：Pod 内无 ACP 审批者（POC 时代审批在 dsh UI），
    // 缺省 deny 会让 agent 所有工具调用被拒、只会回复「未获得授权」（2026-12-29 真机实锤）。
    // --dangerously-skip-permissions 下 agy 在 Pod 沙箱内自主执行：根文件系统只读、
    // 非 root、可写仅身份工作集与 /tmp、出网走代理——产品取舍由坐席链路拍板（2026-12-29）。
    ...(cfg.identityRoot !== undefined ? { extraAgyArgs: ['--dangerously-skip-permissions'] } : {}),
    idleTtlMs: cfg.idleTtlMs,
    batchWindowMs: 25,
    startupTimeoutMs: cfg.startupTimeoutMs,
    requestTimeoutMs: 0,
    maxToolOutputBytes: 0,
    maxContextWindow: 500_000,
    resumeSessions: true,
    toolPendingTtlMs: cfg.toolPendingTtlMs,
  };
  return {
    agy,
    port: cfg.port,
    ...(cfg.authToken !== undefined ? { authToken: cfg.authToken } : {}),
    ...(cfg.identityId !== undefined ? { identityId: cfg.identityId } : {}),
    ...(cfg.identityRoot !== undefined ? { identityRoot: cfg.identityRoot } : {}),
    roundTimeoutMs: cfg.roundTimeoutMs,
    quotatype: cfg.quotatype,
    callerId: cfg.callerId,
    scope: cfg.scope,
    pod: cfg.pod,
    slot: cfg.slot,
    toolPendingTtlMs: cfg.toolPendingTtlMs,
    image: cfg.image,
    trajectoryRetentionDays: cfg.trajectoryRetentionDays,
    trajectoryCleanupEnabled: cfg.trajectoryCleanupEnabled,
    trajectoryCleanupDryRun: cfg.trajectoryCleanupDryRun,
    ledger: cfg.ledger,
    breaker: {
      windowMs: cfg.breaker.windowMs,
      rateLimitThreshold: cfg.breaker.rateLimitThreshold,
      cooldownMs: cfg.breaker.cooldownMs,
    },
  };
}

/** 解析环境变量为 POC ShellConfig；内部经 loadProductionConfig 做 fail-fast 校验。 */
export function loadShellConfig(env: NodeJS.ProcessEnv = process.env): ShellConfig {
  return shellConfigFromProduction(loadProductionConfig(env));
}
