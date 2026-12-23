/**
 * 关联 ID 约束（caller-access spec）：接受调用方传入的 ID 时，
 * 只接受 8-128 个字符、仅含字母数字与 `._:-` 的值，否则生成新 ID。
 *
 * 函数实现（generateCorrelationId / correlationHook / isLegalCorrelationId）已迁至
 * @jupiter/admission；本文件保留常量字面量与 fastify 类型扩充，供 shared/contracts
 * 文本测试与共享包 sync-with-seat-router.test.ts 钉住实现一致性。
 */
export { correlationHook, generateCorrelationId } from '@jupiter/admission';

export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

declare module 'fastify' {
  interface FastifyRequest {
    correlationId: string;
  }
}

const REQUEST_ID_HEADER = 'x-request-id';
const ONEAPI_REQUEST_ID_HEADER = 'x-oneapi-request-id';

/**
 * onRequest 钩子：决定本次请求的关联 ID。
 * 优先采纳合法的 `X-Request-Id`，否则生成 `req_<uuid>`；
 * 并把同一个值写入两个响应头（含后续被错误处理器接管的情况）。
 */
