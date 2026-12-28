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
 *
 * 工具调用模拟（add-adapter-tool-simulation design D2/D5/D6）：
 * - 模式解析 resolveToolSimulationMode(config, callerId)：开关开启且 caller 命中
 *   灰度名单才为 simulated；parseChatRequest 增加可选 options.callerId，
 *   app.ts 处理器传 request.caller.callerId，executor 传 input.callerId；
 * - 模拟生效且 tools 出现时，tools/tool_choice 从不支持参数清单中剔除、由模拟器
 *   消费（tool_choice:"none" 时同样不算丢弃，但不注入协议段）；functions 与
 *   response_format 维持原拒绝/丢弃行为；模拟关闭时本文件行为与 ea59a52 逐字一致；
 * - 模拟生效且 tool_choice 非 none 时：请求侧校验工具声明与历史回环
 *   （role:"tool" 的 tool_call_id 必须命中本轮 assistant tool_calls 派生的待匹配
 *   集合，孤儿/缺失/非法一律 400 且不调上游）；历史 assistant tool_calls 回编为
 *   围栏块、工具结果渲染为不可信数据段，协议段以固定首尾标记追加在 queryText
 *   末尾且不写入 systemPrompt（会话摘要输入不变，会话键不漂移）。
 */

import { KEY_COMPONENT_PATTERN } from '@jupiter/contracts';
import { z } from 'zod';

import type { AdapterConfig } from '../config.js';
import { resolveToolSimulationMode } from '../config.js';
import { AdapterError } from '../errors.js';
import {
  buildToolProtocolSegment,
  resolveToolChoice,
  validateToolDeclarations,
  type NormalizedToolDeclaration,
  type ToolChoiceResolution,
} from './tool-simulation/encode.js';
import { TOOL_CALL_ID_PATTERN } from './tool-simulation/grammar.js';
import { derivePendingToolCalls, renderAssistantToolCallBlock, renderToolResultSegment, validateHistoryToolCalls } from './tool-simulation/tool-result.js';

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
  /** 工具模拟模式结论（design D2）：模拟关闭恒 disabled，响应头据此标注。 */
  toolMode: 'simulated' | 'disabled';
  /**
   * 工具模拟生效上下文：仅在模拟生效、tools 出现且 tool_choice 非 none 时非 null
   * （此时响应解析要走流式状态机）。其余情形恒 null，请求/响应路径零差异。
   */
  toolContext: ToolContext | null;
}

/** 工具模拟生效时的请求侧上下文（校验后的清单、tool_choice 与待匹配映射）。 */
export interface ToolContext {
  /** 校验并规范化后的工具清单（仅 name/description/parameters）。 */
  tools: NormalizedToolDeclaration[];
  /** tool_choice 解析结果（none 不进入 ToolContext）。 */
  toolChoice: ToolChoiceResolution;
  /** 本轮声明的工具名集合（响应侧白名单）。 */
  declaredNames: ReadonlySet<string>;
  /**
   * 本轮 assistant 历史派生的待匹配 id -> 工具名映射（design D5）。
   * 仅在编码期消费；adapter 不保存任何跨请求状态。
   */
  pendingToolCalls: ReadonlyMap<string, string>;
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
 * 图像分片显式拒绝（add-multimodal-image-input tasks 3.2，探针结论 (c) 保守降级）：
 * 通道一在真实探针批准前是 text-only，image_url 分片一律 400
 * image_input_unsupported（显式 outboundCode），绝不剥离图片后继续 query.text
 * 成功。message 只含固定 reason 与分片序号，不含 URL/base64 原文。
 */
function imageReject(partIndex: number): AdapterError {
  return new AdapterError({
    kind: 'invalid_request',
    detail: `content part #${partIndex}: image input is not supported on this channel (text-only until the multimodal probe is approved)`,
    outboundCode: 'image_input_unsupported',
  });
}

/**
 * 提取单条消息文本：字符串 content 原样返回；分片数组只保留 text 段
 * （空段过滤）后以换行连接；content 缺失或为 null 视为空文本。
 * image_url 分片按 tasks 3.2 显式拒绝（400 image_input_unsupported）；
 * 其余非 text 分片点名具体分片类型后拒绝。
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
  for (let index = 0; index < content.length; index += 1) {
    const item = content[index];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw invalidRequest('content part must be an object with a string type');
    }
    const part = item as Record<string, unknown>;
    const partType = part['type'];
    if (typeof partType !== 'string') {
      throw invalidRequest('content part must be an object with a string type');
    }
    if (partType === 'image_url' || partType === 'input_image') {
      throw imageReject(index + 1);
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

/** parseChatRequest 的可选调用方上下文：callerId 决定工具模拟灰度结论。 */
export interface ParseChatRequestOptions {
  /** 准入链鉴权产出的 caller 标识；缺省视为不在灰度名单内。 */
  callerId?: string;
}

/**
 * 解析 OpenAI chat completions 请求体。
 * 结构解析用 Zod；字段级校验按白名单执行，任一失败抛
 * AdapterError(kind='invalid_request')，message 点名具体问题。
 * options.callerId 供工具模拟灰度判定（design D2）；不传时模拟恒关闭。
 */
export function parseChatRequest(
  body: unknown,
  config: AdapterConfig,
  options?: ParseChatRequestOptions,
): ChatRequest {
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

  // 工具模拟判定（design D2）：模拟生效且 tools 出现时，tools/tool_choice 由模拟器
  // 消费并从丢弃/拒绝清单剔除；声明非法立即 400（invalid_tool_schema /
  // schema_too_large / invalid_tool_choice），不调上游。
  const toolMode = resolveToolSimulationMode(config, options?.callerId);
  const toolsField = fields['tools'];
  const sim = config.toolSimulation;
  let toolContext: ToolContext | null = null;
  let toolsConsumedBySimulation = false;
  if (toolMode === 'simulated' && sim !== undefined && toolsField !== undefined) {
    const tools = validateToolDeclarations(toolsField, {
      maxTools: sim.maxTools,
      maxSchemaBytes: sim.maxSchemaBytes,
    });
    const declaredNames: ReadonlySet<string> = new Set(tools.map((tool) => tool.name));
    const toolChoice = resolveToolChoice(fields['tool_choice'], declaredNames);
    toolsConsumedBySimulation = true;
    // tool_choice:"none" 等同无工具路径：不注入协议段、不处理回环，
    // 但 tools/tool_choice 不算被丢弃（design D2）。
    if (toolChoice.kind !== 'none') {
      toolContext = {
        tools,
        toolChoice,
        declaredNames,
        pendingToolCalls: derivePendingToolCalls(messages),
      };
    }
  }

  // 不支持参数（undefined 视为未出现，null 也算出现）：缺省点名拒绝；
  // 丢弃模式只记录，后续解析不读取它们，等价于丢弃。
  // 模拟生效且 tools 出现时，tools/tool_choice 由模拟器消费，不再列入。
  const unsupported = UNSUPPORTED_TOP_LEVEL_PARAMS.filter(
    (name) =>
      fields[name] !== undefined
      && !(toolsConsumedBySimulation && (name === 'tools' || name === 'tool_choice')),
  );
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

  for (const [index, message] of messages.entries()) {
    const role = message['role'];
    if (typeof role !== 'string' || role.length === 0) {
      throw invalidRequest('message role is required and must be a non-empty string');
    }

    // 工具回环（design D5/D6）：role:"tool" 渲染为不可信数据段。
    // tool_call_id 必须非空、字符集合法且命中本轮 assistant tool_calls 派生的
    // 待匹配集合；孤儿/缺失/非法一律 400，不调用上游。
    if (toolContext !== null && role === 'tool') {
      const toolCallId = message['tool_call_id'];
      if (typeof toolCallId !== 'string' || !TOOL_CALL_ID_PATTERN.test(toolCallId)) {
        throw new AdapterError({
          kind: 'invalid_request',
          detail:
            'orphan_tool_message: tool_call_id is required and must match ^[A-Za-z0-9_-]{1,64}$',
          toolReason: 'orphan_tool_message',
        });
      }
      const pendingName = toolContext.pendingToolCalls.get(toolCallId);
      if (pendingName === undefined) {
        throw new AdapterError({
          kind: 'invalid_request',
          detail: `orphan_tool_message: tool_call_id "${toolCallId}" does not match any assistant tool_calls in this request`,
          toolReason: 'orphan_tool_message',
        });
      }
      segments.push(renderToolResultSegment(toolCallId, pendingName, extractMessageText(message['content'])));
      continue;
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

    // 历史 assistant tool_calls 回编（任务 3.3）：按 D1 围栏语法回编，
    // id 的关联由工具结果段的 tool_call_id 属性承担；content 为 null 的
    // 历史调用消息不产生空段。
    if (toolContext !== null && role === 'assistant' && message['tool_calls'] !== undefined) {
      const rawCalls = message['tool_calls'];
      const block = renderAssistantToolCallBlock(
        validateHistoryToolCalls(rawCalls, index).map((entry, callIndex) => {
          const fnRecord = ((rawCalls as Record<string, unknown>[])[callIndex]?.['function'] ?? {}) as Record<string, unknown>;
          return { name: entry.name, rawArguments: fnRecord['arguments'] as string };
        }),
      );
      const rendered = text.length > 0 ? `${text}\n\n${block}` : block;
      segments.push(useRolePrefix ? `[${role.toUpperCase()}]: ${rendered}` : rendered);
      continue;
    }

    if (text.length > 0) {
      segments.push(useRolePrefix ? `[${role.toUpperCase()}]: ${text}` : text);
    }
  }

  // POC：段落空行连接后整体 trim，全空回退固定文本「继续」。
  const joined = segments.join('\n\n').trim();
  let queryText = joined.length > 0 ? joined : EMPTY_QUERY_FALLBACK;
  // 协议段（design D2）：固定首尾标记，追加在 queryText 末尾；不写回 systemPrompt，
  // 会话摘要输入与关闭态一致，工具轮重发全量历史时会话键保持稳定。
  if (toolContext !== null) {
    queryText = `${queryText}\n\n${buildToolProtocolSegment(toolContext.tools, toolContext.toolChoice)}`;
  }

  return {
    model,
    queryText,
    systemPrompt,
    firstUserMessage,
    explicitSessionId,
    stream: streamField === true,
    droppedParams: unsupported,
    toolMode,
    toolContext,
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
