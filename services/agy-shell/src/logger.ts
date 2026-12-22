/**
 * agy-shell 结构化日志（tasks.md 1.2）：单行 JSON + 字段级脱敏。
 *
 * 纪律（design.md 风险 1）：任何日志行不得带出令牌与提示词正文。
 * - 敏感键（authorization/token/prompt/password 等词根，不分大小写、含嵌套、含数组）
 *   的值替换为 [REDACTED]；
 * - 例外：以 tokens 结尾的键（prompt_tokens、total_tokens、prompt_tokens_total 等）
 *   是用量计数约定，不是秘密，放行——否则 Task 6 的用量入账日志会被清空；
 * - 字符串值超过 2000 字符截断，防止提示词正文整段进日志。
 */
export const REDACTED = '[REDACTED]';

/** 字符串字段截断上限（字符数）。 */
export const truncateLimit = 2000;

/** 敏感键词根（不分大小写，子串匹配）：鉴权头、令牌、提示词、口令，另加 secret/api_key 防御项。 */
export const SENSOR_KEY_PATTERN = /authorization|token|prompt|password|secret|api_?key/i;

/** 用量计数键（以 tokens 结尾，可带 _total 后缀）：放行不脱敏。 */
const COUNTER_KEY_EXEMPT = /tokens(_total)?$/i;

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
export type LogLevel = keyof typeof LEVELS;

export interface LoggerConfig {
  /** 低于该级别的日志丢弃；缺省 'info'。 */
  level?: LogLevel;
  /** 输出端；缺省 process.stdout，测试注入内存捕获。 */
  destination?: NodeJS.WritableStream;
}

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

const MAX_DEPTH = 8;

/** 递归脱敏与截断：返回可直接 JSON.stringify 的新结构。 */
export function redactValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
  if (typeof value === 'string') return value.length > truncateLimit ? value.slice(0, truncateLimit) : value;
  if (value instanceof Error) return redactValue(`${value.name}: ${value.message}`, depth, seen);
  if (depth >= MAX_DEPTH) return '[TRUNCATED_DEPTH]';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[CYCLIC]';
    seen.add(value);
    return value.map((item) => redactValue(item, depth + 1, seen));
  }
  if (typeof value === 'object') {
    if (seen.has(value)) return '[CYCLIC]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (COUNTER_KEY_EXEMPT.test(key)) {
        out[key] = redactValue(val, depth + 1, seen);
        continue;
      }
      out[key] = SENSOR_KEY_PATTERN.test(key) ? REDACTED : redactValue(val, depth + 1, seen);
    }
    return out;
  }
  return value; // undefined / function / symbol：JSON.stringify 自行处理前两类
}

/** 对一条日志的 fields 整体脱敏；fields 为空返回 undefined（不产生空对象字段）。 */
export function sanitizeFields(fields?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (fields === undefined) return undefined;
  return redactValue(fields) as Record<string, unknown>;
}

/** 创建结构化日志器：每条输出单行 JSON（ts/level/event + 脱敏后的 fields）。 */
export function createLogger(cfg: LoggerConfig = {}): Logger {
  const threshold = LEVELS[cfg.level ?? 'info'];
  const destination = cfg.destination ?? process.stdout;
  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[level] < threshold) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(sanitizeFields(fields) ?? {}),
    };
    destination.write(`${JSON.stringify(entry)}\n`);
  };
  return {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}
