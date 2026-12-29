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
import {
  imageFormatBucketOf,
  imageSizeBucketOf,
  type ModalityCounts,
} from '@jupiter/contracts';
import type {
  ContentBlock,
  GenerateOptions,
  RequestMessage,
  StreamChunk,
  ToolSchema,
} from '@deepseek-ai/dsh-llm';
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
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

/**
 * #20 图像输入（harden-agy-runtime）。
 *
 * OpenAI 面 `image_url` 只接受白名单 MIME 的 base64 data URI；远程 http(s) URL 一律
 * 400 `image_input_unsupported`（远程抓取与 SSRF 防护归 add-multimodal-image-input），
 * 不静默丢弃。合法 data URI 翻译为 vendor 图像块：与 vendor `AcpPromptPart` 的
 * `{type:'image', data: base64, mimeType}` 语义对齐，走 session-sync 既有的
 * ImageBytesLoader 形态——请求翻译时合成一个 `ImageAttachmentRef`（attachmentId 为
 * 本进程内随机 id）并把 base64 登记进 ImageByteStore，worker 池的 loader 按 id 取回
 * 字节（server.ts 接线）。
 */
/** 图像字节条目：base64 与 MIME 外带归属 roundId（review-fix 7），回合结算时由 server 删除。 */
export interface ImageByteEntry {
  base64: string;
  mimeType: string;
  /** 登记回合（roundId = attemptId）；未携带 = 无归属（直构 store 的测试/遗留形态）。 */
  roundId?: string;
}

export type ImageByteStore = Map<string, ImageByteEntry>;

/**
 * 长生命周期进程的 base64 引用存储上限（review-fix 7 修订淘汰策略）：超限时只淘汰无
 * roundId 归属的条目，在途回合条目一律跳过——旧 FIFO 按插入序淘汰会把约 16 个并发
 * 图像回合的在途图像挤成静默降级文本。在途回合条目由 server 在回合结算时统一释放，
 * 极端并发下允许短暂超限（有结算释放兜底，不会无界增长）。
 */
export const IMAGE_BYTE_STORE_LIMIT = 64;

/** 白名单 MIME：与 dsh-attachment 的 ImageMediaType 枚举一致。 */
const ALLOWED_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const DATA_URI_IMAGE_RE = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

/** 图像输入被拒原因（进 ImageInputError.reason 与日志，不含图像数据本身）。 */
export type ImageInputErrorReason =
  | 'missing_url'
  | 'remote_url'
  | 'unsupported_scheme'
  | 'unsupported_mime'
  | 'invalid_data_uri'
  | 'empty_data'
  | 'undecodable_data'
  | 'input_disabled'
  | 'too_many_images'
  | 'image_too_large'
  | 'total_images_too_large';

/** 图像输入非法（harden-agy-runtime #20）：message 面向调用方，reason 供日志与测试。 */
export class ImageInputError extends Error {
  readonly reason: ImageInputErrorReason;

  constructor(reason: ImageInputErrorReason, message: string) {
    super(message);
    this.name = 'ImageInputError';
    this.reason = reason;
  }
}

const REMOTE_URL_MESSAGE =
  'image_input_unsupported: remote http(s) image URLs are not supported (remote fetching and SSRF protection are owned by add-multimodal-image-input); only data:image/png|jpeg|webp|gif;base64 URIs are accepted';

function imageUrlOfPart(part: Record<string, unknown>): { url?: string; missing: boolean } {
  const source: unknown = part.image_url;
  if (typeof source === 'string') return { url: source, missing: false };
  if (source !== null && typeof source === 'object' && typeof (source as { url?: unknown }).url === 'string') {
    return { url: (source as { url: string }).url, missing: false };
  }
  return { missing: true };
}

/** 校验单个 image_url part；合法返回 {mime, base64}，非法返回 ImageInputError。 */
function validateImageUrlPart(part: Record<string, unknown>): { mime: string; base64: string } | ImageInputError {
  const { url, missing } = imageUrlOfPart(part);
  if (missing || url === undefined || url.trim() === '') {
    return new ImageInputError('missing_url', 'image_url is missing its url field or is empty');
  }
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return new ImageInputError('remote_url', REMOTE_URL_MESSAGE);
  }
  if (!trimmed.startsWith('data:')) {
    return new ImageInputError('unsupported_scheme', 'image_url only supports data: URIs (whitelisted base64 images)');
  }
  const match = DATA_URI_IMAGE_RE.exec(trimmed);
  if (match === null) {
    return new ImageInputError('invalid_data_uri', 'image_url is not a valid base64 data URI');
  }
  const mime = match[1]!.toLowerCase();
  if (!ALLOWED_IMAGE_MEDIA_TYPES.has(mime)) {
    return new ImageInputError(
      'unsupported_mime',
      `image MIME '${mime}' is not in the whitelist (image/png, image/jpeg, image/webp, image/gif)`,
    );
  }
  const base64 = match[2]!;
  if (base64.length === 0) {
    return new ImageInputError('empty_data', 'image data URI carries no base64 payload');
  }
  // 可解码校验：解码再回编比较（解码器会静默丢弃非法字符，回编不等即非法）。
  const decoded = Buffer.from(base64, 'base64');
  if (decoded.length === 0) {
    return new ImageInputError('undecodable_data', 'image data URI payload cannot be decoded');
  }
  const reencoded = decoded.toString('base64').replace(/=+$/, '');
  if (reencoded !== base64.replace(/=+$/, '')) {
    return new ImageInputError('undecodable_data', 'image data URI payload is not valid base64');
  }
  return { mime, base64 };
}

/** 校验请求内全部 image_url 输入（回合登记前调用，非法 → 400 image_input_unsupported）。
 *
 * add-multimodal-image-input tasks 2.2/2.3：在 harden 1.4 的形态校验之上增加
 * 数量/单图解码字节/编码总量三级限制（缺省 4 张/4 MiB/6 MiB，design D5），
 * 限制值由 config.image 传入；不做 IO，失败即首个违规项的 ImageInputError。
 */
export interface ImageInputLimits {
  maxCount: number;
  maxBytes: number;
  totalMaxEncodedBytes: number;
}

export function validateImageInputs(
  req: ChatCompletionRequest,
  limits?: ImageInputLimits,
): ImageInputError | null {
  let imageCount = 0;
  let totalEncodedBytes = 0;
  for (const message of req.messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== 'image_url') continue;
      if (limits !== undefined) {
        if (imageCount >= limits.maxCount) {
          return new ImageInputError(
            'too_many_images',
            `image part #${imageCount + 1}: request exceeds the maximum of ${limits.maxCount} images`,
          );
        }
      }
      const verdict = validateImageUrlPart(part);
      if (verdict instanceof ImageInputError) return verdict;
      if (limits !== undefined) {
        imageCount += 1;
        totalEncodedBytes += verdict.base64.length;
        if (Math.floor((verdict.base64.length * 3) / 4) > limits.maxBytes) {
          return new ImageInputError(
            'image_too_large',
            `image part #${imageCount}: decoded size exceeds the per-image limit`,
          );
        }
        if (totalEncodedBytes > limits.totalMaxEncodedBytes) {
          return new ImageInputError(
            'total_images_too_large',
            `image part #${imageCount}: total encoded image bytes exceed the per-request limit`,
          );
        }
      }
    }
  }
  return null;
}

/**
 * 台账 modality_counts 构造（add-multimodal-image-input tasks 2.6，design D7）：
 * 遍历请求 user 消息的 image_url parts，按 MIME/解码字节落桶。只产生计数，
 * 不携带 URL/base64/提示正文；无图返回 undefined（end 事件不写字段）。
 * 调用前提：validateImageInputs 已通过（全部 part 合法）。
 */
export function buildRequestModalityCounts(req: ChatCompletionRequest): RequestModalityStats | undefined {
  const counts: Omit<RequestModalityStats, 'perImage'> = {
    images: 0,
    image_format_buckets: {} as Record<string, number>,
    image_size_buckets: {} as Record<string, number>,
  };
  const perImage: Array<{ format: string; sizeBucket: string }> = [];
  let seen = 0;
  for (const message of req.messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== 'image_url') continue;
      const verdict = validateImageUrlPart(part);
      if (verdict instanceof ImageInputError) continue;
      seen += 1;
      counts.images += 1;
      const format = imageFormatBucketOf(verdict.mime);
      counts.image_format_buckets[format] = (counts.image_format_buckets[format] ?? 0) + 1;
      const size = imageSizeBucketOf(Math.floor((verdict.base64.length * 3) / 4));
      counts.image_size_buckets[size] = (counts.image_size_buckets[size] ?? 0) + 1;
      perImage.push({ format, sizeBucket: size });
    }
  }
  return seen > 0
    ? { ...counts, perImage }
    : undefined;
}

/** 请求级计量：聚合桶（进台账）+ 逐张 (format,size) 对（进指标标签）。 */
export interface RequestModalityStats extends ModalityCounts {
  perImage: ReadonlyArray<{ format: string; sizeBucket: string }>;
}

/** 把合法的 image_url part 合成为 vendor 图像块，并把 base64 连同归属 roundId 登记进 imageStore。 */
function imageBlockFromUrlPart(
  part: Record<string, unknown>,
  imageStore: ImageByteStore | undefined,
  roundId?: string,
): ContentBlock {
  const verdict = validateImageUrlPart(part);
  if (verdict instanceof ImageInputError) throw verdict;
  const base64 = verdict.base64;
  const mime = verdict.mime as 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  const attachmentId = `oa-img-${randomUUID()}`;
  if (imageStore !== undefined) {
    imageStore.set(attachmentId, roundId !== undefined ? { base64, mimeType: mime, roundId } : { base64, mimeType: mime });
    // review-fix 7：只淘汰无 roundId 归属的条目；全为在途回合条目时允许短暂超限
    //（结算释放兜底），不再把在途图像挤成静默降级文本。
    while (imageStore.size > IMAGE_BYTE_STORE_LIMIT) {
      let evictId: string | undefined;
      for (const [id, entry] of imageStore) {
        if (entry.roundId === undefined) {
          evictId = id;
          break;
        }
      }
      if (evictId === undefined) break;
      imageStore.delete(evictId);
    }
  }
  const attachment = {
    attachmentId,
    mediaType: mime,
    bytes: Math.floor((base64.length * 3) / 4),
    width: 0,
    height: 0,
    name: `image.${mime.slice('image/'.length)}`,
  } as ImageAttachmentRef;
  return { type: 'image', attachment } as ContentBlock;
}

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
export function buildRequestMessages(
  req: ChatCompletionRequest,
  imageStore?: ImageByteStore,
  roundId?: string,
): {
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
      // #20 + add-multimodal-image-input tasks 2.2：user 消息按 parts 原始顺序翻译，
      // text/image 交错保序（design D3「顺序保真」）；非法形态在 validateImageInputs
      // 已被 400 拒绝，这里再抛一次属防御路径。
      const blocks: ContentBlock[] = [];
      if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part?.type === 'image_url') {
            blocks.push(imageBlockFromUrlPart(part, imageStore, roundId));
            continue;
          }
          const text = typeof part?.text === 'string' ? part.text : '';
          if (text !== '') blocks.push({ type: 'text', text });
        }
      } else {
        const text = textOfContent(m.content);
        if (text) blocks.push({ type: 'text', text });
      }
      if (blocks.length === 0) continue;
      messages.push({
        role: 'user',
        content: blocks,
      });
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
  imageStore?: ImageByteStore,
  roundId?: string,
): GenerateOptions<string> {
  const { system, messages } = buildRequestMessages(req, imageStore, roundId);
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
    // caller tools 桥接进 agy（标准 OpenAI tool_calls 回环：agy 调 mcp_dsh_* → 以
    // tool_calls 回给 caller 本地执行）。DSH-MCP-only 准则注入已在 vendor
    // session-sync.formatHarnessGuidelines 摘除（协议改造绕开 dsh，2026-12-29）。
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
