import { AppError } from '../errors.js';

/**
 * Anthropic Messages 请求 → canonical（OpenAI chat completions 形状）纯转换
 * （add-anthropic-messages-api tasks.md 2.2/2.3，design D3/D5）。
 *
 * canonical messages 与 chat completions 共用同一 DispatchRoundRequest 白名单：
 * `{role: 'system'|'user'|'assistant', content: string}`。本文件全部是纯函数：
 * 不碰请求上下文、不写日志（降级计数由调用方落日志）、不触网络。错误一律抛
 * AppError：结构性 400 用带外码 `invalid_request`（显式 statusCode 400，chat-dispatch
 * 先例），不可降级块用注册码 `unsupported_content`（contracts/admission/seat-router
 * 三处锁步的正式码）。
 *
 * D5 分期降级（黄金快照钉死格式，字段顺序固定）：
 * - assistant tool_use → `[tool_use id="<id>" name="<name>"] <minified JSON of input>`
 * - user tool_result  → `[tool_result id="<tool_use_id>" is_error=<true|false>] <text 段 \n 拼接>`
 * - thinking/redacted_thinking 一期丢弃（整条丢空保留 content:'' 与 role）
 * - image/document/未知块 → 400 unsupported_content（消息只带块 type，不带块内容）
 *
 * 隐私红线：占位文本只进发往 seat-agent 的转发消息；块原文绝不进入本模块产出的
 * 日志载荷（调用方只允许记块类型计数）。metadata.user_id 一期不读取、不转发。
 */

/** 一期唯一支持的 anthropic-version（Claude Code 当前发送值，design D4）。 */
export const SUPPORTED_ANTHROPIC_VERSIONS: readonly string[] = ['2023-06-01'];

/** 版本头缺失时的回退版本（New API 等代理可能剥头，缺失不拒绝）。 */
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

/** canonical 消息：与 chat completions 共用的 OpenAI 形状（DispatchRoundRequest.messages 白名单内）。 */
export interface CanonicalMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 转换产物：canonical 数组 + 降级计数（调用方按计数落日志，不落块原文）。 */
export interface CanonicalConversion {
  messages: CanonicalMessage[];
  /** tool_use/tool_result 块降级为文本占位的个数（D5 日志红线：只允许记计数）。 */
  toolBlocksDegraded: number;
  /** thinking/redacted_thinking 块丢弃个数（同上，只计数）。 */
  thinkingBlocksDropped: number;
}

/** Anthropic 请求体的处理器读取面（其余字段忽略不抛错，D3 前向兼容）。 */
export interface AnthropicMessagesBody {
  model?: unknown;
  messages?: unknown;
  system?: unknown;
  max_tokens?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  stop_sequences?: unknown;
  stream?: unknown;
}

/** 结构性 400（带外码 invalid_request）：缺 max_tokens、坏 messages、坏参数等。 */
function invalidRequest(message: string): AppError {
  return new AppError(message, { code: 'invalid_request', statusCode: 400 });
}

/** 不可降级块 400（注册码 unsupported_content；消息只带块 type，不带块内容）。 */
function unsupportedContent(blockType: string): AppError {
  return new AppError(`unsupported content block type: ${blockType}`, {
    code: 'unsupported_content',
  });
}

/**
 * anthropic-version 裁决（design D4）：缺失回退 2023-06-01 不拒绝；等于支持集合内的值
 * 放行；其余（含无法解析的日期与未来版本）400 并列出支持版本——刻意的兼容性哨兵，
 * Anthropic 升版本时让客户端第一时间显式失败，驱动人工核对差异。
 */
export function guardAnthropicVersion(headerValue: unknown): void {
  if (headerValue === undefined || headerValue === null) return;
  if (typeof headerValue === 'string' && SUPPORTED_ANTHROPIC_VERSIONS.includes(headerValue)) return;
  throw invalidRequest(
    `unsupported anthropic-version; supported versions: ${SUPPORTED_ANTHROPIC_VERSIONS.join(', ')}`,
  );
}

/** messages 守卫：必须是非空数组（与 chat completions 同语义，400 带外码）。 */
export function guardAnthropicMessages(body: AnthropicMessagesBody): readonly unknown[] {
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw invalidRequest('messages must be a non-empty array');
  }
  return body.messages;
}

/** max_tokens 守卫：Anthropic 必填，正整数（缺失/非数字/非正整数 → 400）。 */
export function guardMaxTokens(body: AnthropicMessagesBody): number {
  const value = body.max_tokens;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw invalidRequest('max_tokens must be a positive integer');
  }
  return value;
}

/** 模型防御断言（D3）：准入层 modelAuthGuard 已保证字符串模型，缺失即装配被破坏。 */
export function assertModelString(body: AnthropicMessagesBody): string {
  if (typeof body.model !== 'string' || body.model === '') {
    throw new AppError('caller identity passed admission without a string model', {
      code: 'internal_error',
    });
  }
  return body.model;
}

/** 读取块对象的 type 字段；非对象块按未知类型处理。 */
function blockType(block: unknown): string {
  if (typeof block !== 'object' || block === null) return '';
  const type = (block as { type?: unknown }).type;
  return typeof type === 'string' ? type : '';
}

/** D5 tool_use 占位：`[tool_use id="<id>" name="<name>"] <minified JSON of input>`。 */
function serializeToolUse(block: Record<string, unknown>): string {
  const id = block.id;
  const name = block.name;
  const input = block.input;
  const idText = typeof id === 'string' ? id : id === undefined || id === null ? '' : String(id);
  const nameText =
    typeof name === 'string' ? name : name === undefined || name === null ? '' : String(name);
  const inputText = typeof input === 'object' && input !== null ? JSON.stringify(input) : String(input);
  return `[tool_use id="${idText}" name="${nameText}"] ${inputText}`;
}

/** D5 tool_result 占位：`[tool_result id="<id>" is_error=<bool>] <text 段拼接>`。 */
function serializeToolResult(block: Record<string, unknown>): string {
  const id = block.tool_use_id;
  const idText = typeof id === 'string' ? id : id === undefined || id === null ? '' : String(id);
  const isError = block.is_error === true;
  const content = block.content;
  let text: string;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    // 块数组只拼 text 段；image/未知块按 D3 同策略拒绝，不静默丢。
    const parts: string[] = [];
    for (const item of content) {
      const type = blockType(item);
      if (type !== 'text') throw unsupportedContent(type === '' ? 'unknown' : type);
      const value = (item as { text?: unknown }).text;
      if (typeof value === 'string') parts.push(value);
    }
    text = parts.join('\n');
  } else {
    text = '';
  }
  return `[tool_result id="${idText}" is_error=${isError}] ${text}`;
}

/**
 * 单个 content 块 → 文本段（D3/D5 逐块策略）。
 * 返回 null 表示该块被丢弃（thinking 系）；不可降级块抛 unsupported_content。
 * tool_result 内嵌块数组走同一拒绝策略（image/未知块不静默丢）。
 */
function blockToText(
  block: unknown,
  counters: { toolBlocksDegraded: number; thinkingBlocksDropped: number },
): string | null {
  const type = blockType(block);
  switch (type) {
    case 'text': {
      const text = (block as { text?: unknown }).text;
      return typeof text === 'string' ? text : '';
    }
    case 'tool_use':
      counters.toolBlocksDegraded += 1;
      return serializeToolUse(block as Record<string, unknown>);
    case 'tool_result':
      counters.toolBlocksDegraded += 1;
      return serializeToolResult(block as Record<string, unknown>);
    case 'thinking':
    case 'redacted_thinking':
      // 一期丢弃签名思考块，不转发、不报错；整条丢空由调用方保留 content:''。
      counters.thinkingBlocksDropped += 1;
      return null;
    default:
      // image/document/未知类型/无 type 字段：无法安全降级，显式拒绝（D3/D5）。
      throw unsupportedContent(type === '' ? 'unknown' : type);
  }
}

/** 单条消息 content（字符串或块数组）→ 拼接文本；块按出现顺序以 \n 拼接。 */
function contentToText(
  content: unknown,
  counters: { toolBlocksDegraded: number; thinkingBlocksDropped: number },
): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const text = blockToText(block, counters);
      if (text !== null) parts.push(text);
    }
    return parts.join('\n');
  }
  // 非字符串非数组：结构性 400（D3 消息子集外的形状）。
  throw invalidRequest('messages[].content must be a string or an array of content blocks');
}

/** 顶层 system（字符串或块数组）→ 首条 system 消息文本；缺省返回 null（不前置）。 */
function systemToText(
  system: unknown,
  counters: { toolBlocksDegraded: number; thinkingBlocksDropped: number },
): string | null {
  if (system === undefined || system === null) return null;
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    // 块数组走与消息 content 相同的逐块策略（D3：非 text 块按 D5 同策略处置）。
    const parts: string[] = [];
    for (const block of system) {
      const text = blockToText(block, counters);
      if (text !== null) parts.push(text);
    }
    return parts.join('\n');
  }
  throw invalidRequest('system must be a string or an array of content blocks');
}

/**
 * Anthropic 请求体 → canonical messages（design D3 表）。
 * system 提升为首条 system 消息；messages 仅接受 user/assistant 多轮；
 * metadata 与未知字段丢弃不抛错（前向兼容）。
 */
export function toCanonicalMessages(body: AnthropicMessagesBody): CanonicalConversion {
  const counters = { toolBlocksDegraded: 0, thinkingBlocksDropped: 0 };
  const messages: CanonicalMessage[] = [];

  const systemText = systemToText(body.system, counters);
  if (systemText !== null) {
    messages.push({ role: 'system', content: systemText });
  }

  for (const item of guardAnthropicMessages(body)) {
    if (typeof item !== 'object' || item === null) {
      throw invalidRequest('messages[] must be objects with role and content');
    }
    const role = (item as { role?: unknown }).role;
    if (role !== 'user' && role !== 'assistant') {
      throw invalidRequest('messages[].role must be "user" or "assistant"');
    }
    const content = (item as { content?: unknown }).content;
    // 整条丢空（如仅 thinking 块的 assistant 历史）保留 content:'' 与 role（D3）。
    messages.push({ role, content: contentToText(content, counters) });
  }

  return { messages, toolBlocksDegraded: counters.toolBlocksDegraded, thinkingBlocksDropped: counters.thinkingBlocksDropped };
}

/** 数字且有限才透传（temperature/top_p）；存在但类型错 → 400（D3：不做区间截断）。 */
function optionalFiniteNumber(body: AnthropicMessagesBody, key: 'temperature' | 'top_p'): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidRequest(`${key} must be a finite number`);
  }
  return value;
}

/**
 * 采样与终止参数校验（D3）：temperature/top_p 数字且有限、stop_sequences 字符串数组
 * （空数组省略）。类型错 400，不做区间截断。
 *
 * 落点说明：DispatchRoundRequest/SeatDispatchRequest 的转发白名单只有 model/messages/stream
 * （seat-agent 上游 fetch 体重构同款），D6 的字段扩展仅 stream_options 一项，因此这些
 * 参数一期只校验不透传——诚实面：Anthropic 客户端传了合法值也不假装生效。
 */
export function guardSamplingParams(body: AnthropicMessagesBody): void {
  optionalFiniteNumber(body, 'temperature');
  optionalFiniteNumber(body, 'top_p');
  const stopSequences = body.stop_sequences;
  if (stopSequences === undefined) return;
  if (!Array.isArray(stopSequences) || stopSequences.some((item) => typeof item !== 'string')) {
    throw invalidRequest('stop_sequences must be an array of strings');
  }
}

// ---- D6 响应映射：usage 五字段与非流式 Message 信封 ----

/** Anthropic usage：两个必填数字 + 三个 0/缺失省略的可选键（扩展键为 additive）。 */
export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  /** 0 或缺失时省略（D6）。 */
  cache_read_input_tokens?: number;
  /** 本面扩展键：agy thinking 口径；0 或缺失时省略。 */
  thinking_tokens?: number;
  /** 本面扩展键；缺失时省略，不本地累加伪造。 */
  total_tokens?: number;
}

/** 读数值字段：非 number（含缺失）按 undefined。 */
function numField(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 上游 OpenAI 面用量 → Anthropic usage（D6 映射表）：
 * - input_tokens = prompt_tokens - prompt_tokens_details.cached_tokens（缺省按 0，负值截 0）
 * - cache_read_input_tokens = cached_tokens（0/缺失省略）
 * - output_tokens = completion_tokens（缺省 0）
 * - thinking_tokens = completion_tokens_details.reasoning_tokens（0/缺失省略）
 * - total_tokens = total_tokens（缺失省略，不本地累加伪造）
 *
 * 口径近似（design 已写明）：OpenAI 线 prompt_tokens = input + cacheRead + cacheWrite，
 * cached_tokens 只单列 cacheRead，因此 input_tokens 把 cacheWrite 并入了 input；
 * agy-shell 未在 OpenAI 面单列 cacheWrite，一期接受该近似。
 * usage 缺失或非对象：{input_tokens:0, output_tokens:0}——0 的语义是「上游未提供」，
 * 不用请求字符数或 tokenizer 估算伪造。
 */
export function mapOpenAiUsage(usage: unknown): AnthropicUsage {
  if (typeof usage !== 'object' || usage === null) {
    return { input_tokens: 0, output_tokens: 0 };
  }
  const source = usage as Record<string, unknown>;
  const promptTokens = numField(source, 'prompt_tokens') ?? 0;
  const promptDetails =
    typeof source.prompt_tokens_details === 'object' && source.prompt_tokens_details !== null
      ? (source.prompt_tokens_details as Record<string, unknown>)
      : {};
  const cachedTokens = numField(promptDetails, 'cached_tokens');
  const completionDetails =
    typeof source.completion_tokens_details === 'object' && source.completion_tokens_details !== null
      ? (source.completion_tokens_details as Record<string, unknown>)
      : {};
  const reasoningTokens = numField(completionDetails, 'reasoning_tokens');
  const totalTokens = numField(source, 'total_tokens');

  const inputTokens = Math.max(0, promptTokens - (cachedTokens ?? 0));
  return {
    input_tokens: inputTokens,
    output_tokens: numField(source, 'completion_tokens') ?? 0,
    ...(cachedTokens !== undefined && cachedTokens > 0 ? { cache_read_input_tokens: cachedTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { thinking_tokens: reasoningTokens } : {}),
    ...(totalTokens !== undefined && totalTokens > 0 ? { total_tokens: totalTokens } : {}),
  };
}

/** 上游完全没有 usage 对象时的诚实零值（协议要求的 usage 对象仍必须存在）。 */
export function zeroAnthropicUsage(): AnthropicUsage {
  return { input_tokens: 0, output_tokens: 0 };
}

/** OpenAI finish_reason → Anthropic stop_reason（D6 表：未知值防御归 end_turn）。 */
export function mapStopReason(finishReason: unknown): 'end_turn' | 'max_tokens' {
  return finishReason === 'length' ? 'max_tokens' : 'end_turn';
}

/** 非流式 Anthropic Message 信封（键顺序按 design D6 示例，快照钉死）。 */
export interface AnthropicMessageEnvelope {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: { type: 'text'; text: string }[];
  stop_reason: 'end_turn' | 'max_tokens';
  stop_sequence: null;
  usage: AnthropicUsage;
}

/**
 * 构建 Message 信封：content 恒为单个 text 块（一期只产 text，D5）。
 * 上游 content 为块数组时取 parts 中 type:'text' 的文本以 \n 拼接（chat contentText 同款）。
 */
export function buildMessageEnvelope(input: {
  id: string;
  model: string;
  text: string;
  finishReason: unknown;
  usage: AnthropicUsage;
}): AnthropicMessageEnvelope {
  return {
    id: input.id,
    type: 'message',
    role: 'assistant',
    model: input.model,
    content: [{ type: 'text', text: input.text }],
    stop_reason: mapStopReason(input.finishReason),
    stop_sequence: null,
    usage: input.usage,
  };
}

/** 上游非流式 OpenAI completion JSON → {text, finishReason, usage}；结构异常返回 null。 */
export function parseUpstreamCompletion(payload: string): {
  text: string;
  finishReason: unknown;
  usage: unknown;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== 'object' || first === null) return null;
  const message = (first as { message?: unknown }).message;
  let text = '';
  if (typeof message === 'string') {
    text = message;
  } else if (typeof message === 'object' && message !== null) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .filter((part) => typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text')
        .map((part) => (part as { text?: unknown }).text)
        .filter((value): value is string => typeof value === 'string')
        .join('\n');
    }
  }
  return {
    text,
    finishReason: (first as { finish_reason?: unknown }).finish_reason,
    usage: (parsed as { usage?: unknown }).usage,
  };
}
