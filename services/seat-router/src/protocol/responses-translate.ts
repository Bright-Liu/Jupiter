import { randomUUID } from 'node:crypto';

import type { OutgoingHttpHeaders } from 'node:http';

import type { RoundContentHeaders, RoundContentSink } from '../scheduling/seat-agent.js';
import type { DispatchReply } from '../routes/chat-dispatch.js';

/**
 * Responses 回程翻译（add-openai-responses-api tasks.md 2.1/2.2/3.1-3.4，design D3/D4/D7）。
 *
 * 三个职责：
 * - chat completion JSON → Responses 非流式对象（`chatCompletionToResponses`）：resp_/msg_
 *   ID、output 数组、completed/incomplete 终态映射、tool_calls 契约异常识别（D3 表）。
 * - usage 诚实映射（`mapUsageToResponses`）：chat 回程线字段与通道二台账五项两个入口，
 *   映射到同一 Responses usage 形状；上游缺量/全零 → null，不填零伪造（D7）。
 * - chat chunk SSE → Responses 严格九段事件序列（`ResponsesStreamSink`）：onHeaders 即
 *   发前缀四事件（created/in_progress/output_item.added/content_part.added），delta 驱动
 *   output_text.delta，[DONE]/end 幂等收敛 done×3 + completed/incomplete；tool_calls 与
 *   上游错误帧发 response.failed（D4 表）。分帧器处理半包/合写/CR-LF/注释行（D4 要求）。
 *
 * 实现约束（D4/D7）：每回合一次 responseId/messageId 生成（可注入固定值保快照稳定）；
 * 全部 raw write 带 writableEnded/destroyed 防护（ReplyContentSink 同款）；帧线格式固定
 * `event: <type>\ndata: <JSON 单行>\n\n`，JSON 键顺序按 design D4 示例固定。
 */

// ---- 非流式对象形状（design D3 映射表；键顺序即快照钉死顺序） ----

export interface ResponsesUsage {
  input_tokens: number;
  input_tokens_details?: { cached_tokens: number };
  output_tokens: number;
  output_tokens_details?: { reasoning_tokens: number };
  total_tokens: number;
}

export interface ResponsesOutputMessage {
  id: string;
  type: 'message';
  status: 'completed' | 'incomplete';
  role: 'assistant';
  content: { type: 'output_text'; text: string; annotations: never[] }[];
}

export interface ResponsesResponseObject {
  id: string;
  object: 'response';
  created_at: number;
  status: 'completed' | 'incomplete';
  model: string;
  output: ResponsesOutputMessage[];
  store: false;
  usage: ResponsesUsage | null;
  incomplete_details?: { reason: 'max_output_tokens' | 'content_filter' };
}

// ---- usage 映射（tasks 4.4，design D7） ----

/** 数值字段读取：非负有限数字才采信；其余（缺省/NaN/负数）视为缺失。 */
function numField(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function numDetails(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const details = source[key];
  return typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : {};
}

/**
 * usage 诚实映射双入口（design D7 表）：
 * - chat 回程线字段：prompt_tokens / completion_tokens / total_tokens +
 *   prompt_tokens_details.cached_tokens + completion_tokens_details.reasoning_tokens；
 * - 通道二台账五项：prompt_tokens / candidates_tokens / thoughts_tokens / cached_tokens /
 *   total_tokens（output = candidates + thoughts，reasoning = thoughts）。
 *
 * 自洽规则：优先信任 total_tokens；input+output ≠ total 时以 total 为准，不改动、不伪造明细。
 * 缺失处理：非对象、无 input/output 可判、或全部出现的值为 0（agy missing 口径）→ null，
 * MUST NOT 填 `{0,0,0}` 冒充计量。明细子对象仅在对应值 > 0 时输出。
 */
export function mapUsageToResponses(usage: unknown): ResponsesUsage | null {
  if (typeof usage !== 'object' || usage === null) return null;
  const source = usage as Record<string, unknown>;
  const promptTokens = numField(source, 'prompt_tokens');
  const candidatesTokens = numField(source, 'candidates_tokens');
  const thoughtsTokens = numField(source, 'thoughts_tokens');
  const completionTokens = numField(source, 'completion_tokens');
  const totalTokens = numField(source, 'total_tokens');
  const promptDetails = numDetails(source, 'prompt_tokens_details');
  const completionDetails = numDetails(source, 'completion_tokens_details');
  const cachedTokens = numField(promptDetails, 'cached_tokens') ?? numField(source, 'cached_tokens');
  const reasoningTokens =
    numField(completionDetails, 'reasoning_tokens') ?? numField(source, 'thoughts_tokens');

  const presentValues = [promptTokens, candidatesTokens, thoughtsTokens, completionTokens, totalTokens, cachedTokens, reasoningTokens]
    .filter((value) => value !== undefined);
  // 全零（agy 纪律视为 missing）或无任何可判值：诚实置空。
  if (presentValues.length === 0 || presentValues.every((value) => value === 0)) return null;

  const inputTokens = promptTokens;
  // output：chat 回程取 completion_tokens；台账五项取 candidates + thoughts（两者任一存在即组合）。
  let outputTokens = completionTokens;
  if (outputTokens === undefined && (candidatesTokens !== undefined || thoughtsTokens !== undefined)) {
    outputTokens = (candidatesTokens ?? 0) + (thoughtsTokens ?? 0);
  }
  // input 或 output 无法判定：不编造数字，整体置空。
  if (inputTokens === undefined || outputTokens === undefined) return null;

  const total = totalTokens ?? inputTokens + outputTokens;
  return {
    input_tokens: inputTokens,
    ...(cachedTokens !== undefined && cachedTokens > 0
      ? { input_tokens_details: { cached_tokens: cachedTokens } }
      : {}),
    output_tokens: outputTokens,
    ...(reasoningTokens !== undefined && reasoningTokens > 0
      ? { output_tokens_details: { reasoning_tokens: reasoningTokens } }
      : {}),
    total_tokens: total,
  };
}

// ---- 非流式对象翻译（tasks 2.1/2.2，design D3） ----

/** finish_reason → 终态：length/content_filter → incomplete + 原因；其余（含缺省）→ completed。 */
export function mapFinishToStatus(finishReason: unknown): {
  status: 'completed' | 'incomplete';
  incompleteReason?: 'max_output_tokens' | 'content_filter';
} {
  if (finishReason === 'length') return { status: 'incomplete', incompleteReason: 'max_output_tokens' };
  if (finishReason === 'content_filter') return { status: 'incomplete', incompleteReason: 'content_filter' };
  return { status: 'completed' };
}

/** 未请求工具的上游信号：message.tool_calls 出现，或 finish_reason 落在工具轮次值上。 */
const TOOL_FINISH_REASONS: ReadonlySet<string> = new Set(['tool_calls', 'function_call']);

/** output message item 构造（content 恒为单个 output_text part，annotations 恒空数组）。 */
function buildOutputItem(
  messageId: string,
  status: 'completed' | 'incomplete',
  text: string,
): ResponsesOutputMessage {
  return {
    id: messageId,
    type: 'message',
    status,
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

/** Responses 对象构造（键顺序按 design D3 映射表：…output, store, usage, incomplete_details）。 */
function buildResponsesObject(input: {
  id: string;
  messageId: string;
  createdAt: number;
  status: 'completed' | 'incomplete';
  model: string;
  text: string;
  usage: ResponsesUsage | null;
  incompleteReason?: 'max_output_tokens' | 'content_filter';
}): ResponsesResponseObject {
  const item = buildOutputItem(input.messageId, input.status, input.text);
  return {
    id: input.id,
    object: 'response',
    created_at: input.createdAt,
    status: input.status,
    model: input.model,
    output: [item],
    store: false,
    usage: input.usage,
    ...(input.incompleteReason !== undefined ? { incomplete_details: { reason: input.incompleteReason } } : {}),
  };
}

/** chat completion 翻译结果：ok 带对象；anomaly 为上游契约异常（tool_calls/空内容异常终态）。 */
export type CompletionInterpretation =
  | { kind: 'ok'; response: ResponsesResponseObject }
  | { kind: 'anomaly'; message: string };

/** 上游 choices[0].message.content 提取：字符串原样；parts 数组取 type:'text' 段 \n 拼接（chat 同款）。 */
function extractChoiceText(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'object' && part !== null) {
        const type = (part as { type?: unknown }).type;
        const text = (part as { text?: unknown }).text;
        if (type === 'text' && typeof text === 'string' && text.trim() !== '') parts.push(text.trim());
      }
    }
    return parts.join('\n');
  }
  return '';
}

/**
 * chat completion JSON → Responses 对象（tasks 2.1/2.2）。
 * 结构解析失败（非对象/无 choices）返回 anomaly；未请求工具却出现 tool_calls（message 或
 * finish_reason）或 content 缺失无正常 finish 同样 anomaly——按上游契约异常处理，不伪造
 * 文本完成（D3 异常映射行，调用方转 502）。
 */
export function chatCompletionToResponses(completion: unknown, ctx: ChatCompletionContext): CompletionInterpretation {
  if (typeof completion !== 'object' || completion === null) {
    return { kind: 'anomaly', message: 'upstream completion is not a JSON object' };
  }
  const source = completion as Record<string, unknown>;
  const choices = Array.isArray(source.choices) ? source.choices : [];
  const first = typeof choices[0] === 'object' && choices[0] !== null ? (choices[0] as Record<string, unknown>) : undefined;
  if (first === undefined) {
    return { kind: 'anomaly', message: 'upstream completion has no choices' };
  }
  const message = typeof first.message === 'object' && first.message !== null ? (first.message as Record<string, unknown>) : {};
  const finishReason = first.finish_reason;
  const toolCalls = message.tool_calls;
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
  const finishIsToolRound =
    typeof finishReason === 'string' && TOOL_FINISH_REASONS.has(finishReason);
  if (hasToolCalls || finishIsToolRound) {
    return {
      kind: 'anomaly',
      message: 'upstream produced tool calls although none were requested',
    };
  }
  const text = extractChoiceText(message);
  const { status, incompleteReason } = mapFinishToStatus(finishReason);
  const createdAt = typeof source.created === 'number' ? source.created : ctx.fallbackCreatedAt;
  const response = buildResponsesObject({
    id: ctx.responseId,
    messageId: ctx.messageId,
    createdAt,
    status,
    model: ctx.model,
    text,
    usage: mapUsageToResponses(source.usage),
    incompleteReason,
  });
  return { kind: 'ok', response };
}

/** 非流式翻译上下文：ID 与兜底时钟由处理器注入（快照测试注入固定值）。 */
export interface ChatCompletionContext {
  responseId: string;
  messageId: string;
  /** 上游 created 缺失时的兜底秒级时间（注入时钟产物）。 */
  fallbackCreatedAt: number;
  model: string;
}

// ---- SSE 分帧与事件状态机（tasks 3.1/3.2/3.3/3.4，design D4） ----

/** 上游 chat SSE 逻辑事件（chunk JSON 归一产物）。 */
interface UpstreamStreamEvent {
  textDelta: string | null;
  finishReason: unknown;
  usage: unknown;
  error: unknown;
  toolSeen: boolean;
}

/** 上游 OpenAI SSE 分帧器：跨 write 缓冲到 \n\n，兼容 \r\n，注释/心跳行忽略，data: 多行拼接。 */
class UpstreamChatSseParser {
  /** 跨字节解码：stream 标志在 decode() 调用上（TextDecoder 纪律）。 */
  private readonly decoder = new TextDecoder();
  private buffer = '';

  push(chunk: Uint8Array): string[] {
    this.buffer = (this.buffer + this.decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
    return this.drain();
  }

  /** 上游流自然结束：冲刷 decoder 残余；不完整尾段丢弃（不产半帧 JSON）。 */
  finish(): string[] {
    this.buffer += this.decoder.decode();
    const events = this.drain();
    this.buffer = '';
    return events;
  }

  private drain(): string[] {
    const payloads: string[] = [];
    for (;;) {
      const boundary = this.buffer.indexOf('\n\n');
      if (boundary === -1) break;
      const rawEvent = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const data = parseSseData(rawEvent);
      if (data !== null) payloads.push(data);
    }
    return payloads;
  }
}

/** 单个 SSE 事件的 data: 载荷；无 data 行（注释/心跳/空事件）返回 null。 */
function parseSseData(rawEvent: string): string | null {
  const dataLines = rawEvent.split('\n').filter((line) => line.startsWith('data:'));
  if (dataLines.length === 0) return null;
  return dataLines
    .map((line) => (line.startsWith('data: ') ? line.slice('data: '.length) : line.slice('data:'.length)))
    .join('\n');
}

/** chunk JSON → 逻辑事件；[DONE] 哨兵、垃圾帧（解析失败/非对象）返回可识别结果。 */
function toStreamEvent(data: string): UpstreamStreamEvent | 'done' | null {
  if (data === '[DONE]') return 'done';
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null; // 畸形帧忽略（不向客户端透传上游原始错误文本）
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const source = parsed as Record<string, unknown>;
  const error = typeof source.error === 'object' && source.error !== null ? source.error : undefined;
  const choices = Array.isArray(source.choices) ? source.choices : [];
  const first = typeof choices[0] === 'object' && choices[0] !== null ? (choices[0] as Record<string, unknown>) : {};
  const delta = typeof first.delta === 'object' && first.delta !== null ? (first.delta as Record<string, unknown>) : {};
  const content = typeof delta.content === 'string' && delta.content !== '' ? delta.content : null;
  const toolCalls = delta.tool_calls;
  return {
    textDelta: content,
    finishReason: first.finish_reason,
    usage: typeof source.usage === 'object' && source.usage !== null ? source.usage : undefined,
    error,
    toolSeen: Array.isArray(toolCalls) && toolCalls.length > 0,
  };
}

/** 流中错误的信封载荷（D8：code/message 摘要，不透出堆栈与上游敏感文本）。 */
export interface ResponsesStreamError {
  code: string;
  message: string;
}

/** 流式 sink 注入面：ID/时钟可固定（快照稳定），缺省随机/系统时钟。 */
export interface ResponsesStreamSinkOptions {
  model: string;
  responseId?: string;
  messageId?: string;
  /** 秒级时钟（created_at）；缺省 Date.now() 秒。 */
  nowSeconds?: () => number;
}

/**
 * Responses 流式翻译 sink（tasks 3.2/3.3，design D4）。
 *
 * onHeaders 即懒启动（上游 2xx 头到达才劫持响应）：写 200 + SSE 头（经 getHeaders() 带出
 * correlationHook 的两个关联头）并依次发前缀四事件，保证事件序列前缀确定（首帧文本延迟
 * 或为空也不影响）。此后 chat chunk 驱动 delta/[DONE]；终态收敛幂等（settled 标志）。
 * 取消/超时由处理器调 abortStream() 截断（不发终态事件）；上游错误帧发 response.failed。
 */
export class ResponsesStreamSink implements RoundContentSink {
  private readonly parser = new UpstreamChatSseParser();
  private readonly responseId: string;
  private readonly messageId: string;
  private readonly model: string;
  private readonly nowSeconds: () => number;
  /** 回合级 created_at（启动时刻定格一次，全部事件共用）。 */
  private createdAt = 0;
  private clientStarted = false;
  private upstreamSeen = false;
  /** 终态已收敛或已截断：write/end 幂等忽略。 */
  private settled = false;
  private readonly textChunks: string[] = [];
  private finishReason: unknown;
  private usage: unknown;
  private toolSeen = false;
  private streamError: ResponsesStreamError | null = null;

  constructor(
    private readonly reply: DispatchReply,
    options: ResponsesStreamSinkOptions,
  ) {
    this.model = options.model;
    this.responseId = options.responseId ?? `resp_${randomUUID()}`;
    this.messageId = options.messageId ?? `msg_${randomUUID()}`;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  onHeaders(_info: RoundContentHeaders): void {
    this.upstreamSeen = true;
    this.startClient();
  }

  write(chunk: Uint8Array): void {
    if (this.settled) return;
    for (const data of this.parser.push(chunk)) {
      if (this.handleEventData(data)) return; // 本帧触发终态，停止消化后续字节
    }
  }

  /** 上游自然结束：冲刷残余帧后幂等收敛终态（[DONE] 已收敛则为 no-op）。 */
  end(): void {
    if (this.settled) return;
    for (const data of this.parser.finish()) {
      if (this.handleEventData(data)) return;
    }
    this.finalize();
  }

  /** 客户端响应头是否已写出（处理器据此区分截断与静默收尾）。 */
  get headersSent(): boolean {
    return this.clientStarted;
  }

  /** 上游 2xx 头是否已到达（completed 必达；缺省属上游实现异常）。 */
  get upstreamHeadersSeen(): boolean {
    return this.upstreamSeen;
  }

  /** 头未发出时捕获的流中错误（防御分支；onHeaders 即启动的设计下理论不可达）。 */
  get failedBeforeHeaders(): ResponsesStreamError | null {
    return this.clientStarted ? null : this.streamError;
  }

  /**
   * 取消/超时截断（D9）：不发终态事件、不补 done 序列（客户端已不在），关连接收尾。
   */
  abortStream(): void {
    if (this.settled) return;
    this.settled = true;
    this.closeRaw();
  }

  /**
   * dispatch 级上游错误截断（D8）：已发头时发 response.failed（code/message 摘要）后结束流；
   * 头未发出时不写任何字节（处理器走结构化错误信封）。
   */
  failStream(error: ResponsesStreamError): void {
    if (this.settled) return;
    this.settled = true;
    if (this.clientStarted) {
      this.emitFailed(error.code, error.message);
    } else {
      this.streamError = { code: error.code, message: error.message };
    }
  }

  /** 懒启动：劫持响应 + SSE 头 + 前缀四事件（D4 固定顺序）。 */
  private startClient(): void {
    if (this.clientStarted) return;
    this.createdAt = this.nowSeconds();
    this.reply.hijack();
    this.reply.raw.on('error', () => {});
    this.reply.raw.writeHead(200, {
      ...this.reply.getHeaders(),
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    } as OutgoingHttpHeaders);
    this.clientStarted = true;
    const skeleton = this.responseSkeleton();
    this.writeFrame('response.created', { type: 'response.created', response: skeleton });
    this.writeFrame('response.in_progress', { type: 'response.in_progress', response: skeleton });
    this.writeFrame('response.output_item.added', {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        id: this.messageId,
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
      },
    });
    this.writeFrame('response.content_part.added', {
      type: 'response.content_part.added',
      item_id: this.messageId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  }

  /** created/in_progress 阶段的 response 骨架（最小形状；completed 才与非流式同构）。 */
  private responseSkeleton(): Record<string, unknown> {
    return {
      id: this.responseId,
      object: 'response',
      created_at: this.createdAt,
      status: 'in_progress',
      model: this.model,
      output: [],
    };
  }

  /** 单条逻辑事件处理；返回 true 表示已收敛终态（调用方停止消化后续字节）。 */
  private handleEventData(data: string): boolean {
    const event = toStreamEvent(data);
    if (event === null) return false;
    if (event === 'done') {
      this.finalize();
      return true;
    }
    if (event.error !== undefined) {
      // 上游错误帧（D4）：发 response.failed（code/message 摘要，不透传上游原始文本）后收尾。
      this.finalizeFailed('model_dispatch_upstream_error', 'upstream stream failed');
      return true;
    }
    if (event.usage !== undefined) {
      // usage 帧保存不立即发事件（D4）：终态 completed 的 response 统一带出。
      this.usage = event.usage;
    }
    if (event.toolSeen) {
      // 未请求工具的上游信号（D3 异常映射）：置位，终态收敛时发 response.failed。
      this.toolSeen = true;
    }
    if (event.textDelta !== null) {
      this.textChunks.push(event.textDelta);
      this.writeFrame('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: this.messageId,
        output_index: 0,
        content_index: 0,
        delta: event.textDelta,
      });
    }
    if (event.finishReason !== undefined && event.finishReason !== null) {
      // finish 终帧：仅记录；收敛在 [DONE]/end（D4——done 序列在终态时统一发出）。
      this.finishReason = event.finishReason;
    }
    return this.settled;
  }

  /** 幂等收敛：tool_seen/工具轮次 finish → failed；否则 done×3 + completed/incomplete。 */
  private finalize(): void {
    if (this.settled) return;
    this.settled = true;
    const fullText = this.textChunks.join('');
    if (this.toolSeen || this.finishIsToolRound()) {
      this.emitFailed('model_dispatch_upstream_error', 'upstream produced tool calls although none were requested');
      return;
    }
    const { status, incompleteReason } = mapFinishToStatus(this.finishReason);
    this.writeFrame('response.output_text.done', {
      type: 'response.output_text.done',
      item_id: this.messageId,
      output_index: 0,
      content_index: 0,
      text: fullText,
    });
    this.writeFrame('response.content_part.done', {
      type: 'response.content_part.done',
      item_id: this.messageId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: fullText, annotations: [] },
    });
    this.writeFrame('response.output_item.done', {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: this.messageId,
        type: 'message',
        status,
        role: 'assistant',
        content: [{ type: 'output_text', text: fullText, annotations: [] }],
      },
    });
    const finalResponse = buildResponsesObject({
      id: this.responseId,
      messageId: this.messageId,
      createdAt: this.createdAt,
      status,
      model: this.model,
      text: fullText,
      usage: mapUsageToResponses(this.usage),
      incompleteReason,
    });
    this.writeFrame(
      status === 'completed' ? 'response.completed' : 'response.incomplete',
      { type: status === 'completed' ? 'response.completed' : 'response.incomplete', response: finalResponse },
    );
    this.closeRaw();
  }

  /** finish_reason 是否落在工具轮次值（未请求工具的上游契约异常信号）。 */
  private finishIsToolRound(): boolean {
    return typeof this.finishReason === 'string' && TOOL_FINISH_REASONS.has(this.finishReason);
  }

  /** 流中错误终态：response.failed（response.status=failed + error 摘要）后关连接。 */
  private finalizeFailed(code: string, message: string): void {
    if (this.settled) {
      this.streamError ??= { code, message };
      return;
    }
    this.settled = true;
    this.emitFailed(code, message);
  }

  private emitFailed(code: string, message: string): void {
    this.streamError ??= { code, message };
    const failed = {
      ...this.responseSkeleton(),
      status: 'failed',
      error: { code, message },
    };
    this.writeFrame('response.failed', { type: 'response.failed', response: failed });
    this.closeRaw();
  }

  /** 帧线格式（D4 固定）：`event: <type>\ndata: <JSON 单行>\n\n`，带写防护。 */
  private writeFrame(eventName: string, data: object): void {
    const raw = this.reply.raw;
    if (raw.writableEnded || raw.destroyed) return;
    raw.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private closeRaw(): void {
    const raw = this.reply.raw;
    if (!raw.writableEnded && !raw.destroyed) raw.end();
  }
}
