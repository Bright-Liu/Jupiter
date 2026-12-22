/**
 * OpenAI 响应侧构造（assistant-adapter Task 5）。
 *
 * 来源（task-5-brief.md 与裁决口径，帧形态对齐 POC streamassist_proxy）：
 * - 流式：makeChatChunk 产出 chat.completion.chunk 信封（choices[0].delta +
 *   finish_reason，缺省 null），chunkToSse 序列化为 `data: {...}\n\n` 单行帧，
 *   doneFrame 产出固定结束帧；sseHeader 产出首帧（delta 只含 role，POC 的
 *   make_chunk({"role": "assistant"}) 等价物）；
 * - 非流式：assembleNonStreamResponse 产出 chat.completion 信封，thought
 *   文本进 message.reasoning_content 不进 content，finish_reason 恒 'stop'；
 * - GE v1 streamAssist 不提供 token 计数，spec 禁止伪造，非流式响应省略
 *   usage 字段；
 * - chatId 由调用方（Task 8）生成传入，形态 chatcmpl-<12hex>。
 */

/** 流式分片 delta：本服务只会产出这三类字段。 */
export interface OpenAiChunkDelta {
  role?: string;
  content?: string;
  reasoning_content?: string;
}

/** OpenAI chat.completion.chunk 信封（流式分片）。 */
export interface OpenAiChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: {
    index: 0;
    delta: OpenAiChunkDelta;
    finish_reason: string | null;
  }[];
}

/** OpenAI chat.completion 信封（非流式响应，POC 形态，无 usage）。 */
export interface OpenAiChatCompletion {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: {
    index: 0;
    message: {
      role: 'assistant';
      content: string;
      reasoning_content?: string;
    };
    finish_reason: 'stop';
  }[];
}

/**
 * 构造流式分片信封：finishReason 缺省 null，显式传入时原样透传
 * （如结束帧的 'stop'）。
 */
export function makeChatChunk(
  chatId: string,
  created: number,
  model: string,
  delta: OpenAiChunkDelta,
  finishReason: string | null = null,
): OpenAiChunk {
  return {
    id: chatId,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

/** 分片序列化为 SSE 帧：单行 JSON 加尾随空行，与 OpenAI 流式格式一致。 */
export function chunkToSse(chunk: OpenAiChunk): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** 流结束帧：固定字面量，不经 JSON 序列化。 */
export function doneFrame(): string {
  return 'data: [DONE]\n\n';
}

/**
 * 首帧：delta 只含 role=assistant，id/created/model 与后续帧同源。
 * brief 中 sseHeader() 签名为缩写，首帧必须携带分片元数据才能与后续帧一致。
 */
export function sseHeader(chatId: string, created: number, model: string): string {
  return chunkToSse(makeChatChunk(chatId, created, model, { role: 'assistant' }));
}

/**
 * 组装非流式响应：text 为合并后的回答正文，thought 为合并后的思考文本，
 * 非空时进 message.reasoning_content（不进 content）；无 thought 时省略该
 * 字段。finish_reason 恒 'stop'，不携带 usage（GE v1 无 token 数据）。
 */
export function assembleNonStreamResponse(
  chatId: string,
  created: number,
  model: string,
  text: string,
  thought: string,
): OpenAiChatCompletion {
  const message: OpenAiChatCompletion['choices'][number]['message'] = {
    role: 'assistant',
    content: text,
  };
  if (thought.length > 0) {
    message.reasoning_content = thought;
  }
  return {
    id: chatId,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: 'stop' }],
  };
}
