import { describe, expect, it, vi } from 'vitest';

import type { FastifyReply, FastifyRequest } from 'fastify';

// 无 dist 环境下 '@jupiter/admission'（main 指向 dist/index.js）不可用，
// 这里按仓库 NodeNext 风格直接相对导入源码。
import { errorHandler } from '../src/error-handler.js';
import { AppError } from '../src/errors.js';

/**
 * errorHandler 的服务端排障日志行为：
 * - 带 cause 的 AppError（依赖故障，无论状态码）与非 AppError 的 500 必须落
 *   request.log.error（event=admission_error），cause 只进日志不进响应体；
 * - 无 cause 的 4xx 业务拒绝不落 error 级日志（请求可观测钩子已记 rejectionCode）。
 * 用最小 request/reply 桩验证，不拉起真实 Fastify。
 */

/** request 桩的固定关联 ID：合法格式（8-128 位、字母数字与 ._:-），模拟 correlationHook 产物。 */
const CORRELATION_ID = 'req_test-correlation-id-0001';

/** request 桩的 log.error 间谍：断言是否落 error 日志与落日志时的结构化字段。 */
function createLogErrorSpy() {
  return vi.fn();
}

/** reply 桩：记录 header/status/send 调用，支持错误处理器用到的链式调用。 */
function createFakeReply() {
  const headers: Record<string, string> = {};
  const bodies: unknown[] = [];
  let statusCode = 0;
  const reply = {
    get statusCode() {
      return statusCode;
    },
    header(name: string, value: string) {
      headers[name] = value;
      return reply;
    },
    status(code: number) {
      statusCode = code;
      return reply;
    },
    send(body: unknown) {
      bodies.push(body);
      return reply;
    },
  };
  return { headers, bodies, reply };
}

/** 把桩以真实签名喂给 errorHandler（桩只实现处理器实际触碰的字段）。 */
function invoke(error: unknown, logError: ReturnType<typeof createLogErrorSpy>, reply: ReturnType<typeof createFakeReply>['reply']): void {
  const request = { correlationId: CORRELATION_ID, log: { error: logError } };
  errorHandler(error, request as unknown as FastifyRequest, reply as unknown as FastifyReply);
}

describe('errorHandler 服务端排障日志', () => {
  it('带 cause 的 AppError：落一条 admission_error 结构化日志，cause 只进日志不进响应体', () => {
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:6379');
    const error = new AppError('admission store unavailable', {
      code: 'admission_store_unavailable',
      cause,
    });
    const logError = createLogErrorSpy();
    const { headers, bodies, reply } = createFakeReply();

    invoke(error, logError, reply);

    expect(logError).toHaveBeenCalledTimes(1);
    const call = logError.mock.calls[0]!;
    const payload = call[0] as Record<string, unknown>;
    expect(payload.event).toBe('admission_error');
    expect(payload.err).toBe(cause);
    expect(payload.code).toBe('admission_store_unavailable');
    expect(payload.correlation_id).toBe(CORRELATION_ID);
    expect(call[1]).toBe('admission error');

    // 响应体保持现状：只含 message/type/code/request_id 四键，底层异常内容不透出。
    expect(reply.statusCode).toBe(503);
    const body = bodies[0] as { error: Record<string, unknown> };
    expect(Object.keys(body.error)).toEqual(['message', 'type', 'code', 'request_id']);
    expect(body.error.request_id).toBe(CORRELATION_ID);
    expect(JSON.stringify(body)).not.toContain('ECONNREFUSED');
    expect(headers['retry-after']).toBe('5');
    expect(headers['x-request-id']).toBe(CORRELATION_ID);
  });

  it('带 cause 的 AppError 无论状态码都落日志：429 限额拒绝带 Redis 故障 cause 也落', () => {
    const cause = new Error('redis timeout');
    const error = new AppError('rpm check failed', {
      code: 'caller_rpm_limit_exceeded',
      cause,
    });
    const logError = createLogErrorSpy();
    const { bodies, reply } = createFakeReply();

    invoke(error, logError, reply);

    expect(logError).toHaveBeenCalledTimes(1);
    const payload = logError.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload.err).toBe(cause);
    expect(payload.code).toBe('caller_rpm_limit_exceeded');
    expect(reply.statusCode).toBe(429);
    expect(JSON.stringify(bodies[0])).not.toContain('redis timeout');
  });

  it('无 cause 的 4xx AppError：不落 error 日志，响应照常', () => {
    const error = new AppError('caller api key invalid', { code: 'caller_api_key_invalid' });
    const logError = createLogErrorSpy();
    const { bodies, reply } = createFakeReply();

    invoke(error, logError, reply);

    expect(logError).not.toHaveBeenCalled();
    expect(reply.statusCode).toBe(401);
    const body = bodies[0] as { error: Record<string, unknown> };
    expect(body.error.code).toBe('caller_api_key_invalid');
  });

  it('非 AppError 的计划外异常：按 500 internal_error 落日志，原始错误进 err 字段', () => {
    const error = new TypeError('cannot read properties of undefined');
    const logError = createLogErrorSpy();
    const { bodies, reply } = createFakeReply();

    invoke(error, logError, reply);

    expect(logError).toHaveBeenCalledTimes(1);
    const payload = logError.mock.calls[0]![0] as Record<string, unknown>;
    expect(payload.event).toBe('admission_error');
    expect(payload.err).toBe(error);
    expect(payload.code).toBe('internal_error');
    expect(payload.correlation_id).toBe(CORRELATION_ID);
    expect(reply.statusCode).toBe(500);
    const body = bodies[0] as { error: Record<string, unknown> };
    expect(body.error.message).toBe('internal server error');
    expect(JSON.stringify(body)).not.toContain('TypeError');
  });

  it('Fastify 框架类 4xx（未知路由 404）：不属于计划外 500，不落 error 日志', () => {
    const error = { statusCode: 404 };
    const logError = createLogErrorSpy();
    const { bodies, reply } = createFakeReply();

    invoke(error, logError, reply);

    expect(logError).not.toHaveBeenCalled();
    expect(reply.statusCode).toBe(404);
    const body = bodies[0] as { error: Record<string, unknown> };
    expect(body.error.code).toBe('invalid_request');
  });
});
