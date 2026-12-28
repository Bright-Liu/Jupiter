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

/** 流式分片 delta：本服务只会产出这四类字段。 */
export interface OpenAiChunkDelta {
  role?: string;
  content?: string;
  reasoning_content?: string;
  /** 工具调用增量（add-adapter-tool-simulation design D4）：块校验成功后整段下发。 */
  tool_calls?: OpenAiToolCallDelta[];
}

/**
 * 流式 tool_calls 增量（OpenAI 兼容形状，design D4）：
 * - index 连续编号（单块多调用从 0 起）；
 * - id 为 adapter 生成的 call_jup_<12hex>；
 * - function.arguments 为完整 JSON 字符串片段（客户端按 index 拼接，单片段合法）。
 */
export interface OpenAiToolCallDelta {
  index: number;
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/** 非流式 message.tool_calls 条目（OpenAI 兼容形状）。 */
export interface OpenAiMessageToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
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
      content: string | null;
      reasoning_content?: string;
      tool_calls?: OpenAiMessageToolCall[];
    };
    finish_reason: 'stop' | 'tool_calls';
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
 *
 * 工具调用（design D4）：toolCalls 非空时 message.content 为 null、
 * message.tool_calls 为标准数组、finish_reason 为 'tool_calls'；不传或为空
 * 时产物与既有形态逐字节一致（既有调用点快照零 diff）。
 */
export function assembleNonStreamResponse(
  chatId: string,
  created: number,
  model: string,
  text: string,
  thought: string,
  toolCalls?: OpenAiMessageToolCall[],
): OpenAiChatCompletion {
  const hasToolCalls = toolCalls !== undefined && toolCalls.length > 0;
  const message: OpenAiChatCompletion['choices'][number]['message'] = {
    role: 'assistant',
    content: hasToolCalls ? null : text,
  };
  if (thought.length > 0) {
    message.reasoning_content = thought;
  }
  if (hasToolCalls) {
    message.tool_calls = toolCalls;
  }
  return {
    id: chatId,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: hasToolCalls ? 'tool_calls' : 'stop' }],
  };
}
