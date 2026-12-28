import { pino } from 'pino';

import type { DestinationStream, Logger } from 'pino';

/**
 * 日志脱敏与结构化日志工厂（specs/platform-operations「可观测与敏感信息保护」、brief Task 8 Step 3）。
 *
 * 安全红线：日志 MUST NOT 出现完整 APIKey、Authorization 头、管理员凭证、提示词正文、
 * 连接串凭据或密钥哈希。三道防线（对同一条日志线全部生效）：
 * 1. pino mixin：每条日志的上下文对象先经 redactValue 深度遍历——敏感键名（任意层级、
 *    大小写不敏感）替换为 [REDACTED]，字符串值再过 redactSecrets 抹掉密文、连接串凭据
 *    与 Google/PAYG 凭据形态（Gemini key、OAuth 令牌、URL key 参数、PEM 块等）；
 * 2. pino redact（fast-redact）：对已知固定路径（req.headers.authorization 等）兜底；
 * 3. 序列化器白名单：req 只留 method/url(去 query)/remoteAddress，err 只留
 *    type/message/stack/code（cause 链同规则递归，深度封顶）——错误堆栈绝不携带
 *    请求头与请求体（brief Step 3、Task 7 评审交接项）。
 */

/** 脱敏后的统一占位文本。 */
export const REDACTED = '[REDACTED]';

/** APIKey 明文形态（api-keys.ts 模板前缀 + 任意续段）：出现即整段替换。 */
const API_KEY_PATTERN = /sk-seat-[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g;

/** 连接串用户信息（postgres://user:pass@host、redis://:pass@host）：凭据段整体抹除。 */
const URL_CREDENTIAL_PATTERN = /(?:postgres|postgresql|redis|rediss):\/\/[^\s/@]+@/g;

// ---- Google / PAYG 凭据内容形态（add-payg-fallback-guard 任务 5.4，design 8.1）。
// 模式移植自 services/assistant-adapter/src/redact.ts 的成熟清单；新增模式必须
// 先在 test/unit/redact.test.ts 加失败用例再实现。

/** Gemini API Key 明文形态（AIza 前缀 + 30 位以上 Base64 变体字符）：出现即整段替换。 */
const GOOGLE_API_KEY_PATTERN = /AIza[0-9A-Za-z_-]{30,}/g;

/** Google OAuth 访问令牌（ya29. 前缀）：尾部字符集内贪婪替换，裸前缀也替换。 */
const GOOGLE_OAUTH_TOKEN_PATTERN = /ya29\.[A-Za-z0-9._-]*/gi;

/**
 * URL 查询参数形态的 key（?key=… / &key=…）。整对替换为「前导符 + key=[REDACTED]」：
 * 保留 ?/& 前导符与后续参数（如 &alt=sse），取值字符集排除 &、空白与引号。
 * 语义选择说明：不整段删除 kv 对（保留参数名便于排障定位「哪个参数被抹了」），
 * 也不只抹值（值抹掉后 kv 对整体仍是凭据现场，占位到值位即可）。
 */
const URL_KEY_QUERY_PATTERN = /([?&])key=[^&\s"']+/g;

/**
 * PEM 私钥块（BEGIN 到 END 跨行）。用 [\s\S]*? 懒惰匹配跨行 base64；
 * 只有 BEGIN 与 END 成对出现才替换，孤立 BEGIN 行不吞并后续无关文本。
 * 标题行算法名（RSA/EC/ENCRYPTED 等）用 [ A-Z]* 容纳。
 */
const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN[ A-Z]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z]*PRIVATE KEY-----/g;

/** x-goog-user-project 请求头赋值（GCP 计费项目标识，按内部敏感处理），兼容 JSON 引号写法。 */
const X_GOOG_USER_PROJECT_PATTERN = /x-goog-user-project["']?\s*:\s*["']?[A-Za-z0-9._-]+/gi;

/**
 * authorization: bearer 鉴权头形态（大小写不敏感），令牌取 RFC 6750 b64token
 * 字符集；兼容 JSON 引号写法（"authorization": "Bearer tok"）。
 */
const AUTHORIZATION_BEARER_PATTERN =
  /authorization["']?\s*:\s*["']?bearer\s+[A-Za-z0-9\-._~+/=]+/gi;

/** 键名脱敏集合：凭证、令牌、密钥、提示词类字段，值一律 [REDACTED]（大小写不敏感）。 */
const SENSITIVE_KEY_NAMES = new Set([
  'authorization',
  'x-admin-token',
  'admin_token',
  'admin_tokens',
  'ops_token',
  'ops_tokens',
  'database_url',
  'redis_url',
  'prompt',
  'prompts',
  'messages',
  'key',
  'keys',
  'secret',
  'secrets',
  'api_key',
  'apikey',
  'key_hash',
  'keyhash',
  'password',
  'cookie',
  // PAYG 官方 API 凭据键（add-payg-fallback-guard design 8.1）：
  // client_email 是服务账号标识，按内部敏感一并脱敏。
  'gemini_api_key',
  'vertex_sa_json',
  'private_key',
  'client_email',
]);

/** 字符串值内容脱敏：连接串凭据与各类密文形态替换为 [REDACTED]。 */
export function redactSecrets(value: string): string {
  return value
    // URL ?key= 参数最先处理：整对替换后其中的 AIza 等形态不再出现（双重保险）。
    .replace(URL_KEY_QUERY_PATTERN, '$1key=[REDACTED]')
    .replace(PEM_PRIVATE_KEY_PATTERN, REDACTED)
    .replace(X_GOOG_USER_PROJECT_PATTERN, REDACTED)
    .replace(AUTHORIZATION_BEARER_PATTERN, REDACTED)
    .replace(GOOGLE_API_KEY_PATTERN, REDACTED)
    .replace(GOOGLE_OAUTH_TOKEN_PATTERN, REDACTED)
    .replace(API_KEY_PATTERN, REDACTED)
    .replace(URL_CREDENTIAL_PATTERN, (match) => {
      const scheme = match.slice(0, match.indexOf('://'));
      return `${scheme}://${REDACTED}@`;
    });
}

/** 深度上限：防御循环引用与超深嵌套，超限字段直接丢弃（宁可少留信息不留隐患）。 */
const REDACT_MAX_DEPTH = 8;

/**
 * 递归脱敏：返回新对象（不改入参）。对象按键名集合替换，字符串按内容形态抹除。
 * 非普通对象（Date、Map、Error 等）原样返回，交由各序列化器处理。
 */
export function redactValue<T>(value: T, depth = 0): T {
  if (typeof value === 'string') {
    return redactSecrets(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    if (depth >= REDACT_MAX_DEPTH) return [] as unknown as T;
    return value.map((item) => redactValue(item, depth + 1)) as unknown as T;
  }
  if (isPlainObject(value)) {
    if (depth >= REDACT_MAX_DEPTH) return {} as unknown as T;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = SENSITIVE_KEY_NAMES.has(key.toLowerCase()) ? REDACTED : redactValue(item, depth + 1);
    }
    return result as unknown as T;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null
    : false;
}

/** 错误序列化深度（cause 链层数）。 */
const ERR_MAX_CAUSE_DEPTH = 3;

/**
 * 错误序列化器：白名单 type/message/stack/code，cause 链按同一白名单递归。
 * 错误对象上的其他属性（如误挂的 headers/body）一律丢弃——错误堆栈不打印请求头与 body；
 * message 与 stack 再过 redactSecrets，防止密文经错误消息进入日志。
 */
export function errorSerializer(error: unknown, depth = 0): Record<string, unknown> {
  if (error === null || error === undefined) return { type: String(error) };
  if (typeof error !== 'object') {
    return { type: typeof error, message: redactSecrets(String(error)) };
  }
  const source = error as {
    type?: unknown;
    name?: unknown;
    message?: unknown;
    stack?: unknown;
    code?: unknown;
    cause?: unknown;
  };
  const serialized: Record<string, unknown> = {
    type: typeof source.type === 'string' ? source.type : String(source.name ?? typeof error),
  };
  if (typeof source.message === 'string') serialized.message = redactSecrets(source.message);
  if (typeof source.stack === 'string') serialized.stack = redactSecrets(source.stack);
  if (typeof source.code === 'string') serialized.code = source.code;
  // cause 链白名单递归保留排障价值；层数封顶防环。
  if (source.cause !== undefined && source.cause !== null && depth < ERR_MAX_CAUSE_DEPTH) {
    serialized.cause = errorSerializer(source.cause, depth + 1);
  }
  return serialized;
}

/** 请求序列化器白名单：绝不输出 headers（含 Authorization）与 body。 */
export function requestSerializer(request: {
  method?: string;
  url?: string;
  remoteAddress?: string;
}): Record<string, unknown> {
  return {
    method: request.method,
    // 只留路径，去掉查询串（可能带 token 形态参数）并过内容脱敏。
    url:
      typeof request.url === 'string'
        ? redactSecrets(request.url.split('?')[0] ?? request.url)
        : undefined,
    remoteAddress: request.remoteAddress,
  };
}

/** 响应序列化器白名单：只有状态码。 */
export function responseSerializer(reply: { statusCode?: number }): Record<string, unknown> {
  return { statusCode: reply.statusCode };
}

/** pino 固定路径兜底清单（fast-redact 语法）。 */
const REDACT_PATHS = [
  'authorization',
  'req.headers.authorization',
  'req.headers["x-admin-token"]',
  'headers.authorization',
  'headers["x-admin-token"]',
];

export interface CreatePinoLoggerOptions {
  /** 日志级别，默认 LOG_LEVEL 环境变量，再默认 info。 */
  level?: string;
}

/**
 * 创建服务 pino logger：全部输出经三道脱敏防线（见模块注释）。
 * destination 缺省为 stdout；测试注入内存捕获流验证真实输出。
 */
export function createPinoLogger(
  options: CreatePinoLoggerOptions = {},
  destination?: DestinationStream
): Logger {
    return pino(
      {
        level: options.level ?? process.env.LOG_LEVEL ?? 'info',
        redact: { paths: REDACT_PATHS, censor: REDACTED },
        // mixin 返回整份上下文的脱敏副本；默认合并策略是「原始对象覆盖 mixin 结果」，
        // 会让未脱敏值反杀，因此显式声明脱敏副本全量胜出（pino proto.js
        // defaultMixinMergeStrategy 的坑，详见该文件注释）。
        mixin: (context: object) => redactValue(context),
        mixinMergeStrategy: (_context: object, redacted: object) => redacted,
        serializers: {
          err: errorSerializer,
          req: requestSerializer,
          res: responseSerializer,
        },
      },
      destination
    );
}
