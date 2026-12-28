/**
 * PAYG 官方 API provider 端口与规范化类型（add-payg-fallback-guard tasks 2.1，design 3.2/5.4）。
 *
 * 端口（OfficialApiProvider）把「向付费官方上游发一次推理调用」抽象成两个动作：
 * - generate：非流式单次调用，返回 CanonicalPaygResponse（OpenAI chat.completion 形态的
 *   规范化产物，编排器再经 SSE/JSON 回程 sink 写给调用方）；
 * - stream：流式调用，返回 PaygStreamChunk 异步序列（每帧 Gemini GenerateContentResponse
 *   经 response-translate 拆成增量分片，见 response-translate.ts 头注释）。
 *
 * 类型纪律（design 3.2）：
 * - 本文件纯类型加一个错误类，零 fastify/pg/Redis 依赖；编排器与 provider 实现都只认本端口。
 * - ProviderResultClass 是有界枚举（字符串字面量联合）：错误分类只落这五类，指标标签
 *   `jupiter_payg_fallback_total{result=...}` 与台账 error_class 只取其中值，绝不透传
 *   上游原始错误串。
 * - Secret 红线（design 8.1）：凭据真值绝不进本端口——ProviderCallContext.credentialRef
 *   只携带 Secret 键引用名（如 'secret:seat-router-secret/GEMINI_API_KEY'）供台账/审计
 *   记录出处；apiKey 由 provider 构造函数注入，不出现在请求 URL、错误与任何类型字段。
 */

/** provider 错误五分类（有界枚举，design 3.2/任务 2.5）。对外映射：invalid_request→400，auth/rate/error→502，timeout→504。 */
export const PROVIDER_RESULT_CLASS_VALUES = [
  'invalid_request',
  'provider_auth_error',
  'provider_rate_limited',
  'provider_error',
  'provider_timeout',
] as const;
export type ProviderResultClass = (typeof PROVIDER_RESULT_CLASS_VALUES)[number];

/**
 * PAYG provider 类型化错误。
 *
 * 脱敏纪律（design 8.1、任务 2.5）：message 只含分类与状态码，绝不上游响应体原文、
 * 含 key 的 URL query、Authorization 头；上游 body 中的 error.message 字段只在构造时
 * 经保守净化（见 gemini-dev-provider.ts 的 sanitizeUpstreamErrorDetail）后以 detail
 * 字段携带，供 debug 日志，绝不进调用方响应体。
 */
export class PaygProviderError extends Error {
  readonly resultClass: ProviderResultClass;
  /** 上游 HTTP 状态码；本地构造的错误（超时/网络/映射拒绝）缺省。 */
  readonly httpStatus?: number;
  /** 上游 error.message 经保守净化与截断后的片段；缺省不携带。 */
  readonly detail?: string;

  constructor(resultClass: ProviderResultClass, message: string, httpStatus?: number, detail?: string) {
    super(message);
    this.name = 'PaygProviderError';
    this.resultClass = resultClass;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
    if (detail !== undefined) this.detail = detail;
  }
}

/** OpenAI finish_reason 口径的终态（规范化映射见 response-translate.ts）。 */
export type CanonicalFinishReason = 'stop' | 'length' | 'content_filter' | 'tool_calls';

/** 白名单生成参数（design 5.4：temperature/max_tokens/top_p/stop 四项，其余参数不进本端口）。 */
export interface CanonicalPaygGenerationParams {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  /** 字符串或字符串数组；翻译为 Gemini stopSequences。 */
  stop?: string | readonly string[];
}

/**
 * 一次付费调用的规范化输入（OpenAI chat completions 形态，任务 2.1）。
 *
 * - messages/tools 是调用方（编排器）传入的原始 OpenAI 结构（unknown 宽类型），由
 *   request-translate 翻译为 Gemini contents/functionDeclarations，未支持形态在翻译时
 *   丢弃并计入 droppedFields，绝不透传未知字段到付费上游。
 * - modelPattern 是 policy.allowed_models 命中的内部模型 pattern（台账/指标标签用）；
 *   requestedModel 是客户端原始模型串，只参与映射表精确查找，绝不进 URL 路径；
 *   实际请求 Google 的模型名由 resolveMappedModel 从 modelMap 严格解析（design 3.2）。
 * - 超时与取消不在本类型：AbortSignal/timeoutMs 由 ProviderCallContext 携带。
 */
export interface CanonicalPaygRequest {
  /** 授权面内部模型 pattern（policy.allowed_models 命中项）；映射查找第一优先键。 */
  modelPattern: string;
  /** 客户端原始模型串；仅作映射表第二优先查找键，绝不拼进 URL。 */
  requestedModel: string;
  /** policy.model_map 快照（内部模型名 → Google 模型名）；未命中即拒绝兜底。 */
  modelMap: Record<string, string>;
  /** OpenAI chat messages 数组原样（宽类型，翻译时逐条判别）。 */
  messages: readonly unknown[];
  /** 流式开关：与调用的方法一致性由编排器保证，端口按方法语义执行。 */
  stream: boolean;
  /** 白名单生成参数；白名单外参数在编排器规范化时丢弃，不进本类型。 */
  generation: CanonicalPaygGenerationParams;
  /** OpenAI tools 数组原样；仅 function 工具翻译为 functionDeclarations。 */
  tools?: readonly unknown[];
}

/** 台账直采五字段 usage（design 7.3 官方 token 组）。 */
export interface CanonicalPaygUsage {
  promptTokens: number | null;
  candidatesTokens: number | null;
  thoughtsTokens: number | null;
  cachedTokens: number | null;
  totalTokens: number | null;
}

/** 规范化工具调用：id 按 functionCall.name+index 合成（稳定规则见 response-translate.ts）。 */
export interface CanonicalPaygToolCall {
  id: string;
  name: string;
  /** Gemini functionCall.args 序列化的 JSON 串（OpenAI tool_calls 形态）。 */
  argumentsJson: string;
}

/**
 * 非流式规范化输出（OpenAI chat.completion 的 message 骨架 + 诚实 usage）。
 *
 * usage 语义（任务 2.4）：usageMetadata 存在时逐字段映射（缺失子字段为 null，绝不写零
 * 冒充）；整个 usageMetadata 缺失时 usage=null 且 usageMissing=true，编排器按失败/缺失
 * 语义结算台账，不伪造数字。
 */
export interface CanonicalPaygResponse {
  /** assistant 文本（全部 text parts 拼接）；无文本为 null（纯工具调用等）。 */
  content: string | null;
  toolCalls: readonly CanonicalPaygToolCall[];
  finishReason: CanonicalFinishReason;
  usage: CanonicalPaygUsage | null;
  /** usageMetadata 缺失标记：true 时 usage 恒为 null（诚实缺失，不冒充零值）。 */
  usageMissing: boolean;
}

/**
 * 流式分片（任务 2.1）。一帧 Gemini GenerateContentResponse 可拆出多个分片，顺序固定：
 * 文本增量 → 工具调用 → 终止帧 → usage（usage 在最后，方便回程把 usage 放末片）。
 * Gemini SSE 无 [DONE] 哨兵，流以连接关闭结束——「流结束」由 AsyncIterable 耗尽表达，
 * 不设独立终止分片。
 */
export type PaygStreamChunk =
  | { kind: 'text'; delta: string }
  | { kind: 'tool_call'; toolCall: CanonicalPaygToolCall }
  | { kind: 'finish'; finishReason: CanonicalFinishReason }
  | { kind: 'usage'; usage: CanonicalPaygUsage | null; usageMissing: boolean };

/** 一次付费调用的上下文：关联标识、取消信号、超时预算与凭据引用（绝不带凭据真值）。 */
export interface ProviderCallContext {
  /** 本次付费尝试的台账 attempt_id（原 attempt 派生或新生成，design 5.3）。 */
  attemptId: string;
  /** 入站请求关联 ID，用于日志与台账串联。 */
  correlationId: string;
  /** 取消信号：客户端离开或编排器超时预算到期时 abort（含 provider 侧超时组合）。 */
  signal?: AbortSignal;
  /** 本 provider 调用的超时预算（毫秒）；PAYG_UPSTREAM_TIMEOUT_MS，须小于上游预算。 */
  timeoutMs: number;
  /** 凭据引用名（如 'secret:seat-router-secret/GEMINI_API_KEY'），只作台账/审计出处记录。 */
  credentialRef: string;
}

/** 官方 API provider 端口（design 3.2）。实现 MUST：单次 fetch、无内置重试、超时走 signal。 */
export interface OfficialApiProvider {
  /** 非流式单次调用。失败抛 PaygProviderError（resultClass 有界）。 */
  generate(req: CanonicalPaygRequest, ctx: ProviderCallContext): Promise<CanonicalPaygResponse>;
  /** 流式调用：成功返回分片异步序列；HTTP/连接级失败在首次 next 时抛 PaygProviderError。 */
  stream(req: CanonicalPaygRequest, ctx: ProviderCallContext): AsyncIterable<PaygStreamChunk>;
}
