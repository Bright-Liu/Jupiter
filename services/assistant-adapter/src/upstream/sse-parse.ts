/**
 * 上游响应体分类与 Assist 事件解析（assistant-adapter Task 5）。
 *
 * 来源（task-5-brief.md 与裁决口径）：
 * - classifyUpstreamBody 用 contentType 与正文首字符把 2xx 响应体分成
 *   sse / json_full / empty / bad 四类，给不出可识别结果就给明确错误；
 * - parseAssistEvents 消费 UpstreamResponse.sseEvents()，跳过 [DONE] 行，
 *   逐事件 JSON.parse，解析失败的单事件安静跳过并内部计数（不抛）；
 * - parseFullJsonResponse 处理 GE 偶发的非流式响应：整个 body 一条 JSON，
 *   结构同单个 chunk，answer.replies 路径缺失抛 UpstreamBodyError；
 * - consumeUpstream 统一响应侧入口，供 Task 8 executor 消费。body 只能消费
 *   一次（Task 4 审查 Minor 3）：contentType 判定为 SSE 时直接走流式解析，
 *   绝不触碰 bodyText()，其余分支读全量 body 后再细分；
 * - 错误 detail 的响应原文摘录一律「先 redact 后截断 200 字符」（Task 4
 *   审查 Minor 1 的顺序教训：先截断会让敏感凭证在边界处绕过脱敏正则）；
 *   JSON 解析类失败不用响应原文做 detail，原始 SyntaxError 只挂 cause
 *   供日志排查，永不漏出原始解析异常堆栈。
 */

import { redactText } from '../redact.js';

import { UpstreamBodyError, type SseEvent, type UpstreamResponse } from './client.js';

/** Assist 事件类别：text=回答正文、thought=思考过程、session=会话资源路径。 */
export type AssistEventKind = 'text' | 'thought' | 'session';

/**
 * 解析层统一中间事件。text/thought 携带 text 字段，session 携带 session 字段；
 * 上游 SSE 事件与非流式 JSON 都归一到这一形态，供 Task 8 转 OpenAI 帧。
 */
export interface AssistEvent {
  kind: AssistEventKind;
  text?: string;
  session?: string;
}

/** 响应体分类结果，与 classifyUpstreamBody 的四条规则一一对应。 */
export type UpstreamBodyKind = 'sse' | 'json_full' | 'empty' | 'bad';

/** 上游流结束标记行：Task 4 的 sseEvents 原样产出，解析层在这里跳过。 */
const DONE_MARKER = '[DONE]';

/** 错误 detail 中响应原文摘录的最大长度。 */
const BODY_DIGEST_MAX = 200;

/**
 * 把 2xx 响应体分成四类（按声明顺序判定，前者优先）：
 * - contentType 含 text/event-stream → sse，正文不参与嗅探；
 * - contentType 含 application/json，或正文首个非空白字符是 { / [ → json_full；
 * - 正文为空（含纯空白）→ empty；
 * - contentType 含 text/html、正文首字符 <，以及其余无法识别的正文 → bad。
 * 无法识别的正文归入 bad 而不是静默产出空结果，保证错误可见。
 */
export function classifyUpstreamBody(contentType: string, bodyText: string): UpstreamBodyKind {
  const type = contentType.toLowerCase();
  if (type.includes('text/event-stream')) {
    return 'sse';
  }
  if (type.includes('application/json')) {
    return 'json_full';
  }
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return 'empty';
  }
  if (type.includes('text/html')) {
    return 'bad';
  }
  const first = trimmed.charAt(0);
  if (first === '{' || first === '[') {
    return 'json_full';
  }
  // 首字符 < 是 HTML 错误页特征；纯文本等其他无法解析的正文同样按 bad 处理。
  return 'bad';
}

/** unknown 收窄为普通对象（排除 null 与数组），供字段探测使用。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * 从单个 GE chunk（SSE data 事件或非流式 JSON，结构相同）提取 Assist 事件。
 * 取 answer.replies[].groundedContent.content 与 sessionInfo.session：
 * - sessionInfo.session 非空字符串时产出 session 事件，排最前（与上游把
 *   sessionInfo 放流首帧的顺序一致，POC 同序）；
 * - 每个 reply 按 content.thought 分为 thought / text 事件，文本为空或缺
 *   字段的 reply 安静跳过；replies 为空数组产出零事件。
 */
function extractAssistEvents(chunk: unknown): AssistEvent[] {
  const events: AssistEvent[] = [];
  const record = asRecord(chunk);
  if (record === undefined) {
    return events;
  }

  const session = asRecord(record['sessionInfo'])?.['session'];
  if (typeof session === 'string' && session.length > 0) {
    events.push({ kind: 'session', session });
  }

  const replies = asRecord(record['answer'])?.['replies'];
  if (!Array.isArray(replies)) {
    return events;
  }
  for (const reply of replies) {
    const grounded = asRecord(asRecord(reply)?.['groundedContent']);
    const content = asRecord(grounded?.['content']);
    const text = content?.['text'];
    if (content === undefined || typeof text !== 'string' || text.length === 0) {
      continue;
    }
    events.push(content['thought'] === true ? { kind: 'thought', text } : { kind: 'text', text });
  }
  return events;
}

/**
 * 解析过程对外暴露的计数快照（可变对象，调用方创建、本函数就地更新）。
 * malformedCount：JSON 解析失败被安静跳过的 SSE 事件数。此前是只增不读的
 * 死计数，现接进回合收尾日志（AttemptLedgerDraft.malformedCount →
 * producer 的 attempt finished 行），>0 时附带 warning。
 */
export interface AssistParseTrace {
  malformedCount: number;
}

/**
 * 把上游 SSE data 事件流解析为 Assist 事件流：
 * - [DONE] 行原样到达本层，识别后跳过；
 * - 单事件 JSON 解析失败安静跳过，不中断整条流；失败数写入可选的 trace
 *   （不传时仅维持内部计数，行为与旧版一致）。
 * 多行 data 合并说明（2026-12-29 评审复核）：SSE 规范允许同一事件多条 data:
 * 行拼接，但 GE streamAssist（alt=sse）实测与仓库探针/夹具均为单行 data 一条
 * JSON，未见多行事件证据，故不引入按空行分帧的合并逻辑，避免过度工程；
 * 若上游将来出现多行 data，会以畸形事件计数在此处可见。
 */
export async function* parseAssistEvents(
  events: AsyncGenerator<SseEvent>,
  trace?: AssistParseTrace,
): AsyncGenerator<AssistEvent> {
  let malformedCount = 0;
  for await (const event of events) {
    if (event.data === DONE_MARKER) {
      continue;
    }
    let chunk: unknown;
    try {
      chunk = JSON.parse(event.data);
    } catch {
      malformedCount += 1;
      if (trace !== undefined) trace.malformedCount = malformedCount;
      continue;
    }
    for (const assistEvent of extractAssistEvents(chunk)) {
      yield assistEvent;
    }
  }
}

/**
 * 解析非流式 JSON 响应（整个 body 一条 JSON，结构同单个 chunk）。
 * JSON 非法或 answer.replies 路径缺失抛 UpstreamBodyError：message 用固定
 * 文案不携带响应原文，原始 SyntaxError 只挂 cause；replies 为空数组返回
 * 空事件列表（路径存在，只是没有内容）。
 */
export function parseFullJsonResponse(bodyText: string): AssistEvent[] {
  let chunk: unknown;
  try {
    chunk = JSON.parse(bodyText);
  } catch (err) {
    throw new UpstreamBodyError('upstream returned malformed JSON response body', {
      cause: err,
    });
  }
  const replies = asRecord(asRecord(chunk)?.['answer'])?.['replies'];
  if (!Array.isArray(replies)) {
    throw new UpstreamBodyError('upstream JSON response missing answer.replies field');
  }
  return extractAssistEvents(chunk);
}

/**
 * 统一响应侧入口：把 2xx UpstreamResponse 归一为 Assist 事件流。
 * - contentType 判定为 SSE：走 parseAssistEvents 流式消费（body 只能消费
 *   一次，此分支绝不调用 bodyText）；trace 透传给解析层记录畸形事件计数；
 * - 其余：读全量 body 后用 classifyUpstreamBody 细分，json_full 走
 *   parseFullJsonResponse，empty 抛「空响应体」，bad（HTML 错误页、纯文本等）
 *   抛「非 JSON 响应体」，detail 为先 redact 后截断 200 字符的原文摘录。
 */
export async function* consumeUpstream(
  resp: UpstreamResponse,
  trace?: AssistParseTrace,
): AsyncGenerator<AssistEvent> {
  if (resp.contentType.toLowerCase().includes('text/event-stream')) {
    yield* parseAssistEvents(resp.sseEvents(), trace);
    return;
  }

  const bodyText = await resp.bodyText();
  const kind = classifyUpstreamBody(resp.contentType, bodyText);
  if (kind === 'json_full') {
    yield* parseFullJsonResponse(bodyText);
    return;
  }
  if (kind === 'empty') {
    throw new UpstreamBodyError('upstream returned an empty response body');
  }
  // bad：非 JSON 也非空的响应正文。摘录窗口内的敏感凭证先脱敏再截断。
  throw new UpstreamBodyError(
    `upstream returned non-JSON response body: ${redactText(bodyText).slice(0, BODY_DIGEST_MAX)}`,
  );
}
