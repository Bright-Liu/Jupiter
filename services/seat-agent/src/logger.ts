/**
 * seat-agent 结构化日志（tasks.md 3.x 系列）：单行 JSON 到 stdout。
 *
 * 字段纪律沿 agy-shell 同款约定（design.md 风险 1）：日志只记事实字段
 * （identity_id/pid/port/code/signal 等），本服务调用方保证不把环境变量值、
 * 令牌、提示词正文塞进 fields；Task 9 接入台账事件时再按需引入字段级脱敏。
 */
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

/** 创建结构化日志器：每条输出单行 JSON（ts/level/event + fields）。 */
export function createLogger(cfg: LoggerConfig = {}): Logger {
  const threshold = LEVELS[cfg.level ?? 'info'];
  const destination = cfg.destination ?? process.stdout;
  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[level] < threshold) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(fields ?? {}),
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
