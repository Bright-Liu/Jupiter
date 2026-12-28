import { FALLBACK_FAMILY_VALUES } from '@jupiter/contracts';
import { isValidCidrEntry } from '@jupiter/admission';
import { AppError } from '../errors.js';
import { type CallerPatch, type CallerStatus } from './caller-repository.js';

/**
 * 接入方输入校验与模型授权匹配（纯逻辑，不依赖数据库）。
 *
 * - `caller_id` 正则来自 design.md §2。
 * - `allowed_cidrs` 只做语法校验（合法 IPv4/IPv6 地址或 CIDR）；真正的来源 IP 匹配属于准入层（Task 5）。
 * - `pattern` 只接受精确模型名或以单个 `*` 结尾的非空前缀；空授权列表语义是全部拒绝（fail closed），
 *   因此裸 `*`（= 全部允许）在写入时就被拒绝。
 * - PAYG 兜底三字段（add-payg-fallback-guard design.md §4.2）：family 元素必须在契约枚举
 *   FALLBACK_FAMILY_VALUES 内且去重；fallback_policy_id 形态与库层 CHECK 同口径；
 *   `fallbackEnabled=true` 时 families 非空且 policy 必填（跨字段，fail closed）。
 *
 * 准入侧纯逻辑（IP/CIDR 严格校验、模型匹配）的运行时正本已迁至 @jupiter/admission，
 * 见文件尾部的 re-export；本文件保留管理侧输入校验（validateCallerInput / validateModelPatterns）。
 */

/** caller_id 的唯一合法形态（design.md §2）：小写开头，3–64 位小写字母/数字/连字符。 */
export const CALLER_ID_PATTERN = /^[a-z][a-z0-9-]{2,63}$/;

/** fallback_policy_id 的唯一合法形态（design §4.3，与 payg_fallback_policies 库层 CHECK 同口径）。 */
export const FALLBACK_POLICY_ID_PATTERN = /^pol-[a-z0-9-]{1,60}$/;

export type CallerInputMode = 'create' | 'update';

/** create 模式的完整校验结果：缺省字段已填默认值。 */
export interface ValidatedCallerCreate {
  callerId: string;
  displayName: string;
  owner: string;
  status: CallerStatus;
  rpmLimit: number;
  maxConcurrency: number;
  allowedCidrs: string[];
  modelPatterns: string[];
  fallbackEnabled: boolean;
  allowedFallbackFamilies: string[];
  fallbackPolicyId: string | null;
}

/** update 模式的部分校验结果：只含调用方给出的字段，至少一个。 */
export type ValidatedCallerPatch = CallerPatch & { modelPatterns?: string[] };

/** create 允许的字段；update 在此基础上去掉不可变的 caller_id。 */
const CREATE_FIELDS: ReadonlySet<string> = new Set([
  'callerId',
  'displayName',
  'owner',
  'status',
  'rpmLimit',
  'maxConcurrency',
  'allowedCidrs',
  'modelPatterns',
  'fallbackEnabled',
  'allowedFallbackFamilies',
  'fallbackPolicyId',
]);
const UPDATE_FIELDS: ReadonlySet<string> = new Set([
  'displayName',
  'owner',
  'status',
  'rpmLimit',
  'maxConcurrency',
  'allowedCidrs',
  'modelPatterns',
  'fallbackEnabled',
  'allowedFallbackFamilies',
  'fallbackPolicyId',
]);

/** int4 列的上界，超界让校验层直接拒绝而不是把 pg 的 22003 漏给管理 API。 */
const INT4_MAX = 2147483647;

/** 平台统一校验错误：管理 API 的 400 稳定错误码。 */
function invalid(message: string): AppError {
  return new AppError(message, { code: 'invalid_caller_input', statusCode: 400 });
}

/** 校验 create 载荷：所有必需字段齐全，status/allowedCidrs/modelPatterns 缺省时取安全默认值。 */
export function validateCallerInput(input: unknown): ValidatedCallerCreate;
/** 校验 update 载荷：只允许部分字段，至少给一个；caller_id 不可改。 */
export function validateCallerInput(input: unknown, mode: 'update'): ValidatedCallerPatch;
export function validateCallerInput(input: unknown, mode: CallerInputMode = 'create'): ValidatedCallerCreate | ValidatedCallerPatch {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('caller input must be a JSON object');
  }
  const payload = input as Record<string, unknown>;
  const allowed = mode === 'create' ? CREATE_FIELDS : UPDATE_FIELDS;
  // 只认自有属性：普通 in/索引访问会让 '__proto__' 命中 Object.prototype 的访问器。
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) {
      throw invalid(
        key === 'callerId' && mode === 'update'
          ? 'caller_id cannot be changed after creation'
          : `caller input rejected: field '${key}' is not accepted`
      );
    }
  }

  if (mode === 'create') {
    const validated: ValidatedCallerCreate = {
      callerId: requireCallerId(payload.callerId),
      displayName: requireNonEmptyString(payload.displayName, 'display_name'),
      owner: requireNonEmptyString(payload.owner, 'owner'),
      status: payload.status === undefined ? 'enabled' : requireStatus(payload.status),
      rpmLimit: requirePositiveInt(payload.rpmLimit, 'rpm_limit'),
      maxConcurrency: requirePositiveInt(payload.maxConcurrency, 'max_concurrency'),
      allowedCidrs: payload.allowedCidrs === undefined ? [] : requireCidrList(payload.allowedCidrs),
      modelPatterns: payload.modelPatterns === undefined ? [] : validateModelPatterns(payload.modelPatterns),
      fallbackEnabled: payload.fallbackEnabled === undefined
        ? false
        : requireBoolean(payload.fallbackEnabled, 'fallback_enabled'),
      allowedFallbackFamilies: payload.allowedFallbackFamilies === undefined
        ? []
        : validateFallbackFamilies(payload.allowedFallbackFamilies),
      fallbackPolicyId: payload.fallbackPolicyId === undefined
        ? null
        : validateFallbackPolicyId(payload.fallbackPolicyId),
    };
    assertFallbackGrantComplete(validated.fallbackEnabled, validated.allowedFallbackFamilies, validated.fallbackPolicyId);
    return validated;
  }

  const patch: ValidatedCallerPatch = {};
  let fieldCount = 0;
  if (payload.displayName !== undefined) {
    patch.displayName = requireNonEmptyString(payload.displayName, 'display_name');
    fieldCount += 1;
  }
  if (payload.owner !== undefined) {
    patch.owner = requireNonEmptyString(payload.owner, 'owner');
    fieldCount += 1;
  }
  if (payload.status !== undefined) {
    patch.status = requireStatus(payload.status);
    fieldCount += 1;
  }
  if (payload.rpmLimit !== undefined) {
    patch.rpmLimit = requirePositiveInt(payload.rpmLimit, 'rpm_limit');
    fieldCount += 1;
  }
  if (payload.maxConcurrency !== undefined) {
    patch.maxConcurrency = requirePositiveInt(payload.maxConcurrency, 'max_concurrency');
    fieldCount += 1;
  }
  if (payload.allowedCidrs !== undefined) {
    patch.allowedCidrs = requireCidrList(payload.allowedCidrs);
    fieldCount += 1;
  }
  if (payload.modelPatterns !== undefined) {
    patch.modelPatterns = validateModelPatterns(payload.modelPatterns);
    fieldCount += 1;
  }
  if (payload.fallbackEnabled !== undefined) {
    patch.fallbackEnabled = requireBoolean(payload.fallbackEnabled, 'fallback_enabled');
    fieldCount += 1;
  }
  if (payload.allowedFallbackFamilies !== undefined) {
    patch.allowedFallbackFamilies = validateFallbackFamilies(payload.allowedFallbackFamilies);
    fieldCount += 1;
  }
  if (payload.fallbackPolicyId !== undefined) {
    patch.fallbackPolicyId = validateFallbackPolicyId(payload.fallbackPolicyId);
    fieldCount += 1;
  }
  if (fieldCount === 0) {
    throw invalid('update patch must contain at least one supported field');
  }
  // 跨字段规则（update 模式）：本函数是纯逻辑，读不到库里的现值，因此「打开兜底」必须
  // 在同一次请求里显式携带 families 与 policy（自含三元组），不做跨库合并推断——
  // 这比依赖存量值更 fail closed。只改 families/policy 而不动开关的预配置不受影响；
  // 存量 enabled=true 的 caller 被 patch 清空 families 时本函数不拦，运行时判定层
  // （evaluateFallbackGrant）按 family_denied 拒绝，安全语义不依赖管理面校验。
  if (patch.fallbackEnabled === true) {
    assertFallbackGrantComplete(
      true,
      patch.allowedFallbackFamilies,
      patch.fallbackPolicyId ?? null,
      true
    );
  }
  return patch;
}

function requireCallerId(value: unknown): string {
  const callerId = requireNonEmptyString(value, 'caller_id');
  if (!CALLER_ID_PATTERN.test(callerId)) {
    throw invalid('caller_id must match ^[a-z][a-z0-9-]{2,63}$');
  }
  return callerId;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid(`${field} must be a non-empty string`);
  }
  return value;
}

function requireStatus(value: unknown): CallerStatus {
  if (value !== 'enabled' && value !== 'disabled') {
    throw invalid('status must be enabled or disabled');
  }
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw invalid(`${field} must be a boolean`);
  }
  return value;
}

/** 校验兜底家族列表：元素必须在契约枚举 FALLBACK_FAMILY_VALUES 内，重复条目直接拒绝。 */
export function validateFallbackFamilies(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw invalid('allowedFallbackFamilies must be an array of family strings');
  }
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const family of value) {
    // 枚举正本在 @jupiter/contracts（add-payg-fallback-guard tasks 1.4）；未来新增家族走 OpenSpec。
    if (typeof family !== 'string' || !(FALLBACK_FAMILY_VALUES as readonly string[]).includes(family)) {
      throw invalid(
        `fallback family must be one of ${JSON.stringify(FALLBACK_FAMILY_VALUES)}, got ${JSON.stringify(family) ?? String(family)}`
      );
    }
    if (seen.has(family)) {
      throw invalid(`duplicate fallback family '${family}'`);
    }
    seen.add(family);
    validated.push(family);
  }
  return validated;
}

/** 校验 fallback_policy_id：可 null（显式清空），非空时形态必须与库层 CHECK 同口径。 */
export function validateFallbackPolicyId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid('fallbackPolicyId must be a non-empty string or null');
  }
  if (!FALLBACK_POLICY_ID_PATTERN.test(value)) {
    throw invalid('fallbackPolicyId must match ^pol-[a-z0-9-]{1,60}$');
  }
  return value;
}

/**
 * 跨字段规则（design §4.2）：fallbackEnabled=true 时 families 非空且 policy 必填。
 * partialPatch=true 用于 update 的部分载荷：families/policyId 缺省（undefined）视为
 * 未随请求携带，同样拒绝——打开兜底必须自含完整授权三元组，不依赖存量值合并。
 */
function assertFallbackGrantComplete(
  fallbackEnabled: boolean,
  families: readonly string[] | undefined,
  policyId: string | null | undefined,
  partialPatch = false
): void {
  if (!fallbackEnabled) return;
  if (partialPatch && (families === undefined || policyId === undefined)) {
    throw invalid('fallbackEnabled=true requires allowedFallbackFamilies and fallbackPolicyId in the same update');
  }
  if ((families ?? []).length === 0) {
    throw invalid('fallbackEnabled=true requires a non-empty allowedFallbackFamilies list');
  }
  if (!policyId) {
    throw invalid('fallbackEnabled=true requires a fallbackPolicyId');
  }
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > INT4_MAX) {
    throw invalid(`${field} must be a positive integer (1..${INT4_MAX})`);
  }
  return value;
}

function requireCidrList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw invalid('allowedCidrs must be an array of CIDR or IP strings');
  }
  return value.map((entry) => {
    if (!isValidCidrEntry(entry)) {
      throw invalid(`allowedCidrs entry must be a valid IP or CIDR, got ${JSON.stringify(entry) ?? String(entry)}`);
    }
    return entry;
  });
}

/** 单条模型授权规则：精确模型名，或以单个结尾 `*` 表示的非空前缀。裸 `*` 与中间通配都无效。 */
export function isValidModelPattern(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || pattern.length === 0) return false;
  const starIndex = pattern.indexOf('*');
  if (starIndex === -1) return true; // 精确模型名
  return starIndex === pattern.length - 1 && pattern.length >= 2;
}

/** 校验整份授权列表（管理员写入 caller_models 前的同一道闸）；重复条目直接拒绝。 */
export function validateModelPatterns(patterns: unknown): string[] {
  if (!Array.isArray(patterns)) {
    throw invalid('modelPatterns must be an array of pattern strings');
  }
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const pattern of patterns) {
    if (!isValidModelPattern(pattern)) {
      throw invalid(`model pattern must be an exact name or end with '*', got ${JSON.stringify(pattern) ?? String(pattern)}`);
    }
    if (seen.has(pattern)) {
      throw invalid(`duplicate model pattern '${pattern}'`);
    }
    seen.add(pattern);
    validated.push(pattern);
  }
  return validated;
}

// 准入侧纯逻辑的运行时正本在 @jupiter/admission；这里 re-export 保持既有导入路径
// （../callers/validation.js）不变，caller-validation 等 75 个单测零改动通过。
export { isStrictIp, isValidCidrEntry, matchModelPattern, findMatchedModelPattern } from '@jupiter/admission';
