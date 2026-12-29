import { randomUUID } from 'node:crypto';

import type { OutgoingHttpHeaders } from 'node:http';

import type { RoundContentHeaders, RoundContentSink } from '../scheduling/seat-agent.js';
import type { DispatchReply } from './chat-dispatch.js';
import { mapOpenAiUsage, mapStopReason } from './anthropic-translate.js';

/**
 * `/v1/messages` 回程 sink（add-anthropic-messages-api tasks.md 3.1/3.2，design D7）。
 *
 * 两个 RoundContentSink 实现：
 * - AnthropicJsonSink：非流式回程只缓冲上游 OpenAI JSON 字节（不劫持响应），
 *   终态后由处理器解析并渲染 Anthropic Message 信封（tasks 3.1）。
 * - AnthropicTranslateSink：流式 SSE 状态机（D7）——上游 OpenAI chunk 事件流翻译为
 *   Anthropic 事件序列 message_start→ping→content_block_start→text_delta*→
 *   content_block_stop→message_delta→message_stop。懒启动：首条可见文本到达前不写
 *   客户端，保证上游失败仍可走结构化 JSON 错误信封；首个文本块到达才 hijack 写头。
 *
 * 实现约束（D7）：
 * - 跨字节分包：TextDecoder({stream:true}) 解码，按 \n\n 切分 SSE 事件，最后一个
 *   不完整段留在缓冲；[DONE] 为终止哨兵（幂等，重复到达不重复终止）。
 * - delta.content 走文本；delta.reasoning_content 一期丢弃；delta.tool_calls 丢弃
 *   结构化字段（D5）；usage 对象缓存到终帧 message_delta.usage（D6 累计口径）。
 * - 零文本增量终态：上游 2xx 自然结束仍处 INIT 时按最小合法序列补发
 *   message_start→ping→content_block_start→content_block_stop→message_delta→
 *   message_stop（content_block_delta 零个），不挂起客户端。
 * - 截断路径：abortStream()（取消/超时）只关连接，不补 message_stop、不发 error 帧；
 *   failStream()（上游错误帧/断流）发 `event: error` + Anthropic error data 后终止。
 * - 写客户端一律带 writableEnded/destroyed 防护（ReplyContentSink 同法）。
 * - 帧线格式固定 `event: <name>\ndata: <JSON 单行>\n\n`，JSON 键顺序按 D7 示例，
 *   快照测试逐字节固定。
 */

/** 流中错误的渲染载荷（tasks 4.4：api_error / overloaded_error 二分类）。 */
export interface ResolvedStreamError {
  type: 'api_error' | 'overloaded_error';
  /**
   * 对外固定文案（评审修复）：不透传上游原文——outcome/错误帧携带的上游文本
   * 可能含端点、配额与内部细节，chat/responses 面均为固定文案，本面对齐。
   */
  message: string;
  /** 上游原文（仅服务端日志排障）：绝不进响应体或事件帧。 */
  upstreamMessage?: string;
}

/** 上游 OpenAI SSE 逻辑事件（由 chunk JSON 归一）。 */
interface UpstreamStreamEvent {
  /** delta 文本增量；本帧无文本增量为 null。 */
  textDelta: string | null;
  /** finish_reason（终帧才有值；普通帧为 null）。 */
  finishReason: unknown;
  /** usage 对象（usage 帧才出现）。 */
  usage: unknown;
  /** 帧内 error 对象（无错误为 undefined）。 */
  error: unknown;
}

/** OpenAI SSE 事件解析器：跨 write 缓冲，产出逻辑事件（不粘帧、不丢字）。 */
class UpstreamSseParser {
  /** 跨字节解码：stream 标志在 decode() 调用上（D7；构造器无该选项）。 */
  private readonly decoder = new TextDecoder();
  private buffer = '';

  /** 喂入上游原始字节，返回本次完整到达的 SSE 事件 data 载荷列表。 */
  push(chunk: Uint8Array): string[] {
    // CRLF 归一（评审修复，与 protocol/responses-translate 同款）：SSE 规范允许
    // \r\n 行尾，上游用 CRLF 时找不到 '\n\n' 边界、所有帧被静默丢弃，客户端拿到
    // 空回复且无错误信号。
    this.buffer = (this.buffer + this.decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
    return this.drain();
  }

  /** 上游流自然结束：冲刷 decoder 残余并返回尾部完整事件；不完整段丢弃（不产半帧 JSON）。 */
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

/** 单个 SSE 事件的 data: 行载荷；无 data 行（注释/空事件）返回 null。 */
function parseSseData(rawEvent: string): string | null {
  const dataLines = rawEvent.split('\n').filter((line) => line.startsWith('data:'));
  if (dataLines.length === 0) return null;
  return dataLines
    .map((line) => (line.startsWith('data: ') ? line.slice('data: '.length) : line.slice('data:'.length)))
    .join('\n');
}

/** 上游 chunk JSON → 逻辑事件；[DONE] 哨兵或解析失败返回可识别结果。 */
function toStreamEvent(data: string): UpstreamStreamEvent | 'done' | null {
  if (data === '[DONE]') return 'done';
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null; // 垃圾帧忽略
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const source = parsed as Record<string, unknown>;
  const error = typeof source.error === 'object' && source.error !== null ? source.error : undefined;
  const choices = Array.isArray(source.choices) ? source.choices : [];
  const first = typeof choices[0] === 'object' && choices[0] !== null ? (choices[0] as Record<string, unknown>) : {};
  const delta = typeof first.delta === 'object' && first.delta !== null ? (first.delta as Record<string, unknown>) : {};
  const content = typeof delta.content === 'string' && delta.content !== '' ? delta.content : null;
  return {
    textDelta: content,
    finishReason: first.finish_reason,
    usage: typeof source.usage === 'object' && source.usage !== null ? source.usage : undefined,
    error,
  };
}

/** 流中错误分类（tasks 4.4）：按上游 error 帧形态归 api_error / overloaded_error。 */
export function classifyStreamError(error: unknown): ResolvedStreamError {
  if (typeof error === 'object' && error !== null) {
    const source = error as Record<string, unknown>;
    const raw =
      typeof source.message === 'string' && source.message !== '' ? source.message : undefined;
    const declared = typeof source.type === 'string' ? source.type : '';
    const overloaded = declared === 'overloaded_error' || (raw !== undefined && /overload|rate.?limit/i.test(raw));
    // 分类用上游原文（overload 判定），对外只出固定文案（脱敏纪律，见接口注释）。
    return overloaded
      ? { type: 'overloaded_error', message: 'upstream service overloaded', ...(raw !== undefined ? { upstreamMessage: raw } : {}) }
      : { type: 'api_error', message: 'upstream stream error', ...(raw !== undefined ? { upstreamMessage: raw } : {}) };
  }
  return { type: 'api_error', message: 'upstream stream error' };
}

/** 非流式回程 sink：缓冲上游 JSON 字节，不劫持响应、不写客户端。 */
export class AnthropicJsonSink implements RoundContentSink {
  /** 非流式缓冲上限（字节，评审修复）：超限置 bufferExceeded、丢弃后续，内存有界。 */
  static readonly MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

  private readonly chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private exceeded = false;
  private headersSeen = false;
  private ended = false;

  onHeaders(_info: RoundContentHeaders): void {
    this.headersSeen = true;
  }

  write(chunk: Uint8Array): void {
    if (this.exceeded) return; // 超限丢弃：处理器按 bufferExceeded 走上游错误路径
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.byteLength;
    if (this.bufferedBytes > AnthropicJsonSink.MAX_BUFFERED_BYTES) {
      this.exceeded = true;
      this.chunks.length = 0; // 超限即放掉缓冲本体
    }
  }

  end(): void {
    this.ended = true;
  }

  /** 上游响应头是否已到达（2xx 必达；completed 但 false 属上游实现异常）。 */
  get upstreamSeen(): boolean {
    return this.headersSeen;
  }

  /** 缓冲是否超上限（处理器据此拒绝解析、按上游错误收尾）。 */
  get bufferExceeded(): boolean {
    return this.exceeded;
  }

  /** 缓冲字节解码为文本（终态后调用）。 */
  bodyText(): string {
    return new TextDecoder().decode(concatChunks(this.chunks));
  }

  get complete(): boolean {
    return this.ended;
  }
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** 流式翻译 sink 的状态（D7 状态机；ERROR/截断经 terminated 表达）。 */
type TranslateState = 'INIT' | 'STARTED' | 'BLOCK_OPEN' | 'STREAMING' | 'BLOCK_CLOSED' | 'FINALIZED';

/** 流式 SSE 翻译 sink（D7 状态机 + 懒启动 + 截断/错误路径）。 */
export class AnthropicTranslateSink implements RoundContentSink {
  private readonly parser = new UpstreamSseParser();
  private readonly messageId = `msg_${randomUUID()}`;
  private state: TranslateState = 'INIT';
  /** 客户端响应头是否已写出（hijack 之后）。 */
  private clientStarted = false;
  /** 上游 2xx 响应头是否已到达（onHeaders 必达）。 */
  private upstreamSeen = false;
  /** 终态已收尾（FINALIZED 自然结束 / ERROR / 截断后关闭），后续 write/end 幂等忽略。 */
  private terminated = false;
  private finishReason: unknown;
  private usage: unknown;
  private streamError: ResolvedStreamError | null = null;

  constructor(
    private readonly reply: DispatchReply,
    private readonly model: string,
    private readonly correlationId: string,
    /**
     * 上游错误帧观测回调（评审修复配套）：sink 内部捕获流中错误时带上分类结果
     * （含仅日志用途的 upstreamMessage）调用一次；处理器接 request.log 落服务端
     * 日志。缺省不回调（测试可直接 3 参构造）。
     */
    private readonly onUpstreamError?: (resolved: ResolvedStreamError) => void,
  ) {}

  onHeaders(_info: RoundContentHeaders): void {
    this.upstreamSeen = true;
  }

  write(chunk: Uint8Array): void {
    if (this.terminated) return;
    for (const data of this.parser.push(chunk)) {
      if (this.handleEventData(data)) return; // 本帧触发终态，停止消化后续字节
    }
  }

  /** 上游自然结束：冲刷残余后按状态机收尾（INIT 时补最小合法序列，D7 零文本终态）。 */
  end(): void {
    if (this.terminated) return;
    for (const data of this.parser.finish()) {
      if (this.handleEventData(data)) return;
    }
    this.finalize();
  }

  /** 客户端响应头是否已写出（处理器据此区分结构化错误与只能截断）。 */
  get headersSent(): boolean {
    return this.clientStarted;
  }

  /** 上游 2xx 头是否已到达。 */
  get upstreamHeadersSeen(): boolean {
    return this.upstreamSeen;
  }

  /** 头未写出时捕获的流中错误（处理器转结构化 JSON 错误信封，tasks 4.4）。 */
  get pendingError(): ResolvedStreamError | null {
    return this.streamError;
  }

  /**
   * 取消/超时截断（tasks 4.3）：已开始则直接关连接，不补 message_stop、不发 error 帧；
   * 未开始则不写任何字节（处理器走静默收尾）。
   */
  abortStream(): void {
    if (this.terminated) return;
    this.terminated = true;
    if (this.clientStarted) this.closeRaw();
  }

  /**
   * 流中错误截断（tasks 4.4）：已发头时写 `event: error` + Anthropic error data 后结束
   * 连接，不补发 message_stop；头未发出时不写任何字节（处理器走结构化 JSON 错误）。
   */
  failStream(error: ResolvedStreamError): void {
    if (this.terminated) return;
    this.terminated = true;
    if (this.clientStarted) {
      this.writeFrame('error', { type: 'error', error: { type: error.type, message: error.message } });
      this.closeRaw();
    }
  }

  /**
   * 单条逻辑事件处理；返回 true 表示已进入终态（调用方停止消化后续字节）。
   */
  private handleEventData(data: string): boolean {
    const event = toStreamEvent(data);
    if (event === null) return false;
    if (event === 'done') {
      this.finishReason ??= 'stop';
      this.finalize();
      return true;
    }
    if (event.error !== undefined) {
      // 上游 error 帧（tasks 4.4）：已发头 → ERROR 路径发 error 帧；未发头 → 记录待转 JSON。
      const resolved = classifyStreamError(event.error);
      this.onUpstreamError?.(resolved);
      if (this.clientStarted) {
        this.failStream(resolved);
      } else if (this.streamError === null) {
        this.streamError = resolved;
        this.terminated = true; // 不再产出成功序列；后续 write/end 幂等忽略
        return true;
      }
      return false;
    }
    if (event.usage !== undefined) {
      // usage 帧缓存（tasks 3.4：stream_options.include_usage 打通后生产可达）。
      this.usage = event.usage;
    }
    if (event.textDelta !== null) {
      this.ensureStarted();
      if (this.state === 'STARTED') {
        this.writeFrame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        this.state = 'BLOCK_OPEN';
      }
      if (this.state === 'BLOCK_OPEN' || this.state === 'STREAMING') {
        this.writeFrame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: event.textDelta },
        });
        this.state = 'STREAMING';
      }
      return false;
    }
    if (event.finishReason !== undefined && event.finishReason !== null) {
      // finish 终帧：缓存映射值；文本块开着才关（BLOCK_CLOSED 等 [DONE] 或 end()）。
      this.finishReason = event.finishReason;
      if (this.state === 'BLOCK_OPEN' || this.state === 'STREAMING') {
        this.writeFrame('content_block_stop', { type: 'content_block_stop', index: 0 });
        this.state = 'BLOCK_CLOSED';
      }
    }
    return false;
  }

  /** 懒启动：首个可见文本（或零文本终态补序列）时劫持响应并写头 + message_start + ping。 */
  private ensureStarted(): void {
    if (this.clientStarted) return;
    this.reply.hijack();
    this.reply.raw.on('error', () => {});
    this.reply.raw.writeHead(200, {
      ...this.reply.getHeaders(),
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'request-id': this.correlationId,
    } as OutgoingHttpHeaders);
    this.clientStarted = true;
    this.writeFrame('message_start', {
      type: 'message_start',
      message: {
        id: this.messageId,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    this.writeFrame('ping', { type: 'ping' });
    this.state = 'STARTED';
  }

  /** 收尾：补齐内容块开闭 + message_delta（stop_reason/累计 usage）+ message_stop（幂等）。 */
  private finalize(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.ensureStarted();
    if (this.state === 'INIT' || this.state === 'STARTED') {
      // 零文本回合：补最小合法序列的空文本块（spec：content_block_delta 为零个）。
      this.writeFrame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      });
      this.writeFrame('content_block_stop', { type: 'content_block_stop', index: 0 });
    } else if (this.state === 'BLOCK_OPEN' || this.state === 'STREAMING') {
      // finish 帧缺失（上游不发 [DONE] 前就断流但自然 end）：end() 收尾时补关块。
      this.writeFrame('content_block_stop', { type: 'content_block_stop', index: 0 });
    }
    this.writeFrame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: mapStopReason(this.finishReason), stop_sequence: null },
      usage: mapOpenAiUsage(this.usage),
    });
    this.writeFrame('message_stop', { type: 'message_stop' });
    this.state = 'FINALIZED';
    this.closeRaw();
  }

  /** 帧线格式（D7 固定）：`event: <name>\ndata: <JSON 单行>\n\n`，带写防护。 */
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
