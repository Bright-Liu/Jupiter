import type {
  CanonicalFinishReason,
  CanonicalPaygResponse,
  CanonicalPaygToolCall,
  CanonicalPaygUsage,
  PaygStreamChunk,
} from './provider-types.js';
import { PaygProviderError } from './provider-types.js';

/**
 * Gemini 响应面 → OpenAI chat 形态的纯函数翻译（add-payg-fallback-guard tasks 2.4，design 5.4）。
 *
 * 两个入口：
 * - translateGenerateContentResponse：非流式 GenerateContentResponse JSON → CanonicalPaygResponse
 *   （choices[0].message 骨架：content/tool_calls、finish_reason、usage 五字段）。
 * - GeminiStreamTranslator.translateFrame：流式单帧 GenerateContentResponse → PaygStreamChunk[]
 *   （帧内顺序固定：文本增量 → 工具调用 → 终止 → usage；一帧可拆多个分片）。
 *
 * usage 诚实纪律（任务 2.4）：usageMetadata 缺失 → usage=null 且 usageMissing=true，绝不写
 * 零值冒充；metadata 存在但个别计数缺失 → 对应字段 null。五字段直采台账组
 * （prompt/candidates/thoughts/cached/total，design 7.3），回程 OpenAI 兼容层如何放进
 * prompt_tokens_details 等扩展字段由编排器/回程 sink 决定，本层不模仿任何网关的具体形状。
 *
 * finish_reason 映射（任务 2.4）：STOP→stop、MAX_TOKENS→length、SAFETY/RECITATION/OTHER
 * 等拦截类→content_filter、MALFORMED_FUNCTION_CALL→tool_calls（模型确实停在工具轮次上，
 * 只是参数畸形——映射成 tool_calls 让调用方按工具轮次语义收尾，写注释固定）；未知/缺省
 * 值一律→stop（保守终态，不臆造 content_filter）。
 */

/** Gemini finishReason → OpenAI finish_reason（design 5.4 映射表）。 */
export function mapFinishReason(raw: unknown): CanonicalFinishReason {
  if (typeof raw !== 'string') return 'stop'; // 缺省/未知形态保守映射 stop，见模块头注释。
  switch (raw) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'MALFORMED_FUNCTION_CALL':
      // 模型停在工具轮次但参数畸形：OpenAI 口径没有同款值，按工具轮次收尾（任务 2.4 决定）。
      return 'tool_calls';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'LANGUAGE':
    case 'OTHER':
    case 'IMAGE_SAFETY':
      // 已知拦截/异常类按内容过滤收敛（有界映射，不透传上游枚举值）。
      return 'content_filter';
    default:
      // 未知枚举值缺省 stop（任务 2.4「缺省 stop」）；无候选的安全拦截现场由
      // promptFeedback.blockReason 分支单独判 content_filter，不依赖本函数兜底。
      return 'stop';
  }
}

/** 非负有限数字才采信；其余（缺省/NaN/负数）按缺失处理，绝不补零冒充。 */
function numField(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** usageMetadata → 五字段 usage；整个 metadata 缺失返回 usageMissing=true。 */
function mapUsageMetadata(raw: unknown): { usage: CanonicalPaygUsage | null; usageMissing: boolean } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { usage: null, usageMissing: true };
  }
  const source = raw as Record<string, unknown>;
  const usage: CanonicalPaygUsage = {
    promptTokens: numField(source, 'promptTokenCount'),
    candidatesTokens: numField(source, 'candidatesTokenCount'),
    thoughtsTokens: numField(source, 'thoughtsTokenCount'),
    cachedTokens: numField(source, 'cachedContentTokenCount'),
    totalTokens: numField(source, 'totalTokenCount'),
  };
  return { usage, usageMissing: false };
}

/** 工具调用 id 合成规则（任务 2.4）：`call_<functionName>_<序号>`，序号在本响应/流内递增，同输入恒等。 */
function synthesizeToolCallId(name: string, ordinal: number): string {
  return `call_${name}_${ordinal}`;
}

/** candidates[0].content.parts → 文本与工具调用（供非流式与流式两路复用）。 */
function collectParts(
  parts: unknown,
  toolCallOrdinal: { value: number },
): { textChunks: string[]; toolCalls: CanonicalPaygToolCall[] } {
  const textChunks: string[] = [];
  const toolCalls: CanonicalPaygToolCall[] = [];
  if (!Array.isArray(parts)) return { textChunks, toolCalls };
  parts.forEach((part) => {
    if (typeof part !== 'object' || part === null) return;
    const typed = part as { text?: unknown; functionCall?: unknown };
    if (typeof typed.text === 'string' && typed.text.length > 0) {
      textChunks.push(typed.text);
      return;
    }
    const call =
      typeof typed.functionCall === 'object' && typed.functionCall !== null
        ? (typed.functionCall as { name?: unknown; args?: unknown })
        : undefined;
    if (call !== undefined && typeof call.name === 'string' && call.name.length > 0) {
      // Gemini args 是 JSON 对象，OpenAI tool_calls 的 arguments 是 JSON 串：序列化回字符串。
      const args = typeof call.args === 'object' && call.args !== null ? call.args : {};
      toolCalls.push({
        id: synthesizeToolCallId(call.name, toolCallOrdinal.value),
        name: call.name,
        argumentsJson: JSON.stringify(args),
      });
      toolCallOrdinal.value += 1;
    }
    // 其余 part 形态（未知字段）静默忽略：响应翻译不做丢件清单（请求面才有白名单问题）。
  });
  return { textChunks, toolCalls };
}

/** 空响应的统一形状：无文本、无工具调用、无 usage（诚实缺失）。 */
function emptyResponse(finishReason: CanonicalFinishReason): CanonicalPaygResponse {
  return { content: null, toolCalls: [], finishReason, usage: null, usageMissing: true };
}

/**
 * 非流式 GenerateContentResponse JSON → CanonicalPaygResponse（任务 2.4）。
 *
 * 结构异常的处理口径：
 * - 非 JSON 对象 → PaygProviderError(provider_error)：上游契约破坏，不猜内容；
 * - candidates 缺失/为空且带 promptFeedback.blockReason → 安全拦截，finish_reason=content_filter；
 * - candidates 缺失/为空且无 blockReason → PaygProviderError(provider_error)：既无候选也无
 *   拦截说明的响应无法诚实表达，按上游错误处理（不伪造空成功）。
 */
export function translateGenerateContentResponse(payload: unknown): CanonicalPaygResponse {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new PaygProviderError('provider_error', 'upstream response is not a JSON object');
  }
  const source = payload as Record<string, unknown>;
  const candidates = Array.isArray(source.candidates) ? source.candidates : [];
  const first =
    typeof candidates[0] === 'object' && candidates[0] !== null
      ? (candidates[0] as Record<string, unknown>)
      : undefined;

  if (first === undefined) {
    const promptFeedback =
      typeof source.promptFeedback === 'object' && source.promptFeedback !== null
        ? (source.promptFeedback as Record<string, unknown>)
        : undefined;
    if (typeof promptFeedback?.blockReason === 'string' && promptFeedback.blockReason.length > 0) {
      // 安全拦截现场：无候选可回，按 content_filter 终止（夹具 blocked-empty-candidates.json）。
      const { usage, usageMissing } = mapUsageMetadata(source.usageMetadata);
      return { ...emptyResponse('content_filter'), usage, usageMissing };
    }
    throw new PaygProviderError('provider_error', 'upstream response has no candidates');
  }

  const content =
    typeof first.content === 'object' && first.content !== null ? (first.content as Record<string, unknown>) : undefined;
  const { textChunks, toolCalls } = collectParts(content?.parts, { value: 0 });
  const finishReason = mapFinishReason(first.finishReason);
  const { usage, usageMissing } = mapUsageMetadata(source.usageMetadata);
  return {
    content: textChunks.length > 0 ? textChunks.join('') : null,
    toolCalls,
    finishReason,
    usage,
    usageMissing,
  };
}

/**
 * 流式翻译器（任务 2.4）：持有一个跨帧递增的工具调用序号，保证同一流内合成 id 不冲突。
 * 每帧顺序固定：文本增量 → tool_call → finish → usage（usage 最后，回程把 usage 放末片）。
 *
 * 畸形帧（非 JSON 对象）返回空数组忽略——与 responses-translate 的上游 SSE 纪律一致，
 * 不向调用方透传上游垃圾帧；其余字段缺失按「无该分片」处理。
 */
export class GeminiStreamTranslator {
  private readonly toolCallOrdinal = { value: 0 };

  translateFrame(payload: unknown): PaygStreamChunk[] {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return [];
    }
    const source = payload as Record<string, unknown>;
    const chunks: PaygStreamChunk[] = [];
    const candidates = Array.isArray(source.candidates) ? source.candidates : [];
    const first =
      typeof candidates[0] === 'object' && candidates[0] !== null
        ? (candidates[0] as Record<string, unknown>)
        : undefined;

    if (first === undefined) {
      // 空 candidates：被安全拦截等（任务 2.4）。有 blockReason 或带 SAFETY 类 finishReason
      // 的帧产出 content_filter 终止分片；完全空壳帧只可能带 usage，交由下方 usage 分支。
      const promptFeedback =
        typeof source.promptFeedback === 'object' && source.promptFeedback !== null
          ? (source.promptFeedback as Record<string, unknown>)
          : undefined;
      if (typeof promptFeedback?.blockReason === 'string' && promptFeedback.blockReason.length > 0) {
        chunks.push({ kind: 'finish', finishReason: 'content_filter' });
      }
    } else {
      const content =
        typeof first.content === 'object' && first.content !== null
          ? (first.content as Record<string, unknown>)
          : undefined;
      const { textChunks, toolCalls } = collectParts(content?.parts, this.toolCallOrdinal);
      for (const delta of textChunks) chunks.push({ kind: 'text', delta });
      for (const toolCall of toolCalls) chunks.push({ kind: 'tool_call', toolCall });
      if (typeof first.finishReason === 'string') {
        chunks.push({ kind: 'finish', finishReason: mapFinishReason(first.finishReason) });
      }
    }

    if (source.usageMetadata !== undefined) {
      const { usage, usageMissing } = mapUsageMetadata(source.usageMetadata);
      chunks.push({ kind: 'usage', usage, usageMissing });
    }
    return chunks;
  }
}
