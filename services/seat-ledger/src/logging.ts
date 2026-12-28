/**
 * 结构化日志（tasks 4.1 / design.md D12，#45）。
 *
 * Fastify logger 开启后的三条边界：
 * 1. redact：authorization/cookie/req.body/req.query/err.cause 五个路径整体
 *    打码（自定义 serializer 不输出 headers，redact 是第二道防线，挡住后续
 *    有人往 request.log 里塞完整 req 对象的写法）；
 * 2. 自定义 serializers：req 只留 method/路径/来源地址——查询串（含过滤值）
 *    不进日志；err 只留 type/message/code/stack 首行且过 redactText，连接串
 *    口令与 Bearer 令牌打码，完整堆栈不进日志；
 * 3. request id：Fastify requestIdHeader 从 x-request-id 读入（缺省自生成），
 *    app.ts 的 onRequest 钩子把它回写响应头，排障用 request_id 双向可关联。
 *
 * loggerStream 供测试注入捕获流；生产缺省走 stdout（九江已有 stdout JSON 采集链路）。
 */

import { redactText } from './redact.js';

/** pino 写出流的最小面：注入对象需有 write(chunk: string)。 */
export interface LoggerStream {
  write(chunk: string): void;
}

/** pino logger 选项的宽松形态（Fastify logger 选项接受该对象）。 */
export type LoggerOptions = Record<string, unknown>;

/** redact 的打码占位符（pino censor）。 */
const CENSOR = '[REDACTED]';

/** 整体打码路径：凭据头、请求体、查询串、错误 cause（可能带连接串）。 */
const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.body',
  'req.query',
  'err.cause',
];

/** req 序列化：只留 method/路径/来源地址；url 剥掉查询串。 */
function serializeReq(req: {
  method?: unknown;
  url?: unknown;
  remoteAddress?: unknown;
}): Record<string, unknown> {
  return {
    method: typeof req.method === 'string' ? req.method : undefined,
    // 查询串可能带过滤值（identity_id 等），现有边界是查询串不进日志
    url: typeof req.url === 'string' ? req.url.split('?')[0] : undefined,
    remoteAddress: typeof req.remoteAddress === 'string' ? req.remoteAddress : undefined,
  };
}

/** err 序列化：type/message/code/stack 首行，message 与 stack 过 redactText。 */
function serializeErr(err: unknown): Record<string, unknown> {
  const error = err as { name?: unknown; message?: unknown; code?: unknown; stack?: unknown };
  const message = typeof error.message === 'string' ? error.message : '';
  const stack = typeof error.stack === 'string' ? error.stack : undefined;
  return {
    type: typeof error.name === 'string' ? error.name : 'Error',
    message: redactText(message),
    code: typeof error.code === 'string' ? error.code : undefined,
    // 只留首行（Error: message 形态）；完整堆栈可能携带值片段，不进日志
    stack: stack === undefined ? undefined : redactText(stack.split('\n')[0] ?? ''),
  };
}

/** 组装 Fastify logger 选项：redact + serializers + 级别与可选注入流。 */
export function buildLoggerOptions(level: string, stream?: LoggerStream): LoggerOptions {
  return {
    // 空串/undefined 一律退回 info（缺省无 LOG_LEVEL 的部署形态）
    level: level.trim().length > 0 ? level : 'info',
    ...(stream !== undefined ? { stream } : {}),
    redact: { paths: REDACT_PATHS, censor: CENSOR },
    serializers: { req: serializeReq, err: serializeErr },
  };
}
