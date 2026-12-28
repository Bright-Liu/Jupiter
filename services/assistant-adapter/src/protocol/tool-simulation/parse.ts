/**
 * 工具调用块解析（add-adapter-tool-simulation design D1/D3/D7）。
 *
 * 职责分界：
 * - stream-machine.ts 只做纯语法切分（找围栏、圈定块），不做任何 JSON/白名单校验；
 * - 本模块消费机器产出的块 payload 做校验（reason 七枚举），并把全文解析实现为
 *   「整段喂入同一状态机后聚合」，保证全文解析与流式聚合对同一输入结果一致
 *   （任务 0.3 的离线一致性前提）；
 * - 调用 ID 一律由 adapter 生成（call_jup_ + 12 位小写 hex），模型 JSON 里的
 *   id 字段即使存在也被忽略（design D1）。
 */

import { randomBytes } from 'node:crypto';

import {
  ADAPTER_CALL_ID_PATTERN,
  MAX_CALL_ARGUMENTS_BYTES,
  MAX_CALLS_PER_BLOCK,
} from './grammar.js';
import { ToolCallStreamMachine, type StreamMachineEvent } from './stream-machine.js';

/** 解析恢复原因（design D7 七枚举，低基数，进结构化日志 outcome 字段）。 */
export type ToolParseReason =
  | 'malformed_json'
  | 'unknown_tool'
  | 'arguments_not_object'
  | 'oversized_call'
  | 'too_many_calls'
  | 'unclosed_fence'
  | 'internal_error';

/** 校验通过的单个工具调用：arguments 已是对象，id 由 adapter 分配。 */
export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** validateToolCallPayload 的成功结果。 */
export interface ValidToolCallBlock {
  ok: true;
  calls: ParsedToolCall[];
}

/** validateToolCallPayload 的失败结果：reason 决定恢复分类。 */
export interface InvalidToolCallBlock {
  ok: false;
  reason: ToolParseReason;
  /** unknown_tool 时携带被拒的工具名原文，仅供哈希计数进结构化事件，绝不下发。 */
  toolName?: string;
}

/** adapter 生成的调用 ID：call_jup_<12 位小写 hex>（randomBytes(6)）。 */
export function generateAdapterCallId(): string {
  const id = `call_jup_${randomBytes(6).toString('hex')}`;
  if (!ADAPTER_CALL_ID_PATTERN.test(id)) {
    // 字符集由构造方式保证；此分支只在常量与实现漂移时触发，兜底按内部错误处理。
    throw new Error('adapter generated call id violated its own pattern');
  }
  return id;
}

/**
 * 校验一个围栏块 payload（围栏之间的 JSON 文本）：
 * - JSON.parse 失败或顶层不是对象 → malformed_json；
 * - calls 非数组或空数组 → malformed_json（空数组按语法畸形处理，design D7 场景
 *   「畸形 JSON 块还原为文本」把「calls 数组为空」归入 malformed_json）；
 * - calls 长度超上限 → too_many_calls；
 * - 单项非对象、name 未命中白名单 → unknown_tool（含 name 缺失/非字符串）；
 * - arguments 存在且不是对象 → arguments_not_object（缺省视为空对象）；
 * - 单调用 arguments 序列化超字节上限 → oversized_call。
 * 首个失败原因生效；任何内部异常按 design D3 兜底为 malformed_json，绝不抛出。
 */
export function validateToolCallPayload(
  payload: string,
  declaredTools: ReadonlySet<string>,
): ValidToolCallBlock | InvalidToolCallBlock {
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return { ok: false, reason: 'malformed_json' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, reason: 'malformed_json' };
    }
    const calls = (parsed as Record<string, unknown>)['calls'];
    if (!Array.isArray(calls) || calls.length === 0) {
      return { ok: false, reason: 'malformed_json' };
    }
    if (calls.length > MAX_CALLS_PER_BLOCK) {
      return { ok: false, reason: 'too_many_calls' };
    }
    const parsedCalls: ParsedToolCall[] = [];
    for (const item of calls) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return { ok: false, reason: 'malformed_json' };
      }
      const record = item as Record<string, unknown>;
      const name = record['name'];
      if (typeof name !== 'string' || !declaredTools.has(name)) {
        return {
          ok: false,
          reason: 'unknown_tool',
          ...(typeof name === 'string' ? { toolName: name } : {}),
        };
      }
      const args = record['arguments'];
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
        return { ok: false, reason: 'arguments_not_object' };
      }
      const normalizedArgs = (args ?? {}) as Record<string, unknown>;
      if (Buffer.byteLength(JSON.stringify(normalizedArgs), 'utf8') > MAX_CALL_ARGUMENTS_BYTES) {
        return { ok: false, reason: 'oversized_call' };
      }
      parsedCalls.push({ id: generateAdapterCallId(), name, arguments: normalizedArgs });
    }
    return { ok: true, calls: parsedCalls };
  } catch {
    // design D3：状态机与解析 MUST NOT 抛异常中断 executor，内部异常兜底恢复。
    return { ok: false, reason: 'malformed_json' };
  }
}

/** 全文解析的聚合结果：content 含安全正文与按原文还原的恢复块，calls 为全部成功调用。 */
export interface CompleteTextParseResult {
  content: string;
  calls: ParsedToolCall[];
  /** 恢复分类与块原文（含围栏），供恢复事件计数；成功块不出现。 */
  recoveries: { reason: ToolParseReason; raw: string }[];
}

/**
 * 全文解析：把完整文本一次性喂入流式状态机后聚合。
 * 与流式路径共用同一台机器与同一套校验，保证「同一输入全文解析与流式聚合
 * 结果一致」（任务 0.3 的验收前提）。
 */
export function parseCompleteText(text: string, declaredTools: ReadonlySet<string>): CompleteTextParseResult {
  const machine = new ToolCallStreamMachine();
  const result: CompleteTextParseResult = { content: '', calls: [], recoveries: [] };
  const consume = (event: StreamMachineEvent): void => {
    if (event.type === 'content') {
      result.content += event.text;
      return;
    }
    if (event.type === 'unclosed_block') {
      result.content += event.raw;
      result.recoveries.push({ reason: 'unclosed_fence', raw: event.raw });
      return;
    }
    const validated = validateToolCallPayload(event.payload, declaredTools);
    if (validated.ok) {
      result.calls.push(...validated.calls);
      return;
    }
    result.content += event.raw;
    result.recoveries.push({ reason: validated.reason, raw: event.raw });
  };
  for (const event of machine.push(text)) consume(event);
  for (const event of machine.flush()) consume(event);
  return result;
}
