import { KEY_COMPONENT_PATTERN } from '@jupiter/contracts';
import { z } from 'zod';

/**
 * GE OAuth 凭据自动刷新配置（add-ge-credential-refresh tasks 1.3 / design D3）。
 * 全部来自 GE_OAUTH_* 环境变量；目录是否存在三键文件由装配层运行时探测，
 * 缺目录或缺键不视为配置错误（回退静态 GE_BEARER_TOKEN）。
 */
export interface GeOAuthConfig {
  /** 凭据目录（GE_OAUTH_CREDENTIALS_DIR），挂载 Secret 卷只读挂载点。 */
  credentialsDir: string;
  /** token 端点（GE_OAUTH_TOKEN_URL），测试用 mock 端点覆盖。 */
  tokenUrl: string;
  /** 到期前提前量秒（GE_OAUTH_REFRESH_SKEW_SECONDS）。 */
  refreshSkewSeconds: number;
  /** 单次刷新请求超时毫秒（GE_OAUTH_REFRESH_TIMEOUT_MS）。 */
  refreshTimeoutMs: number;
  /** 凭据文件缓存 TTL 毫秒（GE_OAUTH_FILE_CACHE_TTL_MS），感知 Secret 卷更新。 */
  fileCacheTtlMs: number;
  /** 可重试失败退避起点毫秒（GE_OAUTH_BACKOFF_BASE_MS）。 */
  backoffBaseMs: number;
  /** 退避上限毫秒（GE_OAUTH_BACKOFF_MAX_MS），须不低于 BASE。 */
  backoffMaxMs: number;
  /** invalid_grant 失效态慢探测间隔毫秒（GE_OAUTH_INVALID_GRANT_RETRY_MS）。 */
  invalidGrantRetryMs: number;
  /** 轮换回写开关（GE_OAUTH_ROTATION_WRITEBACK_ENABLED），缺省开启。 */
  rotationWritebackEnabled: boolean;
  /** Redis 跨副本刷新锁 TTL 毫秒（GE_OAUTH_REFRESH_LOCK_TTL_MS），0=关闭锁。 */
  refreshLockTtlMs: number;
}

/**
 * 服务运行配置。全部来自环境变量；GE_* 变量对应 GE Discovery Engine 上游，
 * ADAPTER_* 变量对应准入链（control-plane PostgreSQL、限流 Redis、可信代理网段）。
 * 禁止内置默认令牌或默认连接串。
 */
export interface AdapterConfig {
  port: number;
  projectId: string;
  location: string;
  appId: string;
  assistantId: string;
  upstreamTimeoutMs: number;
  maxRetries: number;
  modelMap: Record<string, string>;
  bearerToken: string | null;
  /** 准入存储连接串（seat-router 管理面同一套 control-plane PostgreSQL）。 */
  databaseUrl: string;
  /** 准入限流 Redis 连接串。 */
  redisUrl: string;
  /** 可信代理网段（ADAPTER_TRUSTED_PROXY_CIDRS 逗号分隔）。空数组=无信任代理，直连地址即来源。 */
  trustedProxyCidrs: string[];
  /**
   * 是否丢弃不支持的请求参数而不是拒绝（ADAPTER_DROP_UNSUPPORTED_PARAMS，缺省 false）。
   * agent 类客户端每次请求都带 tools；本服务没有函数调用能力，缺省按 invalid_request 拒绝。
   * 打开后丢弃这些参数并照常处理，被丢弃的参数名列在响应头与访问日志里。
   */
  dropUnsupportedParams: boolean;
  /**
   * 台账服务基地址（LEDGER_URL，如 http://seat-ledger:3100；tasks 2.4）。
   * 缺省或空串为 null：writer 降级为空实现（本地与测试不配 LEDGER_URL 维持现状）。
   */
  ledgerUrl: string | null;
  /**
   * 台账服务间写令牌（LEDGER_WRITER_TOKEN，Secret 注入；与服务端
   * LEDGER_WRITER_TOKENS 中一项同值）。缺省 null，只随 LEDGER_URL 一起生效。
   */
  ledgerWriterToken: string | null;
  /**
   * 台账上报显式开关（LEDGER_ENABLED）。缺省 true（URL 存在即上报），
   * 只有字面量 'false' 硬关——部署回滚时把它置 false 即降级为纯日志。
   */
  ledgerEnabled: boolean;
  /**
   * 入站连接级超时毫秒（ADAPTER_HTTP_CONNECTION_TIMEOUT_MS，缺省 10000；
   * tasks 4.3）。驱动 Fastify connectionTimeout（socket 不活动回收）、
   * headersTimeout（收完整请求头时限）与 keepAliveTimeout（空闲 keep-alive
   * 回收），三者共用一个连接级预算。
   */
  httpConnectionTimeoutMs: number;
  /**
   * 入站请求接收时限毫秒（ADAPTER_HTTP_REQUEST_TIMEOUT_MS，缺省 120000；
   * tasks 4.3）。驱动 Fastify requestTimeout——Node 语义只覆盖「收完整个请求」，
   * 不覆盖响应发送与上游调用：SSE 流式响应不会被它误杀，上游 fetch 超时
   * 仍由 GE_UPSTREAM_TIMEOUT_MS 负责。取值应不低于上游超时加缓冲。
   */
  httpRequestTimeoutMs: number;
  /**
   * 送上游 query.text 历史部分的字节上限（ADAPTER_QUERY_TEXT_MAX_BYTES，
   * add-query-text-truncation；loadConfig 缺省 16384，0=关闭）。GE streamAssist
   * 首 token 延迟随查询体积超线性恶化（真机探针：12KB≈7s、81KB>20s、dsh 全
   * 历史会话实测 >120s），adapter 照 POC 把全部对话历史拼进一条 query.text，
   * 长会话必然撞死——超限时段级截断（保留首段 system 与最新消息，中间插标记）。
   * 手工构造的测试配置未设置该字段时不截断（与 toolSimulation 同一口径）。
   */
  queryTextMaxBytes?: number;
  /**
   * 工具调用模拟能力配置（add-adapter-tool-simulation design D10）。
   * 缺省关闭且名单为空（无人命中）；仅在 enabled=true 且 caller 命中名单时，
   * tools/tool_choice 走提示词中介模拟语义。可选字段：手工构造的测试配置
   * 不设置时按「关闭」处理（安全缺省），loadConfig 产物恒携带该字段。
   */
  toolSimulation?: ToolSimulationConfig;
  /**
   * 请求体硬上限字节（ADAPTER_BODY_LIMIT_BYTES，缺省 8388608=8 MiB；
   * add-multimodal-image-input tasks 3.3/design D5：6 MiB base64 + JSON 框架余量）。
   * 驱动 Fastify bodyLimit——超限 413 request_too_large（传输层语义，非图像码）。
   */
  bodyLimitBytes?: number;
  /**
   * 视觉白名单模型（ADAPTER_VISION_MODELS，逗号分隔；缺省空=全部 text-only，
   * 通道一探针批准前不声明 image 能力）。/v1/models input_modalities 消费。
   */
  visionModels?: string[];
  /** GE OAuth 凭据刷新设置（tasks 1.3）：静态路径与此并存，选择归装配层。 */
  geOAuth: GeOAuthConfig;
}

/** 工具调用模拟配置（全部来自 ADAPTER_TOOL_SIM_* 环境变量，缺省安全侧）。 */
export interface ToolSimulationConfig {
  /** ADAPTER_TOOL_SIMULATION_ENABLED：缺省 false。 */
  enabled: boolean;
  /**
   * ADAPTER_TOOL_SIMULATION_CALLERS 灰度名单：逗号分隔 caller_id，逐项 trim、
   * 空项丢弃；'*' 表示全部 caller（与具体 id 共存时按 '*' 全量处理）。缺省空。
   */
  callers: string[];
  /** ADAPTER_TOOL_SIM_MAX_TOOLS：单请求工具数量上限，缺省 64。 */
  maxTools: number;
  /** ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES：工具清单序列化字节上限，缺省 32768。 */
  maxSchemaBytes: number;
  /** ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST：允许明文进日志的工具名，缺省空。 */
  nameLogAllowlist: string[];
}

/**
 * 工具模拟模式解析（design D2 纯函数）：enabled=false 或名单为空时恒 disabled；
 * 名单含 '*' 或 caller 精确命中时 simulated。config 未携带 toolSimulation
 * （手工构造的测试配置）按关闭处理。
 */
export function resolveToolSimulationMode(
  config: AdapterConfig,
  callerId: string | undefined,
): 'simulated' | 'disabled' {
  const sim = config.toolSimulation;
  if (sim === undefined || !sim.enabled || sim.callers.length === 0) return 'disabled';
  if (callerId === undefined) return 'disabled';
  if (sim.callers.includes('*') || sim.callers.includes(callerId)) return 'simulated';
  return 'disabled';
}

/** 配置校验失败。message 只包含缺失或非法的环境变量名，绝不包含变量值。 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** GE_MODEL_MAP 缺省时使用的模型映射。 */
const DefaultModelMap: Record<string, string> = { 'ge-streamassist': '' };

const EnvSchema = z.object({
  GE_PROJECT_ID: z.string().trim().min(1),
  GE_APP_ID: z.string().trim().min(1),
  GE_LOCATION: z.string().trim().min(1).optional(),
  GE_ASSISTANT_ID: z.string().trim().min(1).optional(),
  GE_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  GE_MAX_RETRIES: z.coerce.number().int().nonnegative().optional(),
  GE_MODEL_MAP: z.string().optional(),
  GE_BEARER_TOKEN: z.string().trim().min(1).optional(),
  PORT: z.coerce.number().int().positive().optional(),
  ADAPTER_DATABASE_URL: z.string().trim().min(1),
  ADAPTER_REDIS_URL: z.string().trim().min(1),
  ADAPTER_TRUSTED_PROXY_CIDRS: z.string().optional(),
  ADAPTER_DROP_UNSUPPORTED_PARAMS: z.enum(['true', 'false']).optional(),
  LEDGER_URL: z.string().trim().min(1).optional(),
  LEDGER_WRITER_TOKEN: z.string().trim().min(1).optional(),
  LEDGER_ENABLED: z.enum(['true', 'false']).optional(),
  ADAPTER_HTTP_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  ADAPTER_HTTP_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  // query.text 历史部分字节上限（add-query-text-truncation）：0=关闭，非 0 段级截断。
  ADAPTER_QUERY_TEXT_MAX_BYTES: z.coerce.number().int().nonnegative().optional(),
  // 工具调用模拟（add-adapter-tool-simulation design D10）：全部缺省安全侧。
  ADAPTER_TOOL_SIMULATION_ENABLED: z.enum(['true', 'false']).optional(),
  ADAPTER_TOOL_SIMULATION_CALLERS: z.string().optional(),
  ADAPTER_TOOL_SIM_MAX_TOOLS: z.coerce.number().int().positive().optional(),
  ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES: z.coerce.number().int().positive().optional(),
  ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST: z.string().optional(),
  // 多模态输入（add-multimodal-image-input tasks 3.3）：bodyLimit 缺省 8 MiB
  // （design D5 算术核对：6 MiB base64 + JSON 框架余量）；视觉白名单缺省空
  // （通道一探针批准前恒 text-only）。
  ADAPTER_BODY_LIMIT_BYTES: z.coerce.number().int().positive().optional(),
  ADAPTER_VISION_MODELS: z.string().optional(),
  // GE OAuth 凭据刷新（add-ge-credential-refresh tasks 1.3 / design D3）：
  // 全部可选带缺省；目录缺失不报错（回退静态），非法数值点名变量启动失败。
  // GE_OAUTH_REVOKE_URL 仅 runbook/文档使用，服务不消费，不入 schema。
  GE_OAUTH_CREDENTIALS_DIR: z.string().trim().min(1).optional(),
  GE_OAUTH_TOKEN_URL: z.url().optional(),
  GE_OAUTH_REFRESH_SKEW_SECONDS: z.coerce.number().int().positive().optional(),
  GE_OAUTH_REFRESH_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  GE_OAUTH_FILE_CACHE_TTL_MS: z.coerce.number().int().positive().optional(),
  GE_OAUTH_BACKOFF_BASE_MS: z.coerce.number().int().positive().optional(),
  GE_OAUTH_BACKOFF_MAX_MS: z.coerce.number().int().positive().optional(),
  GE_OAUTH_INVALID_GRANT_RETRY_MS: z.coerce.number().int().positive().optional(),
  GE_OAUTH_ROTATION_WRITEBACK_ENABLED: z.enum(['true', 'false']).optional(),
  GE_OAUTH_REFRESH_LOCK_TTL_MS: z.coerce.number().int().nonnegative().optional(),
});

/** 缺省上限：与 design D10 一致（单请求 64 个工具、清单 32768 字节）。 */
const DEFAULT_MAX_TOOLS = 64;
const DEFAULT_MAX_SCHEMA_BYTES = 32768;

/**
 * 逗号分隔字符串列表：逐项修剪首尾空白，丢弃空项。
 * CIDR 网段、caller 灰度名单与日志明文工具名白名单共用同一解析口径。
 */
function parseStringList(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * 解析 ADAPTER_TRUSTED_PROXY_CIDRS：逗号分隔，逐项修剪首尾空白，丢弃空项。
 * 只做字符串分割与修剪，条目是否为合法 CIDR 由共享包 @jupiter/admission 在装配时校验。
 */
function parseTrustedProxyCidrs(raw: string): string[] {
  return parseStringList(raw);
}

/**
 * 解析 GE_MODEL_MAP 环境变量：JSON 对象且全部取值为字符串。
 * 非法 JSON 或形状不符时返回 null，由调用方按非法变量处理。
 */
function parseModelMap(raw: string): Record<string, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const modelMap: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') return null;
    modelMap[key] = value;
  }
  return modelMap;
}

/**
 * 上游 URL 组件白名单（阶段一加固 d 项）：projectId/location/appId/assistantId
 * 会被拼接进 GE streamAssist 请求路径（src/upstream/client.ts buildUpstreamUrl），
 * 必须满足键组件模式（^[A-Za-z0-9._-]{1,64}$，与 @jupiter/contracts
 * KEY_COMPONENT_PATTERN 同口径）。校验放在加载期做一次：任一组件非法时把
 * 对应环境变量名记入 missingOrInvalid，进程启动即失败，不在请求期补救。
 * 只点名变量名，绝不回显变量值。
 */
function checkUpstreamUrlComponents(
  components: ReadonlyArray<readonly [name: string, value: string]>,
  missingOrInvalid: Set<string>,
): void {
  for (const [name, value] of components) {
    if (!KEY_COMPONENT_PATTERN.test(value)) {
      missingOrInvalid.add(name);
    }
  }
}

/**
 * 从进程环境加载并校验配置。
 * 校验失败时抛出 ConfigError，message 只列出缺失或非法的环境变量名。
 */
export function loadConfig(env: NodeJS.ProcessEnv): AdapterConfig {
  const missingOrInvalid = new Set<string>();
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      for (const part of issue.path) {
        if (typeof part === 'string' && part.length > 0) missingOrInvalid.add(part);
      }
    }
  }

  // GE_MODEL_MAP 的 JSON 解析放在 schema 外：环境变量里的 JSON 串需要单独翻译成对象。
  let modelMap = DefaultModelMap;
  if (parsed.success && parsed.data.GE_MODEL_MAP !== undefined) {
    const parsedModelMap = parseModelMap(parsed.data.GE_MODEL_MAP);
    if (parsedModelMap === null) {
      missingOrInvalid.add('GE_MODEL_MAP');
    } else {
      modelMap = parsedModelMap;
    }
  }

  // 上游 URL 组件白名单：对最终值（含缺省 'global'/'default_assistant'，两者
  // 天然合法）校验一次；GE_* 变量缺省时不重复点名。
  if (parsed.success) {
    checkUpstreamUrlComponents(
      [
        ['GE_PROJECT_ID', parsed.data.GE_PROJECT_ID],
        ['GE_APP_ID', parsed.data.GE_APP_ID],
        ['GE_LOCATION', parsed.data.GE_LOCATION ?? 'global'],
        ['GE_ASSISTANT_ID', parsed.data.GE_ASSISTANT_ID ?? 'default_assistant'],
      ],
      missingOrInvalid,
    );
  }

  // GE OAuth 退避上下限只在同时给出时做跨字段下限校验：MAX < BASE 会让退避
  // 永远贴住 BASE 失去上限语义，按非法变量处理（点名 MAX，不回显值）。
  if (
    parsed.success &&
    parsed.data.GE_OAUTH_BACKOFF_BASE_MS !== undefined &&
    parsed.data.GE_OAUTH_BACKOFF_MAX_MS !== undefined &&
    parsed.data.GE_OAUTH_BACKOFF_MAX_MS < parsed.data.GE_OAUTH_BACKOFF_BASE_MS
  ) {
    missingOrInvalid.add('GE_OAUTH_BACKOFF_MAX_MS');
  }

  if (!parsed.success || missingOrInvalid.size > 0) {
    const names = [...missingOrInvalid].sort();
    throw new ConfigError(`missing or invalid environment variables: ${names.join(', ')}`);
  }

  const values = parsed.data;
  return {
    port: values.PORT ?? 3000,
    projectId: values.GE_PROJECT_ID,
    location: values.GE_LOCATION ?? 'global',
    appId: values.GE_APP_ID,
    assistantId: values.GE_ASSISTANT_ID ?? 'default_assistant',
    upstreamTimeoutMs: values.GE_UPSTREAM_TIMEOUT_MS ?? 300000,
    maxRetries: values.GE_MAX_RETRIES ?? 1,
    modelMap,
    bearerToken: values.GE_BEARER_TOKEN ?? null,
    databaseUrl: values.ADAPTER_DATABASE_URL,
    redisUrl: values.ADAPTER_REDIS_URL,
    // 变量缺省或空串都视为空数组：无信任代理，直连地址即来源。
    trustedProxyCidrs:
      values.ADAPTER_TRUSTED_PROXY_CIDRS !== undefined
        ? parseTrustedProxyCidrs(values.ADAPTER_TRUSTED_PROXY_CIDRS)
        : [],
    // 只认字面量 true，其余合法取值只有 false：拼错的取值在 schema 阶段就按非法变量名报错。
    dropUnsupportedParams: values.ADAPTER_DROP_UNSUPPORTED_PARAMS === 'true',
    // 台账上报（tasks 2.4）：缺省启用（writer 对 endpoint 缺省自降级），
    // LEDGER_ENABLED=false 是部署回滚开关。
    ledgerUrl: values.LEDGER_URL ?? null,
    ledgerWriterToken: values.LEDGER_WRITER_TOKEN ?? null,
    ledgerEnabled: values.LEDGER_ENABLED !== 'false',
    // 入站超时（tasks 4.3）：连接级缺省 10s、请求接收缺省 120s（≥上游超时+缓冲
    // 的部署校核由 README 部署清单说明，代码不做跨字段强制——requestTimeout 按
    // Node 语义只管收请求，与上游超时无运行时耦合）。
    httpConnectionTimeoutMs: values.ADAPTER_HTTP_CONNECTION_TIMEOUT_MS ?? 10_000,
    httpRequestTimeoutMs: values.ADAPTER_HTTP_REQUEST_TIMEOUT_MS ?? 120_000,
    // query.text 截断上限（add-query-text-truncation）：缺省 16KB——真机探针
    // 12KB≈7s 首 token，16KB 把长会话首 token 压在 ~10s 量级；0 显式关闭。
    queryTextMaxBytes: values.ADAPTER_QUERY_TEXT_MAX_BYTES ?? 16_384,
    // 工具模拟配置：名单与白名单逐项 trim、空项丢弃；'*' 语义在模式解析时处理。
    toolSimulation: {
      enabled: values.ADAPTER_TOOL_SIMULATION_ENABLED === 'true',
      callers:
        values.ADAPTER_TOOL_SIMULATION_CALLERS !== undefined
          ? parseStringList(values.ADAPTER_TOOL_SIMULATION_CALLERS)
          : [],
      maxTools: values.ADAPTER_TOOL_SIM_MAX_TOOLS ?? DEFAULT_MAX_TOOLS,
      maxSchemaBytes: values.ADAPTER_TOOL_SIM_MAX_SCHEMA_BYTES ?? DEFAULT_MAX_SCHEMA_BYTES,
      nameLogAllowlist:
        values.ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST !== undefined
          ? parseStringList(values.ADAPTER_TOOL_SIM_NAME_LOG_ALLOWLIST)
          : [],
    },
    // 多模态输入（add-multimodal-image-input tasks 3.3）：bodyLimit 缺省 8 MiB
    // （design D5）；视觉白名单缺省空=全部模型 text-only。
    bodyLimitBytes: values.ADAPTER_BODY_LIMIT_BYTES ?? 8_388_608,
    visionModels:
      values.ADAPTER_VISION_MODELS !== undefined
        ? parseStringList(values.ADAPTER_VISION_MODELS)
        : [],
    // GE OAuth 凭据刷新（tasks 1.3 / design D3）：缺省与 D3 表一致。
    // 目录是否存在三键文件不做启动期校验——装配层按运行时探测选 provider。
    geOAuth: {
      credentialsDir: values.GE_OAUTH_CREDENTIALS_DIR ?? '/etc/jupiter/ge-oauth',
      tokenUrl: values.GE_OAUTH_TOKEN_URL ?? 'https://oauth2.googleapis.com/token',
      refreshSkewSeconds: values.GE_OAUTH_REFRESH_SKEW_SECONDS ?? 300,
      refreshTimeoutMs: values.GE_OAUTH_REFRESH_TIMEOUT_MS ?? 10_000,
      fileCacheTtlMs: values.GE_OAUTH_FILE_CACHE_TTL_MS ?? 30_000,
      backoffBaseMs: values.GE_OAUTH_BACKOFF_BASE_MS ?? 1_000,
      backoffMaxMs: values.GE_OAUTH_BACKOFF_MAX_MS ?? 300_000,
      invalidGrantRetryMs: values.GE_OAUTH_INVALID_GRANT_RETRY_MS ?? 600_000,
      // 只认字面量 false 硬关（与 LEDGER_ENABLED 同口径）：缺省开启回写。
      rotationWritebackEnabled: values.GE_OAUTH_ROTATION_WRITEBACK_ENABLED !== 'false',
      refreshLockTtlMs: values.GE_OAUTH_REFRESH_LOCK_TTL_MS ?? 30_000,
    },
  };
}
