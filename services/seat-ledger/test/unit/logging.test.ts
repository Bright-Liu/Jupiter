/**
 * 结构化日志单测（tasks 4.1 / design.md D12，#45）。
 *
 * 注入 logger 捕获流 + fake pool（含带连接串口令的错误消息），断言：
 * - 500 错误日志含 request_id（reqId）且 err.message 过 redactText（口令不出现）；
 * - 响应体错误结构不变（message/code/request_id），x-request-id 响应头回写；
 * - 访问日志的 url 剥查询串（过滤值不进日志），Authorization 头不进日志；
 * - redactText 纯函数：URL userinfo 与 Bearer 令牌打码。
 */

import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import { buildApp } from '../../src/app.js';
import { buildLoggerOptions } from '../../src/logging.js';
import { redactText } from '../../src/redact.js';
import { makeConfig } from './helpers/config.js';

/** 把 pino 写出的 chunk 切行并 JSON.parse（坏行跳过，返回对象列表）。 */
function parseLines(chunks: string[]): Array<Record<string, unknown>> {
  return chunks
    .join('')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { raw: line };
      }
    });
}

function makeCapture() {
  const chunks: string[] = [];
  return { stream: { write(chunk: string): void { chunks.push(chunk); } }, chunks };
}

describe('500 错误日志与响应结构', () => {
  it('unhandled error 日志含 reqId 且口令被打码，响应体结构不变', async () => {
    const capture = makeCapture();
    const pool = {
      query: async () => {
        throw new Error('connect failed postgres://ledger_user:s3cr3t-pass@10.0.0.9:5432/seat_ledger');
      },
      on: () => {},
    } as unknown as Pool;
    const app = buildApp({
      config: makeConfig(),
      pool,
      loggerStream: capture.stream,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/ledger/v1/attempts',
      headers: {
        authorization: 'Bearer unit-admin-token',
        'x-request-id': 'req-log-capture-001',
      },
    });

    expect(response.statusCode).toBe(500);
    const body = response.json() as {
      error: { message: string; code: string; request_id: string };
    };
    // 响应体结构不变：不回显原始错误内容
    expect(body.error.message).toBe('internal server error');
    expect(body.error.code).toBe('internal_error');
    expect(body.error.request_id).toBe('req-log-capture-001');
    // request id 回写响应头
    expect(response.headers['x-request-id']).toBe('req-log-capture-001');

    const lines = parseLines(capture.chunks);
    const errorLines = lines.filter((line) => line.msg === 'unhandled error');
    expect(errorLines).toHaveLength(1);
    const errorLine = errorLines[0]!;
    expect(errorLine.reqId).toBe('req-log-capture-001');
    const err = errorLine.err as { message: string; type: string; stack?: string };
    expect(err.type).toBe('Error');
    expect(err.message).toContain('connect failed');
    expect(err.message).toContain('***');
    // 全部日志行（含堆栈）不出现口令与令牌
    const all = capture.chunks.join('');
    expect(all).not.toContain('s3cr3t-pass');
    expect(all).not.toContain('unit-admin-token');
  });
});

describe('访问日志脱敏', () => {
  it('url 剥查询串：过滤值不进日志', async () => {
    const capture = makeCapture();
    const pool = {
      query: async () => ({ rowCount: 0, rows: [] }),
      on: () => {},
    } as unknown as Pool;
    const app = buildApp({ config: makeConfig(), pool, loggerStream: capture.stream });

    const response = await app.inject({
      method: 'GET',
      url: '/ledger/v1/attempts?model=super-secret-model&identity_id=agy-pool-001',
      headers: { authorization: 'Bearer unit-admin-token' },
    });

    expect(response.statusCode).toBe(200);
    const lines = parseLines(capture.chunks);
    const accessLines = lines.filter((line) => {
      const req = line.req as { url?: string } | undefined;
      return typeof req?.url === 'string' && req.url.startsWith('/ledger/v1/attempts');
    });
    expect(accessLines.length).toBeGreaterThan(0);
    const all = capture.chunks.join('');
    expect(all).not.toContain('super-secret-model');
    expect(all).not.toContain('agy-pool-001');
    const loggedUrl = (accessLines[0]!.req as { url?: string }).url;
    expect(loggedUrl).toBe('/ledger/v1/attempts');
  });
});

describe('buildLoggerOptions 与 redactText', () => {
  it('redact 路径覆盖凭据头、请求体、查询串与错误 cause', () => {
    const options = buildLoggerOptions('info');
    const paths = (options.redact as { paths: string[] }).paths;
    expect(paths).toContain('req.headers.authorization');
    expect(paths).toContain('req.headers.cookie');
    expect(paths).toContain('req.body');
    expect(paths).toContain('req.query');
    expect(paths).toContain('err.cause');
  });

  it('空级别退回 info；注入流原样透传', () => {
    expect((buildLoggerOptions('') as { level: string }).level).toBe('info');
    const capture = makeCapture();
    const withStream = buildLoggerOptions('warn', capture.stream);
    expect((withStream as { level: string }).level).toBe('warn');
    expect(withStream.stream).toBe(capture.stream);
  });

  it('redactText：URL userinfo 与 Bearer 令牌打码，普通文本原样', () => {
    expect(redactText('postgres://ledger_user:secret-pass@db:5432/seat_ledger')).toBe(
      'postgres://***:***@db:5432/seat_ledger'
    );
    expect(redactText('Authorization: Bearer abc123.def456')).toBe('Authorization: Bearer ***');
    expect(redactText('permission denied for table attempts')).toBe(
      'permission denied for table attempts'
    );
  });
});
