import ipaddr from 'ipaddr.js';
import { AppError } from '../errors.js';
import { type CallerPatch, type CallerStatus } from './caller-repository.js';

/**
 * 接入方输入校验与模型授权匹配（纯逻辑，不依赖数据库）。
 *
 * - `caller_id` 正则来自 design.md §2。
 * - `allowed_cidrs` 只做语法校验（合法 IPv4/IPv6 地址或 CIDR）；真正的来源 IP 匹配属于准入层（Task 5）。
 * - `pattern` 只接受精确模型名或以单个 `*` 结尾的非空前缀；空授权列表语义是全部拒绝（fail closed），
 *   因此裸 `*`（= 全部允许）在写入时就被拒绝。
 */

/** caller_id 的唯一合法形态（design.md §2）：小写开头，3–64 位小写字母/数字/连字符。 */
export const CALLER_ID_PATTERN = /^[a-z][a-z0-9-]{2,63}$/;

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
]);
const UPDATE_FIELDS: ReadonlySet<string> = new Set([
  'displayName',
  'owner',
  'status',
  'rpmLimit',
  'maxConcurrency',
  'allowedCidrs',
  'modelPatterns',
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
    return {
      callerId: requireCallerId(payload.callerId),
      displayName: requireNonEmptyString(payload.displayName, 'display_name'),
      owner: requireNonEmptyString(payload.owner, 'owner'),
      status: payload.status === undefined ? 'enabled' : requireStatus(payload.status),
      rpmLimit: requirePositiveInt(payload.rpmLimit, 'rpm_limit'),
      maxConcurrency: requirePositiveInt(payload.maxConcurrency, 'max_concurrency'),
      allowedCidrs: payload.allowedCidrs === undefined ? [] : requireCidrList(payload.allowedCidrs),
      modelPatterns: payload.modelPatterns === undefined ? [] : validateModelPatterns(payload.modelPatterns),
    };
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
  if (fieldCount === 0) {
    throw invalid('update patch must contain at least one supported field');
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

const IPV4_DOTTED_QUAD = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * ipaddr.js 的 parse 接受 '127.1'、'0x7f.0.0.1' 等宽松 IPv4 形态；平台所有 IP/CIDR 入口
 * （白名单写入、可信代理配置、X-Forwarded-For 解析）统一用本函数先挡掉宽松形态。
 * 导出给 admission/source-ip.ts 复用，保证读侧解析与写入侧校验同一口径。
 */
export function isStrictIp(value: string): boolean {
  const looksLikeIp = IPV4_DOTTED_QUAD.test(value) || value.includes(':');
  if (!looksLikeIp) return false;
  try {
    ipaddr.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** 单条来源白名单：精确 IPv4/IPv6 地址，或 `<地址>/<前缀>`（前缀范围由 ipaddr.js 校验）。 */
export function isValidCidrEntry(entry: unknown): entry is string {
  if (typeof entry !== 'string' || entry.length === 0 || entry.trim() !== entry) return false;
  const slashIndex = entry.indexOf('/');
  if (slashIndex === -1) return isStrictIp(entry);
  const address = entry.slice(0, slashIndex);
  const prefixText = entry.slice(slashIndex + 1);
  if (!isStrictIp(address) || !/^\d+$/.test(prefixText)) return false;
  try {
    ipaddr.parseCIDR(entry);
    return true;
  } catch {
    return false;
  }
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

/**
 * 返回首个命中的模型授权 pattern（精确名或前缀 glob）；未命中返回 undefined。
 * 匹配逻辑的唯一实现：matchModelPattern 是它的布尔包装，读侧归一化（授权 pattern
 * 作为指标标签值，Task 8 评审 I1）也复用它，保证语义永不漂移。
 * 精确名直接比较；`foo-*` 按 `foo-` 前缀匹配。空列表表示全部拒绝（fail closed），
 * 绝不退化为全部允许；裸 `*` 即使意外入库也匹配不到任何模型。
 */
export function findMatchedModelPattern(model: string, patterns: readonly string[]): string | undefined {
  if (typeof model !== 'string' || model.length === 0) return undefined;
  if (!Array.isArray(patterns)) return undefined;
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.length === 0) continue;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (prefix.length > 0 && model.startsWith(prefix)) return pattern;
    } else if (pattern === model) {
      return pattern;
    }
  }
  return undefined;
}

/** 判断模型是否命中授权列表（findMatchedModelPattern 的布尔包装）。 */
export function matchModelPattern(model: string, patterns: readonly string[]): boolean {
  return findMatchedModelPattern(model, patterns) !== undefined;
}
