/**
 * 稳定会话键与 caller 隔离（assistant-adapter Task 6）。
 *
 * 来源（task-6-brief.md、生产设计篇 §6.2「粘滞键」与 design D3）：
 * - 键格式与哈希全部复用 @jupiter/contracts 的 computeSessionDigest /
 *   buildStickyKey / KEY_COMPONENT_PATTERN，本模块不重复实现哈希；
 * - 优先级（§6.2）：显式会话标识（OpenAI user 字段，合法键组件）优先；
 *   否则用系统提示词加首条用户消息的规范化摘要；
 * - 摘要 parts 元素数恒定：systemPrompt 为 null 时以空串参与哈希，
 *   不跳过元素，保证同一对话有无 system 不产生两种键语义；
 * - callerId 非法时抛 AdapterError(kind='invalid_request')，台账
 *   error_class 细分为 invalid_caller_id；message 只含固定规则文案，
 *   不含 callerId 原文（外部输入不进对外错误体与日志）。
 */

import { buildStickyKey, computeSessionDigest, KEY_COMPONENT_PATTERN } from '@jupiter/contracts';

import { AdapterError } from '../errors.js';

/** 台账 error_class 细分值：callerId 未通过键组件校验。 */
const INVALID_CALLER_ID_ERROR_CLASS = 'invalid_caller_id';

/** callerId 固定拒绝文案：只含规则本身，不回显外部输入。 */
const INVALID_CALLER_ID_DETAIL =
  'caller_id must be a key component matching /^[A-Za-z0-9._-]{1,64}$/';

/**
 * callerId 未通过键组件校验的 invalid_request。
 * errors.ts（Task 2 交付，本任务禁改）的 errorClass 由 kind 计算，构造参数
 * 不接受细分值；这里用子类字段覆盖，把台账 error_class 细分为
 * invalid_caller_id，kind、httpStatus、retryable 与对外错误体语义全部不变。
 */
class InvalidCallerIdError extends AdapterError {
  override readonly errorClass = INVALID_CALLER_ID_ERROR_CLASS;

  constructor() {
    super({ kind: 'invalid_request', detail: INVALID_CALLER_ID_DETAIL });
  }
}

/** resolveSessionKey 输入：caller 标识、显式会话标识与摘要源两个字段。 */
export interface SessionKeyInput {
  /** 调用方标识（New API 侧渠道/租户维度），必须满足键组件模式。 */
  callerId: string;
  /** OpenAI user 字段解析出的显式会话标识；未提供时为 null。 */
  explicitSessionId: string | null;
  /** 首条 system 文本；无 system 或文本为空（空串/纯空白）时为 null。 */
  systemPrompt: string | null;
  /** 首条 role=user 消息文本；没有 user 消息时为空串。 */
  firstUserMessage: string;
}

/** resolveSessionKey 返回值：键集合精确为这两个字段，不含任何正文。 */
export interface SessionKeyResult {
  /** 会话粘滞键 sticky:{callerId}:{session_digest}（格式见 contracts §6.2/D3）。 */
  sessionKey: string;
  /** 摘要来源：explicit=显式会话标识，derived=系统提示词+首条用户消息。 */
  digestSource: 'explicit' | 'derived';
}

/**
 * 规范化摘要输入：把 \s+ 折叠为单空格后 trim，消化换行、制表符等
 * 内部空白差异，使同义文本得到同一摘要。
 */
export function normalizeForDigest(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 解析稳定会话键（§6.2 粘滞键优先级）：
 * - callerId 先按 KEY_COMPONENT_PATTERN 校验，非法抛 invalid_request
 *   （errorClass=invalid_caller_id），不回显 callerId 原文；
 * - explicitSessionId 合法（非 null 且满足键组件模式）时摘要源为
 *   [explicitSessionId]（单元素 parts）；否则摘要源为
 *   [normalizeForDigest(systemPrompt ?? ''), normalizeForDigest(firstUserMessage)]；
 * - 返回值只含 sessionKey 与 digestSource，不含摘要原文。
 */
export function resolveSessionKey(input: SessionKeyInput): SessionKeyResult {
  if (!KEY_COMPONENT_PATTERN.test(input.callerId)) {
    throw new InvalidCallerIdError();
  }

  let digest: string;
  let digestSource: SessionKeyResult['digestSource'];
  if (input.explicitSessionId !== null && KEY_COMPONENT_PATTERN.test(input.explicitSessionId)) {
    digest = computeSessionDigest([input.explicitSessionId]);
    digestSource = 'explicit';
  } else {
    // systemPrompt 为 null 时以空串参与哈希：parts 元素数恒定，
    // 同一对话有无 system 不会因跳过元素而得到不同键语义。
    digest = computeSessionDigest([
      normalizeForDigest(input.systemPrompt ?? ''),
      normalizeForDigest(input.firstUserMessage),
    ]);
    digestSource = 'derived';
  }

  // callerId 已预校验、digest 恒为 contracts 产出的 32 位十六进制，
  // 此处兜底把 contracts 校验漂移时的 ZodError 转为 invalid_request，
  // detail 同样只含固定文案，不回显组件原文。
  try {
    const sessionKey = buildStickyKey(input.callerId, digest);
    return { sessionKey, digestSource };
  } catch (err) {
    throw new AdapterError({
      kind: 'invalid_request',
      detail: 'session key component rejected by contracts validation',
      cause: err,
    });
  }
}
