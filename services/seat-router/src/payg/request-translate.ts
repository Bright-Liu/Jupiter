import type { CanonicalPaygRequest } from './provider-types.js';
import { PaygProviderError } from './provider-types.js';

/**
 * OpenAI chat completions 请求面 → Gemini generateContent body 的纯函数翻译
 * （add-payg-fallback-guard tasks 2.2，design 5.4「响应翻译要点」）。
 *
 * 映射表（design 5.4）：
 * - role：assistant→model、user→user、system/developer→systemInstruction（多条合并）、
 *   tool 结果→functionResponse parts、assistant tool_calls→functionCall parts；
 * - tools：仅 type=function 翻译为 functionDeclarations，其余丢弃并计入丢弃清单；
 * - 生成参数：temperature/max_tokens/top_p/stop 四项白名单映射 generationConfig，
 *   白名单外参数在编排器规范化时已拦截，不进 CanonicalPaygRequest。
 *
 * 丢弃清单纪律（任务 2.2）：无法无损转换的输入（多模态 part、非 function 工具、
 * 悬空 tool 结果、解析失败的 arguments 等）只记录字段路径名（如 messages[0].content[1].type），
 * 绝不记录正文；调用方记 debug 日志。MUST NOT 透传未知字段到付费上游产生意外计费特性。
 *
 * 模型名映射（design 3.2）：resolveMappedModel 严格查映射表（先内部 pattern、后客户端
 * 原始模型串），未映射即抛 invalid_request；映射目标必须匹配 ^[a-z0-9.\-]+$，防止路径
 * 注入与越权模型。MUST NOT 把客户端原始模型串拼进 URL——provider 只把映射结果放进路径。
 */

/** Gemini 模型名白名单（design 3.2：映射目标限 [a-z0-9.\-]+）。 */
export const GEMINI_MODEL_NAME_PATTERN = /^[a-z0-9.\-]+$/;

/**
 * 严格模型映射：policyModelMap 先按授权内部 pattern 精确查找，未命中再按客户端原始
 * 模型串精确查找（映射表是平台配置，两把键都只做读查，不拼接）；仍未命中即拒绝兜底。
 *
 * 安全细节：用 hasOwnProperty 判存在，防 `__proto__`/`constructor` 等原型链键把
 * 非 string 值带出来；目标值必须是非空 string 且匹配白名单，双重拒绝。
 * 错误 message 只含内部 pattern（平台配置值），绝不携带客户端原始模型串。
 */
export function resolveMappedModel(
  policyModelMap: Record<string, string>,
  internalPattern: string,
  requestedModel: string,
): string {
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(policyModelMap, key);
  const mapped = has(internalPattern) ? policyModelMap[internalPattern] : has(requestedModel) ? policyModelMap[requestedModel] : undefined;
  if (typeof mapped !== 'string' || mapped.length === 0) {
    throw new PaygProviderError(
      'invalid_request',
      `payg model map has no entry for authorized pattern ${internalPattern}`,
    );
  }
  if (!GEMINI_MODEL_NAME_PATTERN.test(mapped)) {
    throw new PaygProviderError(
      'invalid_request',
      `payg model map target for pattern ${internalPattern} violates the allowed model name pattern`,
    );
  }
  return mapped;
}

/** buildGenerateContentBody 的产物：Gemini 请求体与被丢弃字段的路径名清单。 */
export interface GeminiRequestTranslation {
  body: Record<string, unknown>;
  droppedFields: string[];
}

/** Gemini content 形态（role: user|model）。 */
interface GeminiContent {
  role: 'user' | 'model';
  parts: Record<string, unknown>[];
}

/** Gemini functionResponse 的 response 字段只接受 JSON 对象：非对象值包一层 {result: …}。 */
function toFunctionResponseValue(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { result: raw };
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return { result: parsed ?? null };
}

/** OpenAI content（字符串或 parts 数组）→ Gemini text parts；非文本 part 丢弃并记路径。 */
function translateTextParts(content: unknown, path: string, dropped: string[]): Record<string, unknown>[] {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ text: content }] : [];
  }
  if (!Array.isArray(content)) {
    if (content !== undefined && content !== null) dropped.push(path);
    return [];
  }
  const parts: Record<string, unknown>[] = [];
  content.forEach((part, index) => {
    if (typeof part === 'string') {
      if (part.length > 0) parts.push({ text: part });
      return;
    }
    if (typeof part !== 'object' || part === null) {
      dropped.push(`${path}[${index}]`);
      return;
    }
    const typed = part as { type?: unknown; text?: unknown };
    if (typed.type === 'text' && typeof typed.text === 'string' && typed.text.length > 0) {
      parts.push({ text: typed.text });
      return;
    }
    // 一期官方兜底只保证文本与函数调用面：非文本 part（image_url 等）丢弃并计入清单。
    dropped.push(`${path}[${index}].type`);
  });
  return parts;
}

/** assistant tool_calls → functionCall parts；同时登记 tool_call_id→函数名供 tool 结果回填。 */
function translateToolCalls(
  toolCalls: unknown,
  path: string,
  dropped: string[],
  callIdToName: Map<string, string>,
): Record<string, unknown>[] {
  if (!Array.isArray(toolCalls)) {
    if (toolCalls !== undefined && toolCalls !== null) dropped.push(path);
    return [];
  }
  const parts: Record<string, unknown>[] = [];
  toolCalls.forEach((call, index) => {
    if (typeof call !== 'object' || call === null) {
      dropped.push(`${path}[${index}]`);
      return;
    }
    const typed = call as { type?: unknown; id?: unknown; function?: unknown };
    const fn =
      typeof typed.function === 'object' && typed.function !== null
        ? (typed.function as Record<string, unknown>)
        : undefined;
    const name = typeof fn?.name === 'string' ? fn.name : undefined;
    if (typed.type !== 'function' || fn === undefined || name === undefined) {
      dropped.push(`${path}[${index}].type`);
      return;
    }
    if (typeof typed.id === 'string' && typed.id.length > 0) {
      callIdToName.set(typed.id, name);
    }
    // OpenAI arguments 是 JSON 串，Gemini functionCall.args 要 JSON 对象：解析失败或
    // 非对象形态丢弃该调用（记路径），绝不发送半解析结果让上游产生意外行为。
    const rawArguments = typeof fn.arguments === 'string' ? fn.arguments.trim() : '';
    let args: Record<string, unknown> = {};
    if (rawArguments.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawArguments);
      } catch {
        dropped.push(`${path}[${index}].arguments`);
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        dropped.push(`${path}[${index}].arguments`);
        return;
      }
      args = parsed as Record<string, unknown>;
    }
    parts.push({ functionCall: { name, args } });
  });
  return parts;
}

/** system/developer 消息文本 → systemInstruction parts（多条消息合并）。 */
function collectSystemText(content: unknown, path: string, dropped: string[]): Record<string, unknown>[] {
  // system 消息同样可能夹带多模态 part：非文本丢弃，与 user 路径同一纪律。
  return translateTextParts(content, path, dropped);
}

export function buildGenerateContentBody(req: CanonicalPaygRequest): GeminiRequestTranslation {
  const dropped: string[] = [];
  const systemParts: Record<string, unknown>[] = [];
  const contents: GeminiContent[] = [];
  const callIdToName = new Map<string, string>();

  req.messages.forEach((message, index) => {
    const path = `messages[${index}]`;
    if (typeof message !== 'object' || message === null) {
      dropped.push(path);
      return;
    }
    const msg = message as { role?: unknown; content?: unknown; tool_calls?: unknown; tool_call_id?: unknown };
    const role = msg.role;

    if (role === 'system' || role === 'developer') {
      systemParts.push(...collectSystemText(msg.content, `${path}.content`, dropped));
      return;
    }

    if (role === 'user') {
      const parts = translateTextParts(msg.content, `${path}.content`, dropped);
      if (parts.length > 0) contents.push({ role: 'user', parts });
      return;
    }

    if (role === 'assistant') {
      const parts = translateTextParts(msg.content, `${path}.content`, dropped);
      parts.push(...translateToolCalls(msg.tool_calls, `${path}.tool_calls`, dropped, callIdToName));
      if (parts.length > 0) contents.push({ role: 'model', parts });
      return;
    }

    if (role === 'tool') {
      // OpenAI tool 结果只有 tool_call_id，Gemini functionResponse 需要函数名：从
      // 前面 assistant 消息的 tool_calls 回查；查不到属悬空结果，丢弃并记路径。
      const name = typeof msg.tool_call_id === 'string' ? callIdToName.get(msg.tool_call_id) : undefined;
      if (name === undefined) {
        dropped.push(`${path}.tool_call_id`);
        return;
      }
      const resultText =
        typeof msg.content === 'string'
          ? msg.content
          : translateTextParts(msg.content, `${path}.content`, dropped)
              .map((part) => String(part.text ?? ''))
              .join('\n');
      contents.push({
        role: 'user',
        parts: [{ functionResponse: { name, response: toFunctionResponseValue(resultText) } }],
      });
      return;
    }

    // 未知 role 整条丢弃（记路径，不记正文）。
    dropped.push(`${path}.role`);
  });

  // tools → functionDeclarations：仅 type=function 且有 name 的条目可翻译。
  const declarations: Record<string, unknown>[] = [];
  if (req.tools !== undefined) {
    if (!Array.isArray(req.tools)) {
      dropped.push('tools');
    } else {
      req.tools.forEach((tool, index) => {
        if (typeof tool !== 'object' || tool === null) {
          dropped.push(`tools[${index}]`);
          return;
        }
        const typed = tool as { type?: unknown; function?: unknown };
        const fn =
          typeof typed.function === 'object' && typed.function !== null
            ? (typed.function as Record<string, unknown>)
            : undefined;
        const name = typeof fn?.name === 'string' ? fn.name : undefined;
        if (typed.type !== 'function' || fn === undefined || name === undefined) {
          dropped.push(`tools[${index}].type`);
          return;
        }
        const declaration: Record<string, unknown> = { name };
        if (typeof fn.description === 'string') declaration.description = fn.description;
        if (typeof fn.parameters === 'object' && fn.parameters !== null) {
          declaration.parameters = fn.parameters;
        }
        declarations.push(declaration);
      });
    }
  }

  // 生成参数白名单映射：四项之外的参数不进 CanonicalPaygRequest，这里只做形态防御。
  const generationConfig: Record<string, unknown> = {};
  if (req.generation.temperature !== undefined) {
    if (Number.isFinite(req.generation.temperature)) generationConfig.temperature = req.generation.temperature;
    else dropped.push('generation.temperature');
  }
  if (req.generation.maxTokens !== undefined) {
    if (Number.isInteger(req.generation.maxTokens) && req.generation.maxTokens > 0) {
      generationConfig.maxOutputTokens = req.generation.maxTokens;
    } else dropped.push('generation.maxTokens');
  }
  if (req.generation.topP !== undefined) {
    if (Number.isFinite(req.generation.topP)) generationConfig.topP = req.generation.topP;
    else dropped.push('generation.topP');
  }
  if (req.generation.stop !== undefined) {
    const stops = (typeof req.generation.stop === 'string' ? [req.generation.stop] : [...req.generation.stop]).filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
    if (stops.length > 0) generationConfig.stopSequences = stops;
    else dropped.push('generation.stop');
  }

  const body: Record<string, unknown> = {};
  if (systemParts.length > 0) body.systemInstruction = { parts: systemParts };
  if (contents.length > 0) body.contents = contents;
  if (declarations.length > 0) body.tools = [{ functionDeclarations: declarations }];
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
  return { body, droppedFields: dropped };
}
