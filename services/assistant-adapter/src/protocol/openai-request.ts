/**
 * OpenAI 请求校验与 streamAssist v1 请求构造（assistant-adapter Task 3）。
 *
 * 来源（task-3-brief.md 与裁决口径）：
 * - OpenAI /v1/chat/completions 请求体先用 Zod 做结构解析，字段级校验给出
 *   精确 message，失败一律抛 AdapterError(kind='invalid_request')；
 * - queryText 拼接照 POC resolve_session_and_delta：多于一条消息时按
 *   `[ROLE]: text` 段空行连接（system 也作为段、角色标 [SYSTEM]），单条消息
 *   直接用文本；文本为空的消息跳段；全部为空回退 POC 固定文本「继续」；
 * - buildStreamAssistPayload 只含 query.text 与按需 generationSpec.modelId
 *   （modelMap 值非空才发），不含 assistSkippingMode、input、session、fileIds；
 * - systemPrompt 单独记录首条 system 文本供会话键摘要（Task 6 消费），
 *   空 system（空串/纯空白）视为 null；
 * - 不支持参数 tools/tool_choice/functions/response_format 出现即点名拒绝；
 *   image_url 等多模态分片拒绝；unknown 顶层字段宽容放行；
 * - 丢弃模式（config.dropUnsupportedParams）：上述四个参数不再拒绝，记入
 *   droppedParams 后放行。后续解析本就不读取它们，等价于丢弃。供 agent 类客户端
 *   （每次请求都带 tools）使用，本服务仍不具备函数调用能力。
 */

import { KEY_COMPONENT_PATTERN } from '@jupiter/contracts';
import { z } from 'zod';

import type { AdapterConfig } from '../config.js';
import { AdapterError } from '../errors.js';

/** parseChatRequest 产出的规范化请求，供 payload 构造与会话键计算消费。 */
export interface ChatRequest {
  /** 已通过 modelMap 校验的模型名。 */
  model: string;
  /** 送上游 streamAssist 的 query.text。 */
  queryText: string;
  /** 首条 system 文本；无 system 或文本为空（空串/纯空白）时为 null。 */
  systemPrompt: string | null;
  /** 首条 role=user 消息文本；没有 user 消息时为空串。 */
  firstUserMessage: string;
  /** OpenAI user 字段通过键组件校验后的显式会话标识。 */
  explicitSessionId: string | null;
  /** stream 缺省 false。 */
  stream: boolean;
  /** 丢弃模式下被丢弃的不支持参数名，按下方清单顺序；无丢弃或未开丢弃模式时为空数组。 */
  droppedParams: string[];
}

/** streamAssist v1 请求体形态：只含 query 与按需 generationSpec。 */
export interface StreamAssistPayload {
  query: { text: string };
  generationSpec?: { modelId: string };
}

/** 会话摘要输入（Task 6 消费）：只含摘要源两个字段，不含正文以外的请求内容。 */
export interface DigestInputs {
  systemPrompt: string | null;
  firstUserMessage: string;
}

/** 出现即拒绝的不支持参数：message 点名参数名，便于调用方修正。 */
const UNSUPPORTED_TOP_LEVEL_PARAMS: readonly string[] = [
  'tools',
  'tool_choice',
  'functions',
  'response_format',
];

/** POC 在全部消息文本为空时使用的固定 query 文本。 */
const EMPTY_QUERY_FALLBACK = '继续';

/**
 * model_not_allowed 回显长度上限（阶段一加固 e 项）：model 是调用方任意输入，
 * 回显进 detail（对外 message 与日志同源）前截到 64 字符加省略号，
 * 防超长模型名撑爆错误体与日志行。
 */
const MODEL_ECHO_MAX_LENGTH = 64;

/** model_not_allowed 的回显文本：超过 64 字符截断加省略号，否则原样。 */
function modelEcho(model: string): string {
  return model.length > MODEL_ECHO_MAX_LENGTH
    ? `${model.slice(0, MODEL_ECHO_MAX_LENGTH)}…`
    : model;
}

/** 构造 invalid_request 错误；detail 在 AdapterError 构造时自动脱敏。 */
function invalidRequest(detail: string): AdapterError {
  return new AdapterError({ kind: 'invalid_request', detail });
}

/**
 * 顶层信封与消息骨架：宽松结构（任意对象 / 对象数组），字段级校验由
 * parseChatRequest 手工完成，保证 message 精确点名问题字段。
 */
const EnvelopeSchema = z.record(z.string(), z.unknown());
const MessageListSchema = z.array(z.record(z.string(), z.unknown()));

/**
 * 提取单条消息文本：字符串 content 原样返回；分片数组只保留 text 段
 * （空段过滤）后以换行连接；content 缺失或为 null 视为空文本。
 * 非 text 分片（image_url 等多模态）点名具体分片类型后拒绝。
 */
function extractMessageText(content: unknown): string {
  if (content === undefined || content === null) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    throw invalidRequest('message content must be a string or an array of content parts');
  }
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw invalidRequest('content part must be an object with a string type');
    }
    const part = item as Record<string, unknown>;
    const partType = part['type'];
    if (typeof partType !== 'string') {
      throw invalidRequest('content part must be an object with a string type');
    }
    if (partType !== 'text') {
      throw invalidRequest(`unsupported content part type: ${partType}`);
    }
    const text = part['text'];
    if (text !== undefined && typeof text !== 'string') {
      throw invalidRequest('text content part field must be a string');
    }
    parts.push(text ?? '');
  }
  // POC：段内只保留非空 text 段，换行连接。
  return parts.filter((part) => part.length > 0).join('\n');
}

/**
 * 解析 OpenAI chat completions 请求体。
 * 结构解析用 Zod；字段级校验按白名单执行，任一失败抛
 * AdapterError(kind='invalid_request')，message 点名具体问题。
 */
export function parseChatRequest(body: unknown, config: AdapterConfig): ChatRequest {
  const envelope = EnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    throw invalidRequest('request body must be a JSON object');
  }
  const fields = envelope.data;

  // model：必填字符串，且必须在 modelMap 白名单内，否则按 model_not_allowed 拒绝。
  const model = fields['model'];
  if (typeof model !== 'string' || model.length === 0) {
    throw invalidRequest('model field is required and must be a non-empty string');
  }
  // 用 hasOwn 而非 in：避免原型链键（如 toString）被误判为合法模型。
  // 白名单未命中走受控错误（tasks 4.2）：403 + 对外码 model_not_allowed，
  // 与 seat-router 准入拒绝同码同状态；其余结构非法仍是 invalid_request 400。
  if (!Object.hasOwn(config.modelMap, model)) {
    throw new AdapterError({ kind: 'model_not_allowed', detail: `model_not_allowed: ${modelEcho(model)}` });
  }

  // messages：必填非空数组，元素必须是对象；缺字段与空数组共用一条语义。
  const messagesResult = MessageListSchema.safeParse(fields['messages']);
  if (!messagesResult.success || messagesResult.data.length === 0) {
    throw invalidRequest('messages field is required and must be a non-empty array of message objects');
  }
  const messages = messagesResult.data;

  // 不支持参数（undefined 视为未出现，null 也算出现）：缺省点名拒绝；
  // 丢弃模式只记录，后续解析不读取它们，等价于丢弃。
  const unsupported = UNSUPPORTED_TOP_LEVEL_PARAMS.filter((name) => fields[name] !== undefined);
  if (unsupported.length > 0 && !config.dropUnsupportedParams) {
    throw invalidRequest(`unsupported parameter: ${unsupported[0]}`);
  }

  // user：显式会话标识，必须满足键组件模式（禁止 `:` 等分隔符）；null 视为未提供。
  let explicitSessionId: string | null = null;
  const userField = fields['user'];
  if (userField !== undefined && userField !== null) {
    if (typeof userField !== 'string' || !KEY_COMPONENT_PATTERN.test(userField)) {
      throw invalidRequest('user field must be a key component matching /^[A-Za-z0-9._-]{1,64}$/');
    }
    explicitSessionId = userField;
  }

  // stream：可选布尔，缺省 false。
  const streamField = fields['stream'];
  if (streamField !== undefined && typeof streamField !== 'boolean') {
    throw invalidRequest('stream field must be a boolean when present');
  }

  // 逐条提取文本：首条 system 与首条 user 只取一次（用 seen 标记，空文本不回看后续）。
  let systemPrompt: string | null = null;
  let systemSeen = false;
  let firstUserMessage = '';
  let firstUserSeen = false;
  const segments: string[] = [];
  // POC 规则：消息多于一条时所有非空段都加 `[ROLE]: ` 前缀，单条消息直接用文本。
  const useRolePrefix = messages.length > 1;

  for (const message of messages) {
    const role = message['role'];
    if (typeof role !== 'string' || role.length === 0) {
      throw invalidRequest('message role is required and must be a non-empty string');
    }
    const text = extractMessageText(message['content']);

    if (role === 'system' && !systemSeen) {
      systemSeen = true;
      systemPrompt = text.trim().length > 0 ? text : null;
    }
    if (role === 'user' && !firstUserSeen) {
      firstUserSeen = true;
      firstUserMessage = text;
    }

    if (text.length > 0) {
      segments.push(useRolePrefix ? `[${role.toUpperCase()}]: ${text}` : text);
    }
  }

  // POC：段落空行连接后整体 trim，全空回退固定文本「继续」。
  const joined = segments.join('\n\n').trim();
  const queryText = joined.length > 0 ? joined : EMPTY_QUERY_FALLBACK;

  return {
    model,
    queryText,
    systemPrompt,
    firstUserMessage,
    explicitSessionId,
    stream: streamField === true,
    droppedParams: unsupported,
  };
}

/**
 * 构造 streamAssist v1 请求体：只含 query.text，modelMap 值非空时附加
 * generationSpec.modelId；绝不携带 assistSkippingMode、input、session、fileIds。
 */
export function buildStreamAssistPayload(req: ChatRequest, config: AdapterConfig): StreamAssistPayload {
  const payload: StreamAssistPayload = { query: { text: req.queryText } };
  const modelId = config.modelMap[req.model];
  if (modelId !== undefined && modelId.length > 0) {
    payload.generationSpec = { modelId };
  }
  return payload;
}

/** 抽取会话摘要输入：首条 system 文本与首条 user 消息，供 Task 6 计算会话键。 */
export function extractDigestInputs(req: ChatRequest): DigestInputs {
  return { systemPrompt: req.systemPrompt, firstUserMessage: req.firstUserMessage };
}
