import { AppError } from '../errors.js';

/**
 * Responses 请求归一与字段策略（add-openai-responses-api tasks.md 1.1-1.6，design D2/D3/D5/D6）。
 *
 * 本文件全部是纯函数：不碰请求上下文、不写日志、不触网络、禁止修改入参。
 * 归一把 OpenAI Responses 请求体翻译为与 chat completions 共用的 canonical messages
 * （`{role:'system'|'user'|'assistant', content:string}`，文本拍平），并按三档策略处置
 * 请求字段（design D3 处置表）：
 * - 采样类字段：校验形状后接受，但受派发白名单冻结不透传 → `unappliedParams`（诚实标注）。
 * - 已知高级字段（tools/tool_choice/reasoning/text.format/include/parallel_tool_calls）：
 *   默认严格 400（`param` 点名首个越界字段）；`dropUnsupported` 开启时整字段丢弃 →
 *   `droppedFields`。开关是部署方显式兼容选择，不改变 input 内 part 的裁决。
 * - 无状态字段（store/previous_response_id）：显式越界一律 400，任何模式下不可丢弃
 *   （design D5：丢弃等于静默承诺状态能力）。
 * - 未知/扩展字段：容忍忽略，键名收集进 `ignoredFields` 供调用方 debug 日志（只记键名
 *   不记值，design D3 处置表），不转发、不报错（OpenAI 前向兼容）。
 *
 * 校验错误一律抛 `ResponsesInvalidRequestError`：400 带外码 `invalid_request`
 * （chat-dispatch 先例）+ `param` 字段路径（路由级 errorHandler 渲染进 OpenAI 信封）。
 */

/** canonical 消息：与 chat completions 共用的 OpenAI 形状（DispatchRoundRequest.messages 白名单内）。 */
export interface CanonicalMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** 归一校验错误：400 `invalid_request` + 违规字段路径（OpenAI 信封的 param）。 */
export class ResponsesInvalidRequestError extends AppError {
  /** 违规字段路径（如 `store`、`input[0].content[1].type`）；请求级问题为 null。 */
  readonly param: string | null;

  constructor(message: string, param: string | null = null) {
    super(message, { code: 'invalid_request', statusCode: 400 });
    this.name = 'ResponsesInvalidRequestError';
    this.param = param;
  }
}

/** 归一选项：兼容丢弃开关（config RESPONSES_COMPAT_DROP_UNSUPPORTED，默认 false 严格）。 */
export interface ResponsesNormalizeOptions {
  /** true 时可丢弃名单内高级字段整体移除并记入 droppedFields；false（默认）对越界字段 400。 */
  dropUnsupported: boolean;
}

/** 归一产物：canonical 消息 + 各字段清单（处理器写响应头与日志）。 */
export interface ResponsesNormalizeResult {
  /** 请求 model（准入 modelAuthGuard 已按 403 拒绝缺失；此处只做字符串兜底）。 */
  model: string;
  /** canonical chat messages：instructions 提升为首条 system，developer 归一为 system。 */
  messages: CanonicalMessage[];
  /** 流式开关（布尔校验后，缺省 false）。 */
  stream: boolean;
  /** 已接受但受派发白名单冻结未透传的采样字段名（排序稳定，处理器写 x-jupiter-unapplied-params）。 */
  unappliedParams: string[];
  /** 兼容开关丢弃的高级字段名（排序稳定，处理器写 x-jupiter-dropped-fields）。 */
  droppedFields: string[];
  /** 容忍忽略的未知/扩展字段键名（只记键名，debug 日志用）。 */
  ignoredFields: string[];
}

/** message item 的一期支持角色（developer 归一为 system）。 */
const MESSAGE_ROLES: ReadonlySet<string> = new Set(['user', 'assistant', 'system', 'developer']);

/** 一期支持的 content part 类型（文本两类；其余归 multimodal 后续 change）。 */
const TEXT_PART_TYPES: ReadonlySet<string> = new Set(['input_text', 'output_text']);

/** 采样类字段（校验后接受、不透传）：处置表第一档。 */
const SAMPLING_FIELDS = [
  'temperature',
  'top_p',
  'max_output_tokens',
  'stop',
  'seed',
  'presence_penalty',
  'frequency_penalty',
] as const;

/** 已知高级字段（识别不执行）：处置表第二档；顺序即严格模式 param 点名的优先序。 */
const ADVANCED_FIELD_ORDER = [
  'tools',
  'tool_choice',
  'reasoning',
  'text',
  'include',
  'parallel_tool_calls',
] as const;

/** 归一已消费/已显式处置的请求键；其余键进 ignoredFields（容忍忽略）。 */
const CONSUMED_FIELDS: ReadonlySet<string> = new Set([
  'model',
  'input',
  'instructions',
  'stream',
  'store',
  'previous_response_id',
  ...SAMPLING_FIELDS,
  ...ADVANCED_FIELD_ORDER,
  'background',
  'metadata',
  'user',
  'prompt_cache_key',
  'safety_identifier',
]);

/** 请求体守卫：必须是 JSON object（数组/标量/缺失一律 400，param null）。 */
function guardBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ResponsesInvalidRequestError('request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}

/** 可选字段存在判定：undefined/null 视为缺省（OpenAI 显式 null 等价未设置）。 */
function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** 无状态裁决（design D5）：store 仅缺省/null/false；previous_response_id 仅 null/缺省/空串。 */
function guardStatelessFields(body: Record<string, unknown>): void {
  const store = body.store;
  // 缺省/null 均按 false（OpenAI 客户端惯例：显式 null 等价未设置）。
  if (store !== undefined && store !== null && store !== false) {
    if (store === true) {
      throw new ResponsesInvalidRequestError(
        'this endpoint is a stateless text subset: only store:false is supported; ' +
          'replay the full conversation history in input instead of relying on server-side storage',
        'store',
      );
    }
    throw new ResponsesInvalidRequestError('store must be a boolean (only false is supported)', 'store');
  }
  const previousResponseId = body.previous_response_id;
  if (previousResponseId === undefined || previousResponseId === null) return;
  if (typeof previousResponseId !== 'string') {
    throw new ResponsesInvalidRequestError(
      'previous_response_id must be a string; server-side response chaining is not supported',
      'previous_response_id',
    );
  }
  if (previousResponseId.trim() !== '') {
    throw new ResponsesInvalidRequestError(
      'server-side response chaining is not supported: responses are not stored; ' +
        'replay the full conversation history in input',
      'previous_response_id',
    );
  }
}

/** instructions 守卫（D2.6）：非空字符串提升为首条 system；非字符串（null 除外）400。 */
function guardInstructions(body: Record<string, unknown>): string | null {
  const instructions = body.instructions;
  if (!isPresent(instructions)) return null;
  if (typeof instructions !== 'string') {
    throw new ResponsesInvalidRequestError('instructions must be a string', 'instructions');
  }
  const trimmed = instructions.trim();
  return trimmed === '' ? null : trimmed;
}

/** 单条 message item 的 content 归一：字符串直接采用；parts 数组取文本两类拼接（D2.5）。 */
function normalizeItemContent(item: Record<string, unknown>, itemIndex: number): string {
  const content = item.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const [partIndex, part] of content.entries()) {
      if (typeof part !== 'object' || part === null) {
        throw new ResponsesInvalidRequestError(
          `input[${itemIndex}].content[${partIndex}] must be a content part object`,
          `input[${itemIndex}].content[${partIndex}]`,
        );
      }
      const partType = (part as { type?: unknown }).type;
      if (typeof partType === 'string' && TEXT_PART_TYPES.has(partType)) {
        const text = (part as { text?: unknown }).text;
        if (typeof text !== 'string' || text.trim() === '') continue;
        texts.push(text.trim());
        continue;
      }
      // 非文本 part（input_image/input_file/音频等）与未知 part：任何模式都 400（D6——
      // 它们位于必须归一的 input 内，丢弃会改写用户消息语义），归属 multimodal 后续 change。
      const typeLabel = typeof partType === 'string' ? `'${partType}'` : String(partType);
      throw new ResponsesInvalidRequestError(
        `unsupported content part type ${typeLabel} at input[${itemIndex}].content[${partIndex}]: ` +
          'this endpoint is a text-only subset; image/file parts belong to a later multimodal change',
        `input[${itemIndex}].content[${partIndex}].type`,
      );
    }
    return texts.join('\n');
  }
  throw new ResponsesInvalidRequestError(
    `input[${itemIndex}].content must be a string or an array of content parts`,
    `input[${itemIndex}].content`,
  );
}

/** input 归一（D2）：字符串 → 单条 user；item 数组逐项；产出 canonical 消息（禁止修改入参）。 */
function normalizeInput(input: unknown): CanonicalMessage[] {
  if (typeof input === 'string') {
    return [{ role: 'user', content: input }];
  }
  if (!Array.isArray(input)) {
    throw new ResponsesInvalidRequestError(
      'input is required and must be a string or an array of input items',
      'input',
    );
  }
  const messages: CanonicalMessage[] = [];
  for (const [index, item] of input.entries()) {
    if (typeof item !== 'object' || item === null) {
      throw new ResponsesInvalidRequestError(`input[${index}] must be an object`, `input[${index}]`);
    }
    const record = item as Record<string, unknown>;
    const itemType = record.type;
    // message item：type 显式 'message'，或缺省 type 但具备 role/content（宽容处理，D2.3）。
    const isMessageItem = itemType === 'message' || (itemType === undefined && isPresent(record.role));
    if (!isMessageItem) {
      const typeLabel = typeof itemType === 'string' ? `'${itemType}'` : String(itemType);
      throw new ResponsesInvalidRequestError(
        `unsupported input item type ${typeLabel} at input[${index}]: ` +
          'this stateless text subset only accepts message items; ' +
          'function/reasoning item types belong to later changes',
        'input',
      );
    }
    const role = record.role;
    if (typeof role !== 'string' || !MESSAGE_ROLES.has(role)) {
      throw new ResponsesInvalidRequestError(
        `input[${index}].role must be one of user/assistant/system/developer`,
        `input[${index}].role`,
      );
    }
    messages.push({
      role: role === 'developer' ? 'system' : (role as CanonicalMessage['role']),
      content: normalizeItemContent(record, index),
    });
  }
  return messages;
}

/** 采样类字段校验（D3）：非法值 400 且 param 为字段名；合法出现的字段进 unappliedParams。 */
function normalizeSamplingFields(body: Record<string, unknown>): string[] {
  const unapplied: string[] = [];
  for (const field of SAMPLING_FIELDS) {
    const value = body[field];
    if (!isPresent(value)) continue;
    assertSamplingValue(field, value);
    unapplied.push(field);
  }
  return unapplied.sort();
}

function assertSamplingValue(field: (typeof SAMPLING_FIELDS)[number], value: unknown): void {
  const invalid = (message: string): never => {
    throw new ResponsesInvalidRequestError(message, field);
  };
  switch (field) {
    case 'temperature':
    case 'presence_penalty':
    case 'frequency_penalty': {
      const min = field === 'temperature' ? 0 : -2;
      const max = field === 'temperature' ? 2 : 2;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        invalid(`${field} must be a number in [${min}, ${max}]`);
      }
      return;
    }
    case 'top_p':
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        invalid('top_p must be a number in [0, 1]');
      }
      return;
    case 'max_output_tokens':
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
        invalid('max_output_tokens must be a positive integer');
      }
      return;
    case 'seed':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        invalid('seed must be an integer');
      }
      return;
    case 'stop': {
      const isNonEmptyString = typeof value === 'string' && value.trim() !== '';
      const isStringArray =
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((entry) => typeof entry === 'string' && entry.trim() !== '');
      if (!isNonEmptyString && !isStringArray) {
        invalid('stop must be a non-empty string or a non-empty array of strings');
      }
      return;
    }
  }
}

/** 高级字段生效值判定（D6）：undefined/null/空容器/默认关闭值视为未出现。 */
function advancedFieldPresent(field: (typeof ADVANCED_FIELD_ORDER)[number], body: Record<string, unknown>): boolean {
  const value = body[field];
  if (!isPresent(value)) return false;
  switch (field) {
    case 'tools':
      return Array.isArray(value) && value.length > 0;
    case 'include':
      return Array.isArray(value) && value.length > 0;
    case 'parallel_tool_calls':
      return value === true;
    case 'tool_choice':
      return true;
    case 'reasoning':
      return typeof value === 'object' && Object.keys(value as object).length > 0;
    case 'text': {
      if (typeof value !== 'object') return true;
      const format = (value as { format?: unknown }).format;
      return isPresent(format);
    }
  }
}

/** 高级字段越界的精确 param 路径（design D6：如 tools[0].type、text.format、reasoning.effort）。 */
function advancedFieldParam(field: (typeof ADVANCED_FIELD_ORDER)[number], body: Record<string, unknown>): string {
  switch (field) {
    case 'tools': {
      const tools = body.tools;
      const first = Array.isArray(tools) ? tools[0] : undefined;
      const firstType =
        typeof first === 'object' && first !== null ? (first as { type?: unknown }).type : undefined;
      return typeof firstType === 'string' ? `tools[0].type` : 'tools';
    }
    case 'reasoning':
      return isPresent((body.reasoning as { effort?: unknown } | null)?.effort) ? 'reasoning.effort' : 'reasoning';
    case 'text':
      return 'text.format';
    default:
      return field;
  }
}

/** 工具类型的调用方可读标签（message 点名类型，D6；类型判别词非敏感内容）。 */
function firstToolTypeLabel(body: Record<string, unknown>): string {
  const tools = body.tools;
  const first = Array.isArray(tools) ? tools[0] : undefined;
  const firstType =
    typeof first === 'object' && first !== null ? (first as { type?: unknown }).type : undefined;
  return typeof firstType === 'string' ? `'${firstType}'` : String(firstType);
}

/**
 * 高级字段处置（D6）：严格模式对首个越界字段 400；开关模式整字段移除并记 droppedFields。
 * 顺序按 ADVANCED_FIELD_ORDER，保证 param 点名的「首个越界字段」确定。
 */
function applyAdvancedFieldPolicy(
  body: Record<string, unknown>,
  options: ResponsesNormalizeOptions,
): string[] {
  const dropped: string[] = [];
  for (const field of ADVANCED_FIELD_ORDER) {
    if (!advancedFieldPresent(field, body)) continue;
    if (!options.dropUnsupported) {
      const param = advancedFieldParam(field, body);
      const detail =
        field === 'tools'
          ? `tool execution is not supported in this text-only subset (first tool type ${firstToolTypeLabel(body)})`
          : `${field} is recognized but not supported in this text-only subset`;
      throw new ResponsesInvalidRequestError(`${param}: ${detail}`, param);
    }
    dropped.push(field);
  }
  return dropped.sort();
}

/** 归一主入口：body（已由 Fastify JSON 解析）→ canonical 请求（D2/D3/D5/D6 全量校验）。 */
export function normalizeResponsesRequest(
  body: unknown,
  options: ResponsesNormalizeOptions,
): ResponsesNormalizeResult {
  const record = guardBody(body);
  // 无状态裁决最先（D5）：这两类在任何模式下都拒绝，优先给出确定语义的错误。
  guardStatelessFields(record);
  const instructions = guardInstructions(record);
  const messages = normalizeInput(record.input);
  // 归一后无文本 → 400（D2.8）。
  if (messages.length === 0 || messages.every((message) => message.content.trim() === '')) {
    throw new ResponsesInvalidRequestError(
      'input must contain at least one message with non-blank text',
      'input',
    );
  }
  if (instructions !== null) {
    messages.unshift({ role: 'system', content: instructions });
  }
  const stream = record.stream;
  if (stream !== undefined && stream !== null && typeof stream !== 'boolean') {
    throw new ResponsesInvalidRequestError('stream must be a boolean', 'stream');
  }
  const unappliedParams = normalizeSamplingFields(record);
  const droppedFields = applyAdvancedFieldPolicy(record, options);
  const ignoredFields = Object.keys(record)
    .filter((key) => !CONSUMED_FIELDS.has(key))
    .sort();
  const model = typeof record.model === 'string' ? record.model : '';
  return {
    model,
    messages,
    stream: stream === true,
    unappliedParams,
    droppedFields,
    ignoredFields,
  };
}
