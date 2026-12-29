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
  /**
   * 请求体上限（字节）（REQUEST_BODY_LIMIT_BYTES，缺省 32 MiB，最小 1 MiB）。
   * 覆盖 Fastify 默认 1 MiB——/v1/messages 面向 Claude Code 直连，每轮重放全量
   * 上下文，1 MiB 必然 413（评审 P1）。
   */
  requestBodyLimitBytes: number;
  nodeEnv?: string;
  /**
   * seat-agent 服务基址（SEAT_AGENT_URL）。与 seatAgentToken 同时配置时启用
   * `/v1/chat/completions` 真实分发；任一缺省该路由按 501 占位运行（部署/回滚开关在装配层）。
   */
  seatAgentUrl?: string;
  /** seat-agent 服务间 Bearer 令牌（SEAT_AGENT_SERVICE_TOKEN，Secret 注入）。 */
  seatAgentToken?: string;
  /**
   * 属主映射（SEAT_AGENT_OWNER_MAP，add-pool-multinode 2.2/design D4）：`identityId:podName`
   * 逗号分隔，严格解析（非法条目 ConfigError、不回显值）。空 map=单节点兼容回退
   * （不区分属主旧行为）；非空 map=多节点模式，dispatch 按身份查属主 Pod，缺条目
   * fail closed 503 不发起 agent 调用。多副本部署（>1 router 副本）下空 map 必须
   * 拒绝进入多节点派发，由启动/部署校验拦截（design D4）。
   */
  seatAgentOwnerMap: Record<string, string>;
  /**
   * 每 Pod 基址模板（SEAT_AGENT_POD_URL_TEMPLATE，可选）：占位符仅允许 `{pod}`，
   * 如 `http://{pod}.seat-agent-headless.<ns>.svc.cluster.local:8790`；属主映射
   * 非空时 MUST 配置，否则定向派发无基址可用（装配校验）。
   */
  seatAgentPodUrlTemplate?: string;
  /** 本地回合超时（DISPATCH_ROUND_TIMEOUT_MS）；缺省 90 秒。关闭租约续期时须小于租约 TTL。 */
  dispatchRoundTimeoutMs: number;
  /**
   * 本副本标识（POD_ID，缺省 HOSTNAME）：DispatchService 写身份状态 busy 时的 pod 值，
   * 与 SLOT_CAPACITY_PODS 的 pod 名段同口径。缺省（两者都无）时派发栈不装配，
   * `/v1/chat/completions` 维持 501 占位。
   */
  podId?: string;
  /** 对账循环总开关（SCHEDULING_RECONCILE_ENABLED，默认 true）：关闭则不启动周期对账。 */
  schedulingReconcileEnabled: boolean;
  /** 对账循环间隔（毫秒）（SCHEDULING_RECONCILE_INTERVAL_MS，默认 60000，最小 10000）。 */
  schedulingReconcileIntervalMs: number;
  /** 身份状态指标观测间隔（毫秒）（SCHEDULING_STATE_METRICS_INTERVAL_MS，默认 60000，最小 5000；0=关闭）。 */
  schedulingStateMetricsIntervalMs: number;
  /** 副本心跳开关（SCHEDULING_POD_HEARTBEAT_ENABLED，默认 true）：关闭则健康集合回退状态扫描。 */
  schedulingPodHeartbeatEnabled: boolean;
  /** 副本心跳写入间隔（毫秒）（SCHEDULING_POD_HEARTBEAT_INTERVAL_MS，默认 15000，最小 1000）。 */
  schedulingPodHeartbeatIntervalMs: number;
  /** 副本心跳键 TTL（毫秒）（SCHEDULING_POD_HEARTBEAT_TTL_MS，默认 45000，不小于心跳间隔）。 */
  schedulingPodHeartbeatTtlMs: number;
  /** 并发租约 TTL（毫秒）（DISPATCH_LEASE_TTL_MS，默认 120000，最小 10000）。 */
  dispatchLeaseTtlMs: number;
  /** 回合租约续期开关（DISPATCH_LEASE_RENEW_ENABLED，默认 true）。 */
  dispatchLeaseRenewEnabled: boolean;
  /** 租约续期间隔（毫秒）（DISPATCH_LEASE_RENEW_INTERVAL_MS，默认 floor(TTL/3)，须 0<x<TTL）。 */
  dispatchLeaseRenewIntervalMs: number;
  /** 粘滞命中续期开关（SCHEDULING_STICKY_RENEW_ENABLED，默认 true）：关闭则粘滞不续期。 */
  schedulingStickyRenewEnabled: boolean;
  /** 调度事件保留清理开关（SCHEDULING_EVENT_RETENTION_ENABLED，默认 false）：不确认不删事件。 */
  schedulingEventRetentionEnabled: boolean;
  /** 调度事件保留天数（SCHEDULING_EVENT_RETENTION_DAYS，1-3650，默认 90）。 */
  schedulingEventRetentionDays: number;
  /** 事件清理周期（毫秒）（SCHEDULING_EVENT_PRUNE_INTERVAL_MS，默认 86400000，最小 3600000）。 */
  schedulingEventPruneIntervalMs: number;
  /** 事件清理单批删除上限（SCHEDULING_EVENT_PRUNE_BATCH_SIZE，1-10000，默认 1000）。 */
  schedulingEventPruneBatchSize: number;
  /**
   * Responses 兼容丢弃开关（RESPONSES_COMPAT_DROP_UNSUPPORTED，add-openai-responses-api）：
   * true 时 tools/tool_choice/reasoning/text.format/include/parallel_tool_calls 等高级字段
   * 整体丢弃（记 x-jupiter-dropped-fields 头），false（默认）对越界字段严格 400。
   */
  responsesCompatDropUnsupported: boolean;
  /**
   * 排空候选过滤开关（CAPACITY_DRAIN_GATE_ENABLED，默认 true，complete-capacity-runtime
   * D4.5）：false 时装配裸 CandidateSelector，不构造 draining 名单 provider、不增加额外读。
   */
  capacityDrainGateEnabled: boolean;
  /**
   * 容量指标周期采集间隔毫秒（CAPACITY_METRICS_INTERVAL_MS，默认 60000，complete-capacity-runtime
   * D5）：遥测周期属运维配置，走环境变量而非 capacity_config.evaluation_interval_ms
   * （后者语义是未启用的 auto 评估间隔，不复用）。
   */
  capacityMetricsIntervalMs: number;
  /**
   * PAYG 付费兜底启动总闸（PAYG_FALLBACK_ENABLED，add-payg-fallback-guard）：
   * 只作运行时 payg_settings.enabled 的缺省值与部署期总闸，默认 false。
   * false（含未配置）时不装配 provider，兜底按未启用拒绝，保证默认零付费流量。
   */
  paygFallbackEnabled: boolean;
  /** 官方 provider 选择（PAYG_PROVIDER）：gemini-dev | vertex，缺省 gemini-dev。 */
  paygProvider: 'gemini-dev' | 'vertex';
  /** Gemini Developer API key（GEMINI_API_KEY，Secret 注入，可选）。真值绝不进日志与仓库。 */
  geminiApiKey?: string;
  /** Vertex 服务账号 JSON（VERTEX_SA_JSON，Secret 注入，可选）。真值绝不进日志与仓库。 */
  vertexSaJson?: string;
  /** Vertex 项目 ID（VERTEX_PROJECT，标识非密钥，可选）。 */
  vertexProject?: string;
  /** Vertex 区域（VERTEX_LOCATION，标识非密钥，可选）。 */
  vertexLocation?: string;
  /** 付费上游调用超时（PAYG_UPSTREAM_TIMEOUT_MS，默认 60000）；须小于上游/调用方超时预算。 */
  paygUpstreamTimeoutMs: number;
  /** PAYG 配置快照 TTL（PAYG_CONFIG_CACHE_TTL_MS，默认 2000）：普通开关读缓存的存活期。 */
  paygConfigCacheTtlMs: number;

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

/** 属主映射条目的 podName 约束：与 SLOT_CAPACITY_PODS pod 名段同口径（StatefulSet 稳定名）。 */
const SEAT_AGENT_OWNER_POD_PATTERN = /^[a-z0-9][a-z0-9.-]{0,62}[a-z0-9]$/;
/** 属主映射条目的 identityId 约束：与台账/身份域 identityId 同口径（小写字母数字与连字符）。 */
const SEAT_AGENT_OWNER_IDENTITY_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;

/**
 * 解析 SEAT_AGENT_OWNER_MAP（add-pool-multinode 2.2/design D4）：格式
 * `identityId:podName,identityId:podName`。严格解析——非法条目、重复 identityId
 * 或重复 podName（一个 Pod 持多身份是允许的，但同 Pod 重复列同名条目属配置笔误）
 * 一律 ConfigError，错误信息不回显值。未配置/空串 → 空 map（单节点兼容回退）。
 */
function parseSeatAgentOwnerMap(value: string | undefined): Record<string, string> {
  const entries = (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const map: Record<string, string> = {};
  for (const [index, entry] of entries.entries()) {
    const separator = entry.indexOf(':');
    const identityId = separator === -1 ? '' : entry.slice(0, separator).trim();
    const podName = separator === -1 ? '' : entry.slice(separator + 1).trim();
    const valid =
      SEAT_AGENT_OWNER_IDENTITY_PATTERN.test(identityId) &&
      SEAT_AGENT_OWNER_POD_PATTERN.test(podName) &&
      !Object.hasOwn(map, identityId);
    if (!valid) {
      throw new ConfigError(
        'invalid environment variable: SEAT_AGENT_OWNER_MAP ' +
          `(entry ${index + 1}; expected format 'identity-id:pod-name' with a lowercase identity id ` +
          'and a pod name of 1-64 chars in [a-z0-9.-], each identity listed at most once)'
      );
    }
    map[identityId] = podName;
  }
  return map;
}

/**
 * 布尔环境变量：只接受字面量 'true'/'false'（其余取值按非法报告变量名）。
 * 不用 z.coerce.boolean()：它把任意非空字符串（含 'false'）都变成 true，会静默吞掉配置错误。
 */
const envBool = z
  .string()
  .regex(/^(true|false)$/)
  .transform((value) => value === 'true');

const EnvSchema = z.object({
  DATABASE_URL: z.string().trim().min(1),
  REDIS_URL: z.string().trim().min(1),
  ADMIN_TOKENS: z.string().optional(),
  OPS_TOKENS: z.string().optional(),
  TRUSTED_PROXY_CIDRS: z.string().optional(),
  SLOT_CAPACITY_PODS: z.string().optional(),
  PORT: z.coerce.number().int().positive().optional(),
  // 请求体上限（评审 P1）：Fastify 默认 1 MiB 卡死长上下文，允许部署侧按需放宽。
  REQUEST_BODY_LIMIT_BYTES: z.coerce.number().int().min(1024 * 1024).optional(),
  NODE_ENV: z.string().optional(),
  SEAT_AGENT_URL: z.string().trim().min(1).optional(),
  SEAT_AGENT_SERVICE_TOKEN: z.string().trim().min(1).optional(),
  // 属主映射（add-pool-multinode 2.2/design D4）：逗号分隔 identityId:podName 严格解析。
  SEAT_AGENT_OWNER_MAP: z.string().optional(),
  SEAT_AGENT_POD_URL_TEMPLATE: z.string().trim().min(1).optional(),
  DISPATCH_ROUND_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  POD_ID: z.string().trim().min(1).optional(),
  // harden-dispatch-state-machine D8：调度可靠性配置（reconcile / pod-heartbeat / lease / renew / sticky / event-retention）。
  SCHEDULING_RECONCILE_ENABLED: envBool.optional(),
  SCHEDULING_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(10_000).optional(),
  SCHEDULING_STATE_METRICS_INTERVAL_MS: z.coerce.number().int().min(0).optional(),
  SCHEDULING_POD_HEARTBEAT_ENABLED: envBool.optional(),
  SCHEDULING_POD_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1_000).optional(),
  SCHEDULING_POD_HEARTBEAT_TTL_MS: z.coerce.number().int().min(1).optional(),
  DISPATCH_LEASE_TTL_MS: z.coerce.number().int().min(10_000).optional(),
  DISPATCH_LEASE_RENEW_ENABLED: envBool.optional(),
  DISPATCH_LEASE_RENEW_INTERVAL_MS: z.coerce.number().int().min(1).optional(),
  SCHEDULING_STICKY_RENEW_ENABLED: envBool.optional(),
  SCHEDULING_EVENT_RETENTION_ENABLED: envBool.optional(),
  SCHEDULING_EVENT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3_650).optional(),
  SCHEDULING_EVENT_PRUNE_INTERVAL_MS: z.coerce.number().int().min(3_600_000).optional(),
  SCHEDULING_EVENT_PRUNE_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).optional(),
  // Responses 兼容丢弃开关（add-openai-responses-api）：envBool 只认字面 true/false。
  RESPONSES_COMPAT_DROP_UNSUPPORTED: envBool.optional(),
  // complete-capacity-runtime D4.5：排空候选过滤开关（envBool 只接受字面量 true/false，
  // '1'/'yes'/空串等都按非法报告变量名，与调度可靠性开关同款）。
  CAPACITY_DRAIN_GATE_ENABLED: envBool.optional(),
  // complete-capacity-runtime D5：容量指标周期采集间隔（正整数毫秒，缺省 60000）。
  CAPACITY_METRICS_INTERVAL_MS: z.coerce.number().int().positive().optional(),
  // PAYG 付费兜底（add-payg-fallback-guard）：开关默认 false；凭据只来自环境/Secret，
  // 缺失不报错（未启用 PAYG 的默认部署必须零配置可启动）。
  PAYG_FALLBACK_ENABLED: envBool.optional(),
  PAYG_PROVIDER: z.enum(['gemini-dev', 'vertex']).optional(),
  GEMINI_API_KEY: z.string().trim().min(1).optional(),
  VERTEX_SA_JSON: z.string().trim().min(1).optional(),
  VERTEX_PROJECT: z.string().trim().min(1).optional(),
  VERTEX_LOCATION: z.string().trim().min(1).optional(),
  PAYG_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  PAYG_CONFIG_CACHE_TTL_MS: z.coerce.number().int().positive().optional(),
});

/** 本地回合超时缺省值（毫秒）：默认续期开启时 90s < 120s TTL，升级即兼容。 */
export const DEFAULT_DISPATCH_ROUND_TIMEOUT_MS = 90_000;

/** 请求体缺省上限（字节）：与 app.ts DEFAULT_REQUEST_BODY_LIMIT_BYTES 同值（32 MiB，评审 P1）。 */
export const DEFAULT_REQUEST_BODY_LIMIT_BYTES = 32 * 1024 * 1024;

/** 并发租约 TTL 缺省值（毫秒）：dispatch-service DEFAULT_LEASE_TTL_MS 同值（配置显式化）。 */
export const DEFAULT_DISPATCH_LEASE_TTL_MS = 120_000;

/** 对账循环间隔缺省值（毫秒）：design D2。 */
export const DEFAULT_SCHEDULING_RECONCILE_INTERVAL_MS = 60_000;
export const DEFAULT_SCHEDULING_STATE_METRICS_INTERVAL_MS = 60_000;

/** 副本心跳写入间隔缺省值（毫秒）：design D2。 */
export const DEFAULT_SCHEDULING_POD_HEARTBEAT_INTERVAL_MS = 15_000;

/** 副本心跳键 TTL 缺省值（毫秒）：3 个心跳周期，容忍一次 Redis 抖动（design D2）。 */
export const DEFAULT_SCHEDULING_POD_HEARTBEAT_TTL_MS = 45_000;

/** 调度事件保留天数缺省值：design D6（默认保守，Q1 待用户/九江确认）。 */
export const DEFAULT_SCHEDULING_EVENT_RETENTION_DAYS = 90;

/** 事件清理周期缺省值（毫秒）：24 小时（design D6）。 */
export const DEFAULT_SCHEDULING_EVENT_PRUNE_INTERVAL_MS = 86_400_000;

/** 事件清理单批删除上限缺省值（design D6）。 */
export const DEFAULT_SCHEDULING_EVENT_PRUNE_BATCH_SIZE = 1_000;

/** PAYG 付费上游超时缺省值（毫秒）：design 3.2（须小于上游/调用方超时预算）。 */
export const DEFAULT_PAYG_UPSTREAM_TIMEOUT_MS = 60_000;

/** PAYG 配置快照 TTL 缺省值（毫秒）：design 6.4（普通设置进程内快照 ≤ 2 秒）。 */
export const DEFAULT_PAYG_CONFIG_CACHE_TTL_MS = 2_000;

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

  // 跨字段规则（harden-dispatch-state-machine D3/D8）：放在 schema 外统一裁决，
  // 冲突只报变量名，绝不回显变量值。
  const leaseTtlMs = values.DISPATCH_LEASE_TTL_MS ?? DEFAULT_DISPATCH_LEASE_TTL_MS;
  const leaseRenewIntervalMs =
    values.DISPATCH_LEASE_RENEW_INTERVAL_MS ?? Math.floor(leaseTtlMs / 3);
  const heartbeatIntervalMs =
    values.SCHEDULING_POD_HEARTBEAT_INTERVAL_MS ?? DEFAULT_SCHEDULING_POD_HEARTBEAT_INTERVAL_MS;
  const heartbeatTtlMs =
    values.SCHEDULING_POD_HEARTBEAT_TTL_MS ?? DEFAULT_SCHEDULING_POD_HEARTBEAT_TTL_MS;
  const conflicts = new Set<string>();
  // 心跳 TTL 不小于心跳间隔：TTL 小于间隔时心跳键会在两次写入之间过期，健康集合永不可信。
  if (heartbeatTtlMs < heartbeatIntervalMs) {
    conflicts.add('SCHEDULING_POD_HEARTBEAT_TTL_MS');
    conflicts.add('SCHEDULING_POD_HEARTBEAT_INTERVAL_MS');
  }
  // 续期间隔必须落在 (0, leaseTtl) 开区间内：0/负值成热循环，≥TTL 等于没续期。
  const leaseRenewEnabled = values.DISPATCH_LEASE_RENEW_ENABLED ?? true;
  if (leaseRenewIntervalMs <= 0 || leaseRenewIntervalMs >= leaseTtlMs) {
    conflicts.add('DISPATCH_LEASE_RENEW_INTERVAL_MS');
    conflicts.add('DISPATCH_LEASE_TTL_MS');
  }
  // 启动闸门（design D3）：关闭续期时回合超时上限 MUST 严格小于租约 TTL，
  // 否则长回合的租约必然中途过期、并发计数失守。续期开启时不加该约束
  // （续期本身保证租约不先于回合过期，回合仍被本地超时竞速兜底）。
  if (!leaseRenewEnabled) {
    const roundTimeoutMs = values.DISPATCH_ROUND_TIMEOUT_MS ?? DEFAULT_DISPATCH_ROUND_TIMEOUT_MS;
    if (roundTimeoutMs >= leaseTtlMs) {
      conflicts.add('DISPATCH_ROUND_TIMEOUT_MS');
      conflicts.add('DISPATCH_LEASE_TTL_MS');
      conflicts.add('DISPATCH_LEASE_RENEW_ENABLED');
    }
  }
  if (conflicts.size > 0) {
    throw new ConfigError(
      `missing or invalid environment variables: ${[...conflicts].sort().join(', ')}`
    );
  }

  return {
    databaseUrl: values.DATABASE_URL,
    redisUrl: values.REDIS_URL,
    adminTokens: splitEnvList(values.ADMIN_TOKENS),
    opsTokens: splitEnvList(values.OPS_TOKENS),
    trustedProxyCidrs: splitEnvList(values.TRUSTED_PROXY_CIDRS),
    slotCapacityPods: parseSlotCapacityPods(values.SLOT_CAPACITY_PODS),
    port: values.PORT ?? 3000,
    requestBodyLimitBytes: values.REQUEST_BODY_LIMIT_BYTES ?? DEFAULT_REQUEST_BODY_LIMIT_BYTES,
    nodeEnv: values.NODE_ENV,
    seatAgentUrl: values.SEAT_AGENT_URL,
    seatAgentToken: values.SEAT_AGENT_SERVICE_TOKEN,
    seatAgentOwnerMap: parseSeatAgentOwnerMap(values.SEAT_AGENT_OWNER_MAP),
    ...(values.SEAT_AGENT_POD_URL_TEMPLATE !== undefined
      ? { seatAgentPodUrlTemplate: values.SEAT_AGENT_POD_URL_TEMPLATE }
      : {}),
    dispatchRoundTimeoutMs: values.DISPATCH_ROUND_TIMEOUT_MS ?? DEFAULT_DISPATCH_ROUND_TIMEOUT_MS,
    podId: values.POD_ID ?? normalizeHostnamePodId(env.HOSTNAME),
    schedulingReconcileEnabled: values.SCHEDULING_RECONCILE_ENABLED ?? true,
    schedulingReconcileIntervalMs:
      values.SCHEDULING_RECONCILE_INTERVAL_MS ?? DEFAULT_SCHEDULING_RECONCILE_INTERVAL_MS,
    schedulingStateMetricsIntervalMs:
      values.SCHEDULING_STATE_METRICS_INTERVAL_MS ?? DEFAULT_SCHEDULING_STATE_METRICS_INTERVAL_MS,
    schedulingPodHeartbeatEnabled: values.SCHEDULING_POD_HEARTBEAT_ENABLED ?? true,
    schedulingPodHeartbeatIntervalMs: heartbeatIntervalMs,
    schedulingPodHeartbeatTtlMs: heartbeatTtlMs,
    dispatchLeaseTtlMs: leaseTtlMs,
    dispatchLeaseRenewEnabled: leaseRenewEnabled,
    dispatchLeaseRenewIntervalMs: leaseRenewIntervalMs,
    schedulingStickyRenewEnabled: values.SCHEDULING_STICKY_RENEW_ENABLED ?? true,
    schedulingEventRetentionEnabled: values.SCHEDULING_EVENT_RETENTION_ENABLED ?? false,
    schedulingEventRetentionDays:
      values.SCHEDULING_EVENT_RETENTION_DAYS ?? DEFAULT_SCHEDULING_EVENT_RETENTION_DAYS,
    schedulingEventPruneIntervalMs:
      values.SCHEDULING_EVENT_PRUNE_INTERVAL_MS ?? DEFAULT_SCHEDULING_EVENT_PRUNE_INTERVAL_MS,
    schedulingEventPruneBatchSize:
      values.SCHEDULING_EVENT_PRUNE_BATCH_SIZE ?? DEFAULT_SCHEDULING_EVENT_PRUNE_BATCH_SIZE,
    responsesCompatDropUnsupported: values.RESPONSES_COMPAT_DROP_UNSUPPORTED ?? false,
    capacityDrainGateEnabled: values.CAPACITY_DRAIN_GATE_ENABLED ?? true,
    capacityMetricsIntervalMs: values.CAPACITY_METRICS_INTERVAL_MS ?? 60_000,
    paygFallbackEnabled: values.PAYG_FALLBACK_ENABLED ?? false,
    paygProvider: values.PAYG_PROVIDER ?? 'gemini-dev',
    geminiApiKey: values.GEMINI_API_KEY,
    vertexSaJson: values.VERTEX_SA_JSON,
    vertexProject: values.VERTEX_PROJECT,
    vertexLocation: values.VERTEX_LOCATION,
    paygUpstreamTimeoutMs: values.PAYG_UPSTREAM_TIMEOUT_MS ?? DEFAULT_PAYG_UPSTREAM_TIMEOUT_MS,
    paygConfigCacheTtlMs: values.PAYG_CONFIG_CACHE_TTL_MS ?? DEFAULT_PAYG_CONFIG_CACHE_TTL_MS,
  };
}

/** HOSTNAME → podId 兜底：空白串视为未配置（k8s 下 HOSTNAME 即 Pod 名）。 */
function normalizeHostnamePodId(hostname: string | undefined): string | undefined {
  if (typeof hostname !== 'string') return undefined;
  const trimmed = hostname.trim();
  return trimmed === '' ? undefined : trimmed;
}
