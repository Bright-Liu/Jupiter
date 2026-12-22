/**
 * OpenAI Chat Completions ⇄ dsh-llm GenerateOptions/StreamChunk translation.
 *
 * The request side reconstructs the harness message vocabulary from OpenAI
 * history (system → `options.system`, assistant tool_calls → tool-call blocks,
 * tool results → tool-role messages) and re-attaches the stored ACP replay
 * envelope so consecutive turns continue on the hot ACP session. The response
 * side maps stream chunks to OpenAI SSE frames or a non-stream completion.
 */
import { createHash, randomUUID } from 'node:crypto';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type {
  ContentBlock,
  GenerateOptions,
  RequestMessage,
  StreamChunk,
  ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type { AgyWorkerPool } from './vendor/worker-pool.js';
import type { AcpPromptUsage } from './vendor/types.js';
import type { NormalizedUsage } from './usage.js';
import { tokenUsageToAcpPromptUsage } from './usage.js';

export interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | Array<Record<string, unknown>>;
  tool_calls?: Array<{ id?: string; type?: string; function: { name: string; arguments?: string } }>;
  tool_call_id?: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: OpenAiMessage[];
  tools?: Array<{
    type?: string;
    function: { name: string; description?: string; parameters?: Record<string, unknown> };
  }>;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  /** Non-standard extension mapped to the catalog reasoning effort. */
  reasoning_effort?: string;
}

export interface OpenAiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens: number };
  completion_tokens_details?: { reasoning_tokens: number };
}

/** State filled while a turn streams; the server reads it after the stream settles. */
export interface TurnResult {
  assistantBlocks: ContentBlock[];
  /** OpenAI finish reason ('stop' | 'tool_calls' | 'length') once the turn settles. */
  finishKind?: 'stop' | 'tool_calls' | 'length';
  errorCode?: string;
  errorMessage?: string;
  aborted?: boolean;
  usage?: OpenAiUsage;
  /** 回合原始用量（Task 5）：vendor usage 事件经 tokenUsageToAcpPromptUsage 转写回 ACP 线格式，仅内部流转。 */
  rawUsage?: AcpPromptUsage;
  /** 台账归一用量（Task 5）：server 结束成功回合时按 rawUsage + cfg.quotatype 归一填充，进 end 事件与日志。 */
  normalizedUsage?: NormalizedUsage;
  replayState?: unknown;
}

export interface SessionStoreEntry {
  replayState?: unknown;
}

export type SessionStore = Map<string, SessionStoreEntry>;

function textOfContent(content: OpenAiMessage['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter((t) => t !== '')
      .join('\n');
  }
  return '';
}

/** Derive the session key: explicit header wins, otherwise hash(system + first user text). */
export function deriveSessionKey(req: ChatCompletionRequest, headerSession?: string): string {
  if (headerSession && headerSession.trim()) return headerSession.trim();
  const system = req.messages.find((m) => m.role === 'system');
  const firstUser = req.messages.find((m) => m.role === 'user');
  const basis = `${textOfContent(system?.content)}\u0000${textOfContent(firstUser?.content)}`;
  return createHash('sha256').update(basis).digest('hex');
}

export function buildTools(req: ChatCompletionRequest): ToolSchema[] | undefined {
  const defs = (req.tools ?? [])
    .map((t) => t.function)
    .filter((f) => Boolean(f?.name));
  if (defs.length === 0) return undefined;
  return defs.map((f) => ({
    name: f.name,
    description: f.description ?? '',
    parameters: f.parameters ?? { type: 'object', properties: {} },
  }));
}

/** Reconstruct harness request messages from the OpenAI history. */
export function buildRequestMessages(req: ChatCompletionRequest): {
  system?: string;
  messages: RequestMessage[];
} {
  const systemParts: string[] = [];
  const messages: unknown[] = [];
  for (const m of req.messages) {
    if (m.role === 'system') {
      const text = textOfContent(m.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (m.role === 'user') {
      const text = textOfContent(m.content);
      if (!text) continue;
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      continue;
    }
    if (m.role === 'assistant') {
      const blocks: ContentBlock[] = [];
      const text = textOfContent(m.content);
      if (text) blocks.push({ type: 'text', text });
      for (const tc of m.tool_calls ?? []) {
        if (!tc.id) continue;
        blocks.push({
          type: 'tool-call',
          id: ToolCallId(tc.id),
          name: tc.function.name,
          arguments: tc.function.arguments ?? '{}',
        });
      }
      if (blocks.length === 0) continue;
      messages.push({
        id: `oa-${randomUUID()}`,
        role: 'assistant',
        content: blocks,
        source: { kind: 'model', provider: 'agy-shell', model: req.model },
      });
      continue;
    }
    if (m.role === 'tool') {
      const text = textOfContent(m.content);
      if (!m.tool_call_id) continue;
      messages.push({
        id: `oa-${randomUUID()}`,
        role: 'tool',
        content: [{ type: 'text', text }],
        source: { kind: 'tool', callId: m.tool_call_id },
        toolCallId: m.tool_call_id,
        isError: false,
      });
    }
  }
  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages: messages as RequestMessage[],
  };
}

/** Assemble GenerateOptions for one request, re-attaching the stored replay envelope. */
export function buildGenerateOptions(
  req: ChatCompletionRequest,
  sessionKey: string,
  store: SessionStore,
  signal?: AbortSignal,
): GenerateOptions<string> {
  const { system, messages } = buildRequestMessages(req);
  // Attach the ACP replay envelope to the LAST assistant message so the vendored
  // session-sync treats the turn as a continuation of the hot ACP session.
  const entry = store.get(sessionKey);
  if (entry?.replayState !== undefined) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as { role?: string; source?: Record<string, unknown> };
      if (m.role === 'assistant') {
        m.source = { ...(m.source as Record<string, unknown>), replayState: entry.replayState };
        break;
      }
    }
  }
  return {
    provider: 'agy-shell',
    model: req.model,
    ...(req.reasoning_effort ? { reasoningEffort: req.reasoning_effort } : {}),
    messages,
    ...(system ? { system } : {}),
    ...(buildTools(req) ? { tools: buildTools(req) } : {}),
    sessionId: sessionKey,
    signal,
  } as GenerateOptions<string>;
}

function toOpenAiUsage(usage: {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}): OpenAiUsage {
  const input = Math.max(0, Math.round(usage.inputTokens ?? 0));
  const cacheRead = Math.max(0, Math.round(usage.cacheReadTokens ?? 0));
  const cacheWrite = Math.max(0, Math.round(usage.cacheWriteTokens ?? 0));
  const output = Math.max(0, Math.round(usage.outputTokens ?? 0));
  const reasoning = Math.max(0, Math.round(usage.reasoningTokens ?? 0));
  const total =
    typeof usage.totalTokens === 'number'
      ? Math.max(0, Math.round(usage.totalTokens))
      : input + cacheRead + cacheWrite + output;
  return {
    prompt_tokens: input + cacheRead + cacheWrite,
    completion_tokens: output,
    total_tokens: total,
    ...(cacheRead > 0 ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}),
    ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  };
}

const FINISH_MAP = {
  stop: 'stop',
  'tool-calls': 'tool_calls',
  'max-tokens': 'length',
} as const;

interface SseToolState {
  index: number;
  sentHeader: boolean;
}

/**
 * Consume one pool turn and yield OpenAI SSE frames. Fills `result` as the
 * stream settles so the server can update the breaker, the usage ledger and
 * the session store afterwards.
 */
export async function* streamTurnAsSse(
  pool: AgyWorkerPool,
  options: GenerateOptions<string>,
  req: ChatCompletionRequest,
  result: TurnResult,
): AsyncGenerator<string> {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const frame = (delta: Record<string, unknown>, finishReason: string | null, extra: Record<string, unknown> = {}) =>
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: req.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    })}\n\n`;

  yield frame({ role: 'assistant', content: '' }, null);
  const toolStates = new Map<number, SseToolState>();
  let blockTypeByIndex = new Map<number, string>();
  let includeUsage = req.stream_options?.include_usage === true;

  for await (const chunk of pool.stream(options)) {
    const c = chunk as StreamChunk;
    if (c.type === 'text-delta') {
      yield frame({ content: c.text }, null);
      continue;
    }
    if (c.type === 'reasoning-delta') {
      yield frame({ reasoning_content: c.text }, null);
      continue;
    }
    if (c.type === 'block-start') {
      blockTypeByIndex.set(c.index, c.blockType);
      continue;
    }
    if (c.type === 'tool-call-delta') {
      let state = toolStates.get(c.index);
      if (!state) {
        state = { index: toolStates.size, sentHeader: false };
        toolStates.set(c.index, state);
      }
      const delta: Record<string, unknown> = {
        tool_calls: [
          {
            index: state.index,
            ...(state.sentHeader ? {} : { id: c.id, type: 'function' }),
            function: {
              ...(state.sentHeader ? {} : { name: c.name ?? '' }),
              arguments: c.argumentsDelta,
            },
          },
        ],
      };
      state.sentHeader = true;
      yield frame(delta, null);
      continue;
    }
    if (c.type === 'block-end') {
      result.assistantBlocks.push(c.block);
      continue;
    }
    if (c.type === 'usage') {
      result.usage = toOpenAiUsage(c.usage);
      result.rawUsage = tokenUsageToAcpPromptUsage(c.usage);
      if (includeUsage) {
        yield frame({}, null, { usage: result.usage });
        includeUsage = false;
      }
      continue;
    }
    if (c.type === 'finish') {
      const reason = c.reason as { kind: string; failure?: { code: string; message: string } };
      if (reason.kind === 'error' || reason.kind === 'aborted') {
        result.errorCode = reason.failure?.code ?? 'UPSTREAM_ERROR';
        result.errorMessage = reason.failure?.message ?? 'upstream turn failed';
        result.aborted = reason.kind === 'aborted';
        yield `data: ${JSON.stringify({
          error: { message: result.errorMessage, type: 'upstream_error', code: result.errorCode },
        })}\n\n`;
        yield 'data: [DONE]\n\n';
        return;
      }
      result.finishKind = (FINISH_MAP as Record<string, 'stop' | 'tool_calls' | 'length'>)[reason.kind] ?? 'stop';
      if (c.replayState !== undefined) result.replayState = c.replayState;
      yield frame({}, result.finishKind, includeUsage && result.usage ? { usage: result.usage } : {});
      yield 'data: [DONE]\n\n';
      return;
    }
  }
  // Pool ended without a finish chunk (transport crash): surface as upstream error.
  result.errorCode = 'UPSTREAM_CLOSED';
  result.errorMessage = 'upstream stream closed without a finish frame';
  yield `data: ${JSON.stringify({
    error: { message: result.errorMessage, type: 'upstream_error', code: result.errorCode },
  })}\n\n`;
  yield 'data: [DONE]\n\n';
}

/** Non-stream variant: consume the whole turn and return the completion object pieces. */
export async function collectTurn(
  pool: AgyWorkerPool,
  options: GenerateOptions<string>,
  result: TurnResult,
): Promise<void> {
  for await (const chunk of pool.stream(options)) {
    const c = chunk as StreamChunk;
    if (c.type === 'block-end') {
      result.assistantBlocks.push(c.block);
      continue;
    }
    if (c.type === 'usage') {
      result.usage = toOpenAiUsage(c.usage);
      result.rawUsage = tokenUsageToAcpPromptUsage(c.usage);
      continue;
    }
    if (c.type === 'finish') {
      const reason = c.reason as { kind: string; failure?: { code: string; message: string } };
      if (reason.kind === 'error' || reason.kind === 'aborted') {
        result.errorCode = reason.failure?.code ?? 'UPSTREAM_ERROR';
        result.errorMessage = reason.failure?.message ?? 'upstream turn failed';
        result.aborted = reason.kind === 'aborted';
        return;
      }
      result.finishKind = (FINISH_MAP as Record<string, 'stop' | 'tool_calls' | 'length'>)[reason.kind] ?? 'stop';
      if (c.replayState !== undefined) result.replayState = c.replayState;
      return;
    }
  }
  result.errorCode = 'UPSTREAM_CLOSED';
  result.errorMessage = 'upstream stream closed without a finish frame';
}

/** Assemble the OpenAI assistant message from the collected blocks. */
export function buildAssistantMessage(blocks: ContentBlock[]): {
  content: string | null;
  reasoning_content?: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
} {
  let text = '';
  let reasoning = '';
  const toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];
  for (const block of blocks) {
    if (block.type === 'text') text += block.text;
    else if (block.type === 'reasoning') reasoning += block.text;
    else if (block.type === 'tool-call') {
      toolCalls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments } });
    }
  }
  return {
    content: text === '' ? null : text,
    ...(reasoning !== '' ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}
