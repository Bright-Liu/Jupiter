// Task 2 Step 4：结构化日志与脱敏的失败测试（简报 Step 4 断言 a–c）。
// 纪律（design.md 风险 1）：日志行不得带出令牌与提示词正文。
import { describe, expect, test } from 'vitest';
import { createLogger, REDACTED, SENSOR_KEY_PATTERN, truncateLimit } from '../../src/logger.ts';

/** 内存捕获行：模拟一行一条的 JSON 日志输出端。 */
function captureLines(): { lines: string[]; destination: NodeJS.WritableStream } {
  const lines: string[] = [];
  const destination = {
    write(chunk: string | Uint8Array): boolean {
      lines.push(String(chunk));
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  return { lines, destination };
}

function parseOne(lines: string[], index = 0): Record<string, unknown> {
  // 单行合法 JSON：输出端每条日志恰好一行（含结尾换行分隔下一条）。
  const line = lines[index].replace(/\n$/, '');
  expect(lines[index].endsWith('\n')).toBe(true);
  expect(line.includes('\n')).toBe(false);
  return JSON.parse(line) as Record<string, unknown>;
}

describe('createLogger', () => {
  test('a) 每条日志输出单行合法 JSON，含 ts/level/event', () => {
    const { lines, destination } = captureLines();
    const logger = createLogger({ destination });
    logger.info('round_started', { roundId: 'r-1' });
    logger.warn('breaker_tripped', { threshold: 2 });
    logger.error('round_failed', { reason: 'upstream' });
    expect(lines.length).toBe(3);
    const first = parseOne(lines, 0);
    expect(first.level).toBe('info');
    expect(first.event).toBe('round_started');
    expect(first.roundId).toBe('r-1');
    expect(typeof first.ts).toBe('string');
    expect(Number.isNaN(Date.parse(first.ts as string))).toBe(false);
    expect(parseOne(lines, 1).level).toBe('warn');
    expect(parseOne(lines, 2).level).toBe('error');
  });

  test('b) 敏感键（authorization/token/prompt/password，不分大小写、含嵌套）值替换为 [REDACTED]', () => {
    const { lines, destination } = captureLines();
    const logger = createLogger({ destination });
    logger.info('audit', {
      Authorization: 'Bearer sk-top-secret',
      authToken: 'raw-token-value',
      USER_PROMPT: 'the user secret prompt body',
      dbPassword: 'p@ssw0rd',
      nested: {
        'x-api-token': 'nested-token',
        deep: { promptText: 'nested prompt text' },
      },
      plain: 'visible',
    });
    const entry = parseOne(lines, 0);
    expect(entry.Authorization).toBe(REDACTED);
    expect(entry.authToken).toBe(REDACTED);
    expect(entry.USER_PROMPT).toBe(REDACTED);
    expect(entry.dbPassword).toBe(REDACTED);
    const nested = entry.nested as Record<string, unknown>;
    expect(nested['x-api-token']).toBe(REDACTED);
    expect((nested.deep as Record<string, unknown>).promptText).toBe(REDACTED);
    expect(entry.plain).toBe('visible');
    const raw = lines[0];
    expect(raw).not.toContain('sk-top-secret');
    expect(raw).not.toContain('raw-token-value');
    expect(raw).not.toContain('the user secret prompt body');
    expect(raw).not.toContain('p@ssw0rd');
    expect(raw).not.toContain('nested-token');
    expect(raw).not.toContain('nested prompt text');
  });

  test('c) 超长字符串字段截断到 2000 字符', () => {
    const { lines, destination } = captureLines();
    const logger = createLogger({ destination });
    const long = 'x'.repeat(5000);
    logger.info('big_field', { body: long, ok: 'short' });
    const entry = parseOne(lines, 0);
    expect(entry.body).toBe('x'.repeat(truncateLimit));
    expect((entry.body as string).length).toBe(2000);
    expect(entry.ok).toBe('short');
    expect(lines[0].length).toBeLessThan(5000);
  });

  test('补充：数组与嵌套对象内的敏感键同样脱敏，截断同样生效', () => {
    const { lines, destination } = captureLines();
    const logger = createLogger({ destination });
    logger.info('batch', {
      items: [{ token: 'leak-me' }, { note: 'y'.repeat(3000) }],
    });
    const entry = parseOne(lines, 0);
    const items = entry.items as Array<Record<string, unknown>>;
    expect(items[0].token).toBe(REDACTED);
    expect((items[1].note as string).length).toBe(2000);
  });

  test('补充：level 过滤低于设定级别的日志；error/warn 始终可用', () => {
    const { lines, destination } = captureLines();
    const logger = createLogger({ destination, level: 'warn' });
    logger.info('dropped', {});
    logger.warn('kept', {});
    logger.error('kept_too', {});
    expect(lines.length).toBe(2);
    expect(parseOne(lines, 0).event).toBe('kept');
    expect(parseOne(lines, 1).event).toBe('kept_too');
  });

  test('补充：SENSOR_KEY_PATTERN 覆盖简报要求的四个词根（不分大小写）', () => {
    for (const key of ['authorization', 'Authorization', 'X-Auth-Token', 'userPrompt', 'password', 'DB_PASSWORD']) {
      expect(SENSOR_KEY_PATTERN.test(key), key).toBe(true);
    }
    expect(SENSOR_KEY_PATTERN.test('roundId')).toBe(false);
    expect(SENSOR_KEY_PATTERN.test('sessionKey')).toBe(false);
  });
});
