import type { DispatchReply } from '../../src/routes/chat-dispatch.js';
import { ResponsesStreamSink } from '../../src/protocol/responses-translate.js';

/**
 * Responses 测试共享助手（add-openai-responses-api）：
 * sink 桩 reply、固定 ID/时钟 sink 构造与上游 chat SSE 帧构造。
 * 非测试文件（不匹配 vitest include），被单测与集成测试共同 import。
 */

/** sink 测试桩：捕获 hijack/writeHead/write/end 的最小 DispatchReply。 */
export function stubReply(): DispatchReply & {
  writes: string[];
  head: { status: number; headers: Record<string, unknown> } | null;
  hijacked: () => boolean;
  ended: () => boolean;
} {
  const writes: string[] = [];
  let head: { status: number; headers: Record<string, unknown> } | null = null;
  let hijackCount = 0;
  let endCount = 0;
  const rawWritable = {
    writeHead(status: number, headers: Record<string, unknown>): void {
      head = { status, headers };
    },
    write(chunk: Uint8Array | string): void {
      writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    },
    end(): void {
      endCount += 1;
    },
    get writableEnded(): boolean {
      return endCount > 0;
    },
    get destroyed(): boolean {
      return false;
    },
    on(): void {},
    off(): void {},
  };
  return {
    hijack(): void {
      hijackCount += 1;
    },
    getHeaders: () => ({ 'x-request-id': 'req_corr-1', 'x-oneapi-request-id': 'req_corr-1' }),
    raw: rawWritable as unknown as DispatchReply['raw'],
    writes,
    get head() {
      return head;
    },
    hijacked: () => hijackCount > 0,
    ended: () => endCount > 0,
  };
}

/** 构造固定 ID/时钟的 sink（快照稳定：resp_r1/msg_m1/created_at=1700000000）。 */
export function newSink(reply: DispatchReply): ResponsesStreamSink {
  return new ResponsesStreamSink(reply, {
    model: 'agy-gemini-4-carbon',
    responseId: 'resp_r1',
    messageId: 'msg_m1',
    nowSeconds: () => 1_700_000_000,
  });
}

/** 上游 chat SSE 帧构造（单行 JSON，`data: {...}\n\n`）。 */
export function chatFrame(delta: object, extra: Record<string, unknown> = {}): string {
  return `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;
}

/** finish 终帧。 */
export function finishFrame(finishReason: string): string {
  return `data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`;
}

/** usage 帧（黄金例：120/60/180 + cached 20 + reasoning 10）。 */
export const USAGE_FRAME = `data: ${JSON.stringify({
  id: 'chatcmpl-1',
  choices: [{ index: 0, delta: {}, finish_reason: null }],
  usage: {
    prompt_tokens: 120,
    completion_tokens: 60,
    total_tokens: 180,
    prompt_tokens_details: { cached_tokens: 20 },
    completion_tokens_details: { reasoning_tokens: 10 },
  },
})}\n\n`;

/** [DONE] 哨兵行。 */
export const SSE_DONE = 'data: [DONE]\n\n';

/** 标准两段文本输入帧组（role 帧 → 你好 → ，世界）。 */
export function standardTextFrames(): string[] {
  return [
    chatFrame({ role: 'assistant', content: '' }),
    chatFrame({ content: '你好' }),
    chatFrame({ content: '，世界' }),
  ];
}
