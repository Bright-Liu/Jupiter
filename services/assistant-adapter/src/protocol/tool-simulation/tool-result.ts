/**
 * 工具结果回环编码与注入隔离（add-adapter-tool-simulation design D5/D6）。
 *
 * 工具结果是不可信数据。三层防御：
 * 1. 边界标签：固定 [TOOL_RESULT ...] / <jupiter-untrusted-data> 包裹；
 * 2. JSON 字符串转义：正文 JSON.stringify 后把 < > U+2028 U+2029 编码为
 *    \uXXXX 形态，结果正文无法产生字面闭合标签或新的围栏标记；
 * 3. 属性校验：tool_call_id 与 name 插入属性前先过字符集校验，再做
 *    & < > " ' 五字符 XML 属性转义。
 *
 * 待匹配集合无状态：从本轮 messages 内 assistant 消息的 tool_calls[].id 派生，
 * 绝不使用服务端会话存储（design D5）。
 */

import { createHash } from 'node:crypto';

import { TOOL_CALL_ID_PATTERN, TOOL_NAME_PATTERN } from './grammar.js';
import { AdapterError } from '../../errors.js';

/** 工具结果数据段的边界标签。 */
export const UNTRUSTED_DATA_OPEN = '<jupiter-untrusted-data encoding="json-string">';
export const UNTRUSTED_DATA_CLOSE = '</jupiter-untrusted-data>';

/** 渲染后的单条工具结果段（含首尾标记行）。 */
export function renderToolResultSegment(toolCallId: string, toolName: string | null, content: string): string {
  const idAttribute = escapeXmlAttribute(toolCallId);
  const nameAttribute = toolName === null ? '' : ` name="${escapeXmlAttribute(toolName)}"`;
  return [
    `[TOOL_RESULT for tool_call_id="${idAttribute}"${nameAttribute}]`,
    UNTRUSTED_DATA_OPEN,
    escapeJsonStringForUntrustedData(content),
    UNTRUSTED_DATA_CLOSE,
    '[/TOOL_RESULT]',
  ].join('\n');
}

/**
 * 不可信正文转义：JSON.stringify（转义引号、反斜杠与控制字符）后把
 * < > U+2028 U+2029 替换为 \uXXXX 形态，使伪造闭合标签、伪造围栏与
 * 伪系统指令只能作为 JSON 字符串数据存在（design D6）。
 */
export function escapeJsonStringForUntrustedData(text: string): string {
  return JSON.stringify(text)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * XML 属性转义：& < > " ' 五字符（design D6）。调用方必须先做字符集校验，
 * 本函数是第二层（校验遗漏时仍无法突破属性边界）。
 */
export function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * 校验历史 assistant 消息携带的 tool_calls（design D5）：
 * 每项必须是对象，type 缺省或为 "function"，id 为非空字符串且匹配
 * ^[A-Za-z0-9_-]{1,64}$，function.name 匹配工具名白名单字符集，
 * function.arguments 为包含合法 JSON 的字符串。非法一律 400（调用上游前）。
 * 返回 id -> function.name 映射条目。
 */
export function validateHistoryToolCalls(
  toolCalls: unknown,
  messageIndex: number,
): { id: string; name: string }[] {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    throw invalidRequest(`invalid tool_calls on assistant message at index ${messageIndex}: must be a non-empty array`);
  }
  const entries: { id: string; name: string }[] = [];
  for (const item of toolCalls) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw invalidRequest(`invalid tool_calls entry on assistant message at index ${messageIndex}: must be an object`);
    }
    const record = item as Record<string, unknown>;
    const type = record['type'];
    if (type !== undefined && type !== 'function') {
      throw invalidRequest(`invalid tool_calls entry on assistant message at index ${messageIndex}: only type "function" is supported`);
    }
    const id = record['id'];
    if (typeof id !== 'string' || !TOOL_CALL_ID_PATTERN.test(id)) {
      throw invalidRequest(`invalid tool_calls entry on assistant message at index ${messageIndex}: id must match ^[A-Za-z0-9_-]{1,64}$`);
    }
    const fn = record['function'];
    if (typeof fn !== 'object' || fn === null || Array.isArray(fn)) {
      throw invalidRequest(`invalid tool_calls entry on assistant message at index ${messageIndex}: function object is required`);
    }
    const fnRecord = fn as Record<string, unknown>;
    const name = fnRecord['name'];
    if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name)) {
      throw invalidRequest(`invalid tool_calls entry on assistant message at index ${messageIndex}: function.name must match ^[A-Za-z0-9_-]{1,64}$`);
    }
    const rawArguments = fnRecord['arguments'];
    if (typeof rawArguments !== 'string') {
      throw invalidRequest(`invalid tool_calls entry on assistant message at index ${messageIndex}: function.arguments must be a JSON string`);
    }
    try {
      JSON.parse(rawArguments);
    } catch {
      throw invalidRequest(`invalid tool_calls entry on assistant message at index ${messageIndex}: function.arguments must contain valid JSON`);
    }
    entries.push({ id, name });
  }
  return entries;
}

/**
 * 从本轮 messages 派生待匹配集合与 id -> 工具名映射（design D5，无状态）。
 * 扫描所有 role:"assistant" 消息的 tool_calls[].id；重复 id 以首次出现为准。
 * 校验失败抛 400。messageIndex 为 messages 数组下标，用于错误点名。
 */
export function derivePendingToolCalls(messages: readonly Record<string, unknown>[]): Map<string, string> {
  const pending = new Map<string, string>();
  for (const [index, message] of messages.entries()) {
    if (message['role'] !== 'assistant') continue;
    if (message['tool_calls'] === undefined) continue;
    for (const entry of validateHistoryToolCalls(message['tool_calls'], index)) {
      if (!pending.has(entry.id)) pending.set(entry.id, entry.name);
    }
  }
  return pending;
}

/**
 * 把历史 assistant 消息的 tool_calls 回编为 D1 围栏块文本（任务 3.3）。
 * - id 不进块（模型输出侧新调用由 adapter 重新分配 call_jup_ id）；id 的关联
 *   职责由回环渲染中的 [TOOL_RESULT for tool_call_id=...] 属性承担；
 * - arguments 为历史原值 JSON（已校验可解析），恶意参数随 JSON 转义进入块体，
 *   不会伪造额外围栏；
 * - content 为 null/空的历史 assistant 消息不产生空段（由调用方负责拼接）。
 */
export function renderAssistantToolCallBlock(toolCalls: readonly { name: string; rawArguments: string }[]): string {
  const calls = toolCalls.map((call) => {
    const argumentsJson = JSON.stringify(JSON.parse(call.rawArguments));
    return `{"name":${JSON.stringify(call.name)},"arguments":${argumentsJson}}`;
  });
  return ['```jupiter-tool-call', `{"calls":[${calls.join(',')}]}`, '```'].join('\n');
}

/** 结构化事件用的工具名指纹：SHA-256 前 12 位 hex（design D8，禁明文）。 */
export function toolNameRef(name: string): string {
  return createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 12);
}

/** 构造 invalid_request 错误；detail 在 AdapterError 构造时自动脱敏。 */
function invalidRequest(detail: string): AdapterError {
  return new AdapterError({ kind: 'invalid_request', detail, toolReason: 'invalid_tool_schema' });
}
