/**
 * 台账口径的回合用量归一（tasks.md 2.2）。
 *
 * 与 vendor 的 mapAcpUsageToDsh（dsh-llm TokenUsage 口径，服务 worker-pool 内部消费）
 * 并存不互替：本模块产出 channel2 台账六字段（prompt/candidates/thoughts/cached/total
 * + quotatype，与 @jupiter/contracts 的 channel2Usage 同构），供回合 end 事件与日志流转。
 *
 * 两代 input 口径差异的归一规则（钉死自 Task 5 简报 a) 数值示例）：
 * - 新代：inputTokens 不含缓存读，input+cachedRead+cachedWrite+output+thought === total
 *   自洽 → prompt_tokens 按组合 = inputTokens + cachedReadTokens + cachedWriteTokens。
 *   例：{input:100, output:50, thought:10, cachedRead:20, total:180} → prompt = 120
 *   （180 − 50 − 10，等于组合 100+20+0）。
 * - 旧代：inputTokens 已含缓存读，组合会把缓存读重复计入（组合+output+thought > total）
 *   → 判定不一致，以 totalTokens 为准：prompt_tokens = total − output − thought，
 *   缓存读不重复计入（cached_tokens 仍如实单列，不叠加进 prompt）。
 *   例：{input:1400(含缓存读400), output:50, cachedRead:400, total:1450} → 组合和 1850
 *   ≠ 1450 → prompt = 1450 − 50 − 0 = 1400。
 * - totalTokens 缺失时无法按 total 兜底，按新代组合口径归一并推补 total
 *   （= 组合 + output + thought）。
 * - 归一后恒满足 prompt + candidates + thoughts === total（total 以 totalTokens 为准时
 *   由构造保证）。
 */
import type { TokenUsage } from '@deepseek-ai/dsh-llm';
import type { AcpPromptUsage } from './vendor/types.js';

/** channel2 台账用量六字段组（与 contracts channel2Usage 同构）。 */
export interface NormalizedUsageTokens {
  prompt_tokens: number;
  candidates_tokens: number;
  thoughts_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  quotatype: string;
}

/** 台账归一结果：ok 携带六字段组与原始用量；missing 只带原因，绝不填零冒充计量。 */
export interface NormalizedUsage {
  status: 'ok' | 'missing';
  reason?: string;
  normalized?: NormalizedUsageTokens;
  raw?: AcpPromptUsage;
}

/** 归一入参选项：quotatype 取 ProductionConfig.quotatype（env AGY_SHELL_QUOTATYPE，默认 'arjuna'）。 */
export interface NormalizeUsageOptions {
  quotatype: string;
}

const roundCount = (n: number | undefined): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;

/**
 * 把回合用量归一成 channel2 台账六字段；无法得到可解析用量时返回 missing（不填零）。
 * 归一规则见文件头注释。
 */
export function normalizeUsage(
  raw: AcpPromptUsage | undefined,
  opts: NormalizeUsageOptions,
): NormalizedUsage {
  if (raw === undefined) {
    return { status: 'missing', reason: '回合未返回用量（session/prompt 无 usage 字段）' };
  }
  const input = roundCount(raw.inputTokens);
  const output = roundCount(raw.outputTokens);
  const cachedRead = roundCount(raw.cachedReadTokens);
  const cachedWrite = roundCount(raw.cachedWriteTokens);
  const thought = roundCount(raw.thoughtTokens);
  const totalRaw = typeof raw.totalTokens === 'number' && Number.isFinite(raw.totalTokens)
    ? Math.max(0, Math.round(raw.totalTokens))
    : undefined;
  // 六个计数全为 0/缺省视为未提供可解析用量（成功回合的 prompt 计量不可能为 0），
  // 防止 vendor 默认零值被当成真实计量入账。
  if (input + output + cachedRead + cachedWrite + thought + (totalRaw ?? 0) === 0) {
    return { status: 'missing', reason: '回合用量全为零值，视为未返回可解析用量', raw };
  }
  const combination = input + cachedRead + cachedWrite;
  const total =
    totalRaw !== undefined
      ? totalRaw
      : combination + output + thought;
  // 组合与 total 自洽（新代口径）→ 按组合；不一致（旧代 input 已含缓存读等）→ total 为准。
  const consistent = combination + output + thought === total;
  const promptTokens = consistent ? combination : Math.max(0, total - output - thought);
  return {
    status: 'ok',
    normalized: {
      prompt_tokens: promptTokens,
      candidates_tokens: output,
      thoughts_tokens: thought,
      cached_tokens: cachedRead,
      total_tokens: total,
      quotatype: opts.quotatype,
    },
    raw,
  };
}

/**
 * 把 vendor usage 事件携带的 dsh TokenUsage 转写回 ACP 线格式六字段，供 normalizeUsage 消费。
 *
 * dsh TokenUsage 恒满足 meter 不变量：total = (input+cacheRead+cacheWrite) + output 且
 * reasoning ⊆ output（mapAcpUsageToDsh 保证）。转写把 reasoning 从 output 拆回独立
 * thoughtTokens（outputTokens − reasoningTokens），使转写值与 mapAcpUsageToDsh 入参的
 * 线格式语义对齐：thought 单列、output 为可见输出、total 恰为组合+output+thought。
 */
export function tokenUsageToAcpPromptUsage(usage: TokenUsage): AcpPromptUsage {
  const reasoning = roundCount(usage.reasoningTokens);
  return {
    inputTokens: roundCount(usage.inputTokens),
    outputTokens: Math.max(0, roundCount(usage.outputTokens) - reasoning),
    cachedReadTokens: roundCount(usage.cacheReadTokens),
    cachedWriteTokens: roundCount(usage.cacheWriteTokens),
    thoughtTokens: reasoning,
    ...(typeof usage.totalTokens === 'number' ? { totalTokens: Math.max(0, Math.round(usage.totalTokens)) } : {}),
  };
}
