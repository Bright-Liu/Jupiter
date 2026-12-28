import { KEY_COMPONENT_PATTERN } from '@jupiter/contracts';
import { z } from 'zod';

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
});

/**
 * 解析 ADAPTER_TRUSTED_PROXY_CIDRS：逗号分隔，逐项修剪首尾空白，丢弃空项。
 * 只做字符串分割与修剪，条目是否为合法 CIDR 由共享包 @jupiter/admission 在装配时校验。
 */
function parseTrustedProxyCidrs(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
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
  };
}
