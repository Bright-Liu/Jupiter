import { randomUUID } from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * 关联 ID 约束（caller-access spec）：接受调用方传入的 ID 时，
 * 只接受 8-128 个字符、仅含字母数字与 `._:-` 的值，否则生成新 ID。
 *
 * 本文件是运行时正本（自 services/seat-router/src/correlation.ts 逐字迁入）；
 * seat-router 同名文件保留常量字面量，供 shared/contracts 文本测试与
 * 本包 sync-with-seat-router.test.ts 钉住实现一致性。
 */
export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
  }
}

export const REQUEST_ID_HEADER = 'x-request-id';
export const ONEAPI_REQUEST_ID_HEADER = 'x-oneapi-request-id';

export function generateCorrelationId(): string {
  return `req_${randomUUID()}`;
}

function isLegalCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_ID_PATTERN.test(value);
}

/**
 * onRequest 钩子：决定本次请求的关联 ID。
 * 优先采纳合法的 `X-Request-Id`，否则生成 `req_<uuid>`；
 * 并把同一个值写入两个响应头（含后续被错误处理器接管的情况）。
 */
export async function correlationHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const incoming = request.headers[REQUEST_ID_HEADER];
  const correlationId = isLegalCorrelationId(incoming) ? incoming : generateCorrelationId();
  request.correlationId = correlationId;
  reply.header(REQUEST_ID_HEADER, correlationId);
  reply.header(ONEAPI_REQUEST_ID_HEADER, correlationId);
}
