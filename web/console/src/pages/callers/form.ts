import type { CallerInput, CallerRecord } from '../../api/index.js';

/**
 * 接入方表单的纯逻辑：表单状态、与既有记录的互转、提交前校验。
 * 不含 React，mock 与 live 两种模式共用。
 */

/** 两个通道的模型授权前缀，对应原型的「允许通道」快捷开关。 */
export const CHANNEL_PATTERNS = { ch1: 'ge-assistant-*', ch2: 'agy-gemini-*' } as const;

/** caller_id 的唯一合法形态，与管理 API 契约一致：小写开头，3 到 64 位小写字母、数字或连字符。 */
export const CALLER_ID_PATTERN = /^[a-z][a-z0-9-]{2,63}$/;

/** 限额列是 int4：正整数即可，上界由服务端裁定。 */
function isPositiveInteger(raw: string): boolean {
  const value = Number(raw);
  return raw.trim() !== '' && Number.isInteger(value) && value >= 1;
}

/** IP 与网段的轻量形态：十六进制、点、冒号，可带 /前缀长度。完整合法性由服务端裁定。 */
const CIDR_SHAPE = /^[0-9A-Fa-f:.]+(\/\d+)?$/;

export interface CallerFormState {
  callerId: string;
  displayName: string;
  owner: string;
  /** 通道一前缀 ge-assistant-* 是否在授权里。 */
  ch1: boolean;
  /** 通道二前缀 agy-gemini-* 是否在授权里。 */
  ch2: boolean;
  /** 两个通道前缀之外的其他模型授权，每行一个：精确模型名，或以 * 结尾的前缀。 */
  extraModels: string;
  rpm: string;
  concurrency: string;
  /** 来源 IP 白名单，逗号、空格或换行分隔。 */
  allowedCidrs: string;
}

export const EMPTY_FORM: CallerFormState = {
  callerId: '',
  displayName: '',
  owner: '',
  ch1: true,
  ch2: true,
  extraModels: '',
  rpm: '120',
  concurrency: '8',
  allowedCidrs: '',
};

/** 按换行、逗号与空白切分多行文本，去掉空项。 */
export function splitEntries(text: string): string[] {
  return text
    .split(/[\n,，\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** 表单里的模型授权列表：两个通道前缀在前，其他授权按输入顺序在后。 */
export function toModelPatterns(form: CallerFormState): string[] {
  const patterns: string[] = [];
  if (form.ch2) patterns.push(CHANNEL_PATTERNS.ch2);
  if (form.ch1) patterns.push(CHANNEL_PATTERNS.ch1);
  patterns.push(...splitEntries(form.extraModels));
  return patterns;
}

/** 把表单转成写操作入参，字段名与契约的 CreateCallerInput 一致。限额已在提交前校验过。 */
export function toCallerInput(form: CallerFormState): CallerInput {
  return {
    displayName: form.displayName.trim(),
    owner: form.owner.trim(),
    modelPatterns: toModelPatterns(form),
    rpmLimit: Number(form.rpm),
    maxConcurrency: Number(form.concurrency),
    allowedCidrs: splitEntries(form.allowedCidrs),
  };
}

/** 用既有接入方填充表单，供编辑使用。两个通道前缀落到开关上，其余授权落到多行文本。 */
export function formFromCaller(caller: CallerRecord): CallerFormState {
  const channelPatterns: readonly string[] = Object.values(CHANNEL_PATTERNS);
  return {
    callerId: caller.callerId,
    displayName: caller.displayName,
    owner: caller.owner,
    ch1: caller.allowedModels.includes(CHANNEL_PATTERNS.ch1),
    ch2: caller.allowedModels.includes(CHANNEL_PATTERNS.ch2),
    extraModels: caller.allowedModels.filter((pattern) => !channelPatterns.includes(pattern)).join('\n'),
    rpm: String(caller.rpm),
    concurrency: String(caller.concurrency),
    allowedCidrs: caller.allowedCidrs.join(', '),
  };
}

export type FormCheck = { ok: true } | { ok: false; error: string };

/**
 * 提交前的本地校验，规则与管理 API 契约一致，目的是让管理员立刻看到问题。
 * 服务端仍然是权威：本地放行的输入也可能被服务端以 invalid_caller_input 拒绝。
 */
export function validateCallerForm(form: CallerFormState, options: { requireCallerId: boolean }): FormCheck {
  if (options.requireCallerId && !CALLER_ID_PATTERN.test(form.callerId.trim())) {
    return { ok: false, error: 'caller_id 必须是小写字母开头，3 到 64 位，只含小写字母、数字或连字符' };
  }
  if (form.displayName.trim().length === 0) return { ok: false, error: '显示名称必填' };
  if (form.owner.trim().length === 0) return { ok: false, error: '负责人必填' };

  for (const [label, raw] of [
    ['RPM 上限', form.rpm],
    ['并发回合上限', form.concurrency],
  ] as const) {
    if (!isPositiveInteger(raw)) return { ok: false, error: `${label}必须是正整数` };
  }

  const seen = new Set<string>();
  for (const pattern of toModelPatterns(form)) {
    // 只接受精确模型名，或以单个 * 结尾的非空前缀；裸 * 等于全部允许，服务端同样拒绝
    const star = pattern.indexOf('*');
    const valid = star === -1 || (star === pattern.length - 1 && pattern.length >= 2);
    if (!valid) return { ok: false, error: `模型授权「${pattern}」无效：只能是精确模型名，或以 * 结尾的前缀` };
    if (seen.has(pattern)) return { ok: false, error: `模型授权重复：「${pattern}」` };
    seen.add(pattern);
  }

  for (const entry of splitEntries(form.allowedCidrs)) {
    if (!CIDR_SHAPE.test(entry)) return { ok: false, error: `来源白名单「${entry}」不是合法的 IP 或网段` };
  }
  return { ok: true };
}

export type ExpiryCheck = { ok: true; expiresAt?: string } | { ok: false; error: string };

/**
 * 解析过期时刻输入。datetime-local 控件的值不带时区，按浏览器本地时间解释，
 * 转成契约要求的带时区 ISO 8601 时刻。留空表示永不过期。
 */
export function parseExpiry(value: string, now: number = Date.now()): ExpiryCheck {
  if (value.trim() === '') return { ok: true };
  const stamp = Date.parse(value);
  if (Number.isNaN(stamp)) return { ok: false, error: '过期时刻无法识别' };
  if (stamp <= now) return { ok: false, error: '过期时刻必须晚于现在' };
  return { ok: true, expiresAt: new Date(stamp).toISOString() };
}
