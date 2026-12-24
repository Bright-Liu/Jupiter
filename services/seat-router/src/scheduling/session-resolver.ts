import { computeSessionDigest } from '@jupiter/contracts';

import { AppError } from '../errors.js';

/**
 * 会话键解析（tasks.md 2.1：调度侧会话粘滞键的输入归一）。
 *
 * 职责单一：把「调用方带来的会话身份」归一成 `{ callerId, sessionDigest }`，供
 * StickyManager / DispatchService 直接当作键组件对使用（contracts buildStickyKey 的两个段）。
 *
 * 客户端可控输入红线（session-keys.ts D3 / 本 change 计划 Global Constraints 铁律）：
 * - digest 恒为服务端 contracts `computeSessionDigest` 产物（SHA-256 前 32 个十六进制字符）；
 *   原始 sessionId 与提示词原文绝不进入键或任何返回值，只以摘要形态出现。
 * - 摘要输入两部分路径（design §6.2）：有会话标识取 `[sessionId]`；没有则取
 *   「系统提示词 + 首条用户消息」（调用方以 `promptFingerprint` 有序数组传入，本模块
 *   不感知语义、只按序哈希，调度侧负责保证同一会话两次传入的指纹稳定）。
 * - 两路皆缺（含空串 / 空数组 / 全空段指纹等「无实质身份」形态）抛 SchedulingInputError，
 *   由 HTTP 层映射 400：无法确定会话身份是调用方输入问题，不是服务端故障。
 *
 * callerId 不在本模块校验：它来自 PG 登记数据（准入层已鉴权），不是客户端可控键组件；
 * 形态校验由 contracts buildStickyKey 的 Zod schema 在键构造时把关（第二道闸）。
 */

/** 调度会话键：StickyManager 全部方法的 key 形态（resolveSessionKey 的返回值）。 */
export interface SchedulingSessionKey {
  callerId: string;
  sessionDigest: string;
}

/**
 * 调度输入错误：会话身份缺失等调用方输入问题，HTTP 层映射 400。
 *
 * 走平台统一 AppError（4xx → invalid_request_error），错误码 `invalid_scheduling_input`
 * 是注册表外的带外码——AppErrorInit 约定注册表外的码必须显式给 statusCode，这里给 400。
 */
export class SchedulingInputError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { code: 'invalid_scheduling_input', statusCode: 400, cause: options?.cause });
    this.name = 'SchedulingInputError';
  }
}

/** 会话身份输入：sessionId 与 promptFingerprint 至少有一样有实质内容。 */
export interface ResolveSessionKeyInput {
  callerId: string;
  /** 上游会话标识（客户端可控原文）；非空串视为存在，null/undefined/空串视为缺。 */
  sessionId?: string | null;
  /** 提示词指纹（系统提示词 + 首条用户消息，按序）；至少一个非空段才算存在。 */
  promptFingerprint?: readonly string[];
}

/** 判定指纹是否「有实质身份」：至少一个非空段。 */
function hasMeaningfulParts(parts: readonly string[] | undefined): parts is readonly string[] {
  if (!Array.isArray(parts)) return false;
  return parts.some((part) => typeof part === 'string' && part.length > 0);
}

/**
 * 归一会话键：sessionId 存在取 `[sessionId]` 摘要，否则取 promptFingerprint 摘要；
 * 两者皆缺抛 SchedulingInputError（→400）。digest 恒为服务端 computeSessionDigest 产物。
 */
export function resolveSessionKey(input: ResolveSessionKeyInput): SchedulingSessionKey {
  const { callerId, sessionId } = input;
  let parts: readonly string[];
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    parts = [sessionId];
  } else if (hasMeaningfulParts(input.promptFingerprint)) {
    parts = input.promptFingerprint;
  } else {
    throw new SchedulingInputError(
      'session identity is required: provide sessionId or promptFingerprint'
    );
  }
  // 摘要在服务端产出：原文（sessionId/提示词）只进哈希输入，不进返回值。
  return { callerId, sessionDigest: computeSessionDigest(parts) };
}
