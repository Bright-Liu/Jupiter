import type { FastifyInstance, FastifyRequest } from 'fastify';

import { buildApp, registerInferenceRoutes } from '../../../src/app.js';
import { createAnthropicMessagesHandler } from '../../../src/routes/anthropic-messages.js';
import type { ChatDispatchPort } from '../../../src/routes/chat-dispatch.js';
import type { DispatchOutcome, DispatchRoundRequest } from '../../../src/scheduling/dispatch-service.js';

/**
 * `/v1/messages` inject 测试基座（design D10）：stub admission + stub 调度端口 +
 * registerInferenceRoutes 真实装配（封装作用域、双头归一、Anthropic 错误信封全在）。
 * 上游行为由 stub 按 HttpSeatAgent 契约驱动 sink（onHeaders → write* → end）。
 */

/** 测试用 caller 上下文注入面（生产由准入链写入）。 */
export function stubCaller(request: FastifyRequest): void {
  (request as unknown as { caller?: unknown }).caller = { callerId: 'caller-1' };
  (request as unknown as { callerModelPatterns?: unknown }).callerModelPatterns = ['agy-*'];
}

/** 构建注入 stub 调度端口的测试应用；捕获派发请求与 request.raw（取消模拟用）。 */
export function buildMessagesApp(
  dispatch: ChatDispatchPort,
  options: { logger?: Parameters<typeof buildApp>[0]['logger'] } = {},
): {
  app: FastifyInstance;
  requests: DispatchRoundRequest[];
  rawRequest: () => FastifyRequest['raw'];
} {
  const app = buildApp(options.logger !== undefined ? { logger: options.logger } : {});
  const requests: DispatchRoundRequest[] = [];
  let captured: FastifyRequest | undefined;
  registerInferenceRoutes(app, {
    admission: async (request) => {
      stubCaller(request);
      captured = request;
    },
    anthropicDispatch: createAnthropicMessagesHandler({
      dispatch: {
        async dispatchRound(req) {
          requests.push(req);
          return dispatch.dispatchRound(req);
        },
      },
      roundTimeoutMs: 5_000,
    }),
  });
  return { app, requests, rawRequest: () => captured?.raw as FastifyRequest['raw'] };
}

/** Anthropic 请求注入助手（默认合法形态：model/messages/max_tokens）。 */
export function injectMessages(
  app: FastifyInstance,
  body: unknown = { model: 'claude-sonnet-x', messages: [{ role: 'user', content: '你好' }], max_tokens: 128 },
  headers: Record<string, string> = {},
): Promise<{
  statusCode: number;
  payload: string;
  headers: Record<string, unknown>;
  json: () => Record<string, unknown>;
}> {
  return app
    .inject({ method: 'POST', url: '/v1/messages', payload: body, headers })
    .then((response) => ({
      statusCode: response.statusCode,
      payload: response.payload,
      headers: response.headers,
      json: () => JSON.parse(response.payload) as Record<string, unknown>,
    }));
}

/** 构造上游 OpenAI SSE 帧：`data: {...}\n\n`（单行 JSON）。 */
export function sseFrame(data: object): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

/** role 首帧（无内容增量）。 */
export function sseRoleFrame(): string {
  return sseFrame({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
}

/** 文本增量帧。 */
export function sseTextFrame(text: string): string {
  return sseFrame({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
}

/** finish 终帧。 */
export function sseFinishFrame(finishReason: string): string {
  return sseFrame({ id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] });
}

/** usage 帧（tasks 3.4：stream_options.include_usage 打通后 agy 末帧回传）。 */
export function sseUsageFrame(usage: object): string {
  return sseFrame({ id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: null }], usage });
}

export const SSE_DONE = 'data: [DONE]\n\n';

/** 非流式上游完成驱动：JSON 字节进 AnthropicJsonSink，返回 completed。 */
export function completeWithJson(body: object): (req: DispatchRoundRequest) => DispatchOutcome {
  return (req) => {
    req.sink?.onHeaders({ status: 200, contentType: 'application/json', upstreamSessionId: null });
    req.sink?.write(new TextEncoder().encode(JSON.stringify(body)));
    req.sink?.end();
    return { status: 'completed', identityId: 'agy-aaa' };
  };
}

/**
 * 流式上游完成驱动：把 SSE 字节按给定分片边界写入 sink 后 end。
 * `splits` 给出每个 write 的字节长度（测试用它构造跨字节分包）。
 */
export function completeWithSseBytes(
  bytes: string,
  splits?: readonly number[],
): (req: DispatchRoundRequest) => DispatchOutcome {
  return (req) => {
    const sink = req.sink;
    sink?.onHeaders({ status: 200, contentType: 'text/event-stream', upstreamSessionId: null });
    if (splits === undefined) {
      sink?.write(new TextEncoder().encode(bytes));
    } else {
      const encoded = new TextEncoder().encode(bytes);
      let offset = 0;
      for (const size of splits) {
        const end = Math.min(offset + size, encoded.byteLength);
        if (end > offset) sink?.write(encoded.subarray(offset, end));
        offset = end;
        if (offset >= encoded.byteLength) break;
      }
      if (offset < encoded.byteLength) sink?.write(encoded.subarray(offset));
    }
    sink?.end();
    return { status: 'completed', identityId: 'agy-aaa' };
  };
}

/** 标准 SSE 事件序列：role 帧 → 文本 → finish → usage → [DONE]。 */
export function standardSseBytes(texts: readonly string[], usage?: object): string {
  const frames = [sseRoleFrame(), ...texts.map(sseTextFrame), sseFinishFrame('stop')];
  if (usage !== undefined) frames.push(sseUsageFrame(usage));
  frames.push(SSE_DONE);
  return frames.join('');
}

/** 解析 SSE 载荷为事件列表（event 名 + data JSON）。 */
export function parseSse(payload: string): { event: string; data: Record<string, unknown> }[] {
  return payload
    .split('\n\n')
    .filter((block) => block.trim() !== '')
    .map((block) => {
      const eventLine = block.split('\n').find((line) => line.startsWith('event: '));
      const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
      return {
        event: eventLine?.slice('event: '.length) ?? '',
        data: JSON.parse(dataLine?.slice('data: '.length) ?? '{}') as Record<string, unknown>,
      };
    });
}

/** 快照归一：把随机 msg uuid 与 att uuid 替换为占位（D10 固定 UUID 桩的替代法）。 */
export function normalizeSnapshot(payload: string): string {
  return payload
    .replace(/msg_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'msg_<uuid>')
    .replace(/att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'att_<uuid>');
}
