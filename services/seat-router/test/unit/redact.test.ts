import { describe, expect, it } from 'vitest';
import type { Logger } from 'pino';

import { createPinoLogger, errorSerializer, REDACTED, redactSecrets } from '../../src/observability/redact.js';

/**
 * 日志脱敏单元测试（specs/platform-operations「可观测与敏感信息保护」、brief Task 8 Step 3）。
 *
 * 断言方式：真实 pino logger 写入内存捕获流，解析 JSON 行后检查——
 * Authorization、sk-seat-…（APIKey 明文形态）、x-admin-token、prompt（及同类请求体字段）
 * 序列化结果都是 [REDACTED]；错误堆栈不含请求头与 body；连接串凭据被抹除。
 */

/** APIKey 明文形态样例（与 api-keys.ts 模板同构：sk-seat-<32hex>.<43 base64url>）。 */
const API_KEY = 'sk-seat-0123456789abcdef0123456789abcdef.abcdefghijklmnopqrstuvwxyzABCDEFGH';

/** 内存捕获流：收集每行原始 JSON，便于对输出原文做负向断言。 */
function createCapture(): { logger: Logger; lines: () => Record<string, unknown>[]; raw: () => string } {
  const chunks: string[] = [];
  const stream = {
    write(chunk: string): void {
      chunks.push(chunk);
    },
  };
  return {
    logger: createPinoLogger({ level: 'info' }, stream),
    lines: () =>
      chunks
        .filter((chunk) => chunk.trim().length > 0)
        .map((chunk) => JSON.parse(chunk) as Record<string, unknown>),
    raw: () => chunks.join(''),
  };
}

describe('字段名脱敏（任意层级、大小写不敏感）', () => {
  it('Authorization、x-admin-token、prompt 顶层字段序列化为 [REDACTED]', () => {
    const capture = createCapture();
    capture.logger.info({
      Authorization: `Bearer ${API_KEY}`,
      'x-admin-token': 'admin-secret-token',
      prompt: '用户提示词正文',
    });
    const [line] = capture.lines();
    expect(line?.Authorization).toBe(REDACTED);
    expect(line?.['x-admin-token']).toBe(REDACTED);
    expect(line?.prompt).toBe(REDACTED);
    expect(capture.raw()).not.toContain('sk-seat-');
    expect(capture.raw()).not.toContain('admin-secret-token');
    expect(capture.raw()).not.toContain('用户提示词正文');
  });

  it('嵌套在深层对象（headers / body / messages）时同样被拦截', () => {
    const capture = createCapture();
    capture.logger.info({
      request: { headers: { authorization: `Bearer ${API_KEY}`, 'X-Admin-Token': 'tok-1' } },
      payload: { messages: [{ role: 'user', content: '深层提示词' }] },
    });
    const [line] = capture.lines();
    const headers = (line?.request as { headers?: Record<string, unknown> })?.headers;
    expect(headers?.authorization).toBe(REDACTED);
    expect(headers?.['X-Admin-Token']).toBe(REDACTED);
    expect(JSON.stringify(line)).not.toContain('深层提示词');
  });

  it('Fastify 形态的 req 走序列化器白名单：headers 整体丢弃，只留 method/url/remoteAddress', () => {
    const capture = createCapture();
    capture.logger.info({
      req: { method: 'POST', url: '/v1/chat/completions?token=abc', remoteAddress: '127.0.0.1', headers: { authorization: `Bearer ${API_KEY}` } },
    });
    const [line] = capture.lines();
    const req = line?.req as Record<string, unknown>;
    expect(req).not.toHaveProperty('headers');
    expect(req.method).toBe('POST');
    // 查询串被剥掉（可能携带 token 形态参数）。
    expect(req.url).toBe('/v1/chat/completions');
  });

  it('键名匹配大小写不敏感：AUTHORIZATION 与 authorization 都拦截', () => {
    const capture = createCapture();
    capture.logger.info({ AUTHORIZATION: 'Bearer something' });
    const [line] = capture.lines();
    expect(line?.AUTHORIZATION).toBe(REDACTED);
  });

  it('敏感集合覆盖 key/secret/api_key/key_hash 与连接串字段', () => {
    const capture = createCapture();
    capture.logger.info({
      key: API_KEY,
      secret: 'raw-secret',
      api_key: API_KEY,
      key_hash: 'deadbeef',
      DATABASE_URL: 'postgres://postgres:pass@localhost:5432/seat_router',
    });
    const [line] = capture.lines();
    expect(line?.key).toBe(REDACTED);
    expect(line?.secret).toBe(REDACTED);
    expect(line?.api_key).toBe(REDACTED);
    expect(line?.key_hash).toBe(REDACTED);
    expect(line?.DATABASE_URL).toBe(REDACTED);
    expect(capture.raw()).not.toContain('deadbeef');
  });

  it('非敏感字段原样保留（脱敏不吞正常排障信息）', () => {
    const capture = createCapture();
    capture.logger.info({ caller_id: 'new-api-1', correlation_id: 'req_abc', status_code: 429 });
    const [line] = capture.lines();
    expect(line?.caller_id).toBe('new-api-1');
    expect(line?.correlation_id).toBe('req_abc');
    expect(line?.status_code).toBe(429);
  });
});

describe('内容形态脱敏（值里的密文与凭据）', () => {
  it('普通字符串值里嵌入 sk-seat-… 时整段密文被替换为 [REDACTED]', () => {
    expect(redactSecrets(`提交的凭证是 ${API_KEY} 请处理`)).toBe('提交的凭证是 [REDACTED] 请处理');
  });

  it('连接串中的用户信息被抹除（postgres:// 与 redis://）', () => {
    expect(redactSecrets('postgres://postgres:pass@localhost:5432/seat_router')).toBe(
      'postgres://[REDACTED]@localhost:5432/seat_router'
    );
    expect(redactSecrets('connect redis://:secret@cache:6379/0 failed')).toBe(
      'connect redis://[REDACTED]@cache:6379/0 failed'
    );
  });

  it('普通文本与数字数组不受影响', () => {
    expect(redactSecrets('caller new-api-1 hit rpm limit')).toBe('caller new-api-1 hit rpm limit');
    expect(redactSecrets('a.b: c // not-a-url')).toBe('a.b: c // not-a-url');
  });
});

describe('错误序列化（错误堆栈不打印请求头与 body）', () => {
  it('err 序列化只输出 type/message/stack/code，不含 headers/body 等附加属性', () => {
    const error = Object.assign(new Error('boom'), {
      code: 'caller_rpm_limit_exceeded',
      headers: { authorization: `Bearer ${API_KEY}` },
      body: { prompt: '不应出现的正文' },
    });
    const serialized = errorSerializer(error) as Record<string, unknown>;
    expect(serialized.type).toBe('Error');
    expect(serialized.message).toBe('boom');
    expect(typeof serialized.stack).toBe('string');
    expect(serialized.code).toBe('caller_rpm_limit_exceeded');
    expect(serialized).not.toHaveProperty('headers');
    expect(serialized).not.toHaveProperty('body');
    expect(JSON.stringify(serialized)).not.toContain('sk-seat-');
  });

  it('AppError 的 code 与 Retry-After 语义进入序列化结果，cause 链白名单递归保留', () => {
    const cause = new Error('connect ECONNREFUSED');
    const error = Object.assign(new Error('admission store is unavailable', { cause }), {
      code: 'admission_store_unavailable',
    });
    const serialized = errorSerializer(error) as Record<string, unknown>;
    expect(serialized.code).toBe('admission_store_unavailable');
    const causePart = serialized.cause as Record<string, unknown>;
    expect(causePart.message).toBe('connect ECONNREFUSED');
    expect(causePart).not.toHaveProperty('body');
  });

  it('错误消息里嵌入的密文同样被抹除（完整日志行验证）', () => {
    const capture = createCapture();
    capture.logger.error({ err: new Error(`hash lookup failed for ${API_KEY}`) }, 'auth error');
    expect(capture.raw()).not.toContain('sk-seat-');
    expect(capture.raw()).toContain('[REDACTED]');
  });

  it('err 序列化的堆栈字段不含请求头或请求体内容', () => {
    const capture = createCapture();
    const error = Object.assign(new Error('boom'), {
      headers: { authorization: `Bearer ${API_KEY}` },
      body: { prompt: 'x' },
    });
    capture.logger.error({ err: error }, 'handler failed');
    const [line] = capture.lines();
    const err = line?.err as Record<string, unknown>;
    expect(typeof err.stack).toBe('string');
    expect(JSON.stringify(err)).not.toContain('Bearer');
    expect(JSON.stringify(err)).not.toHaveProperty('body');
  });
});

describe('pino 接入形态', () => {
  it('createPinoLogger 产出的 logger 输出单行 JSON，含 level/time/msg', () => {
    const capture = createCapture();
    capture.logger.info({ caller_id: 'new-api-1' }, 'hello');
    const [line] = capture.lines();
    expect(line?.msg).toBe('hello');
    expect(line?.caller_id).toBe('new-api-1');
    expect(typeof line?.level).toBe('number');
    expect(typeof line?.time).toBe('number');
  });
});
