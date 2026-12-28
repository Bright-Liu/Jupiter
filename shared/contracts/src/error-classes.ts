/**
 * 台账 error_class 分类词表与分类桶映射（complete-ledger-pipeline tasks 1.1 / design.md D8）。
 *
 * 纪律：台账事件的 error_class 是自由字符串（ledger-event.ts 的
 * z.string().min(1).nullable()），本词表不是 ingest 校验器——未登记形态照常
 * 入库，只在本模块归类为 unclassified。词表的唯一用途是「词表→分类桶」映射，
 * 供聚合 SQL（status_429_count / status_403_count）与告警消费；聚合侧 MUST
 * 只消费本模块导出的桶成员数组，禁止各自维护 '429'/'403' 字面量。
 *
 * 登记范围以生产端实际产出为基准（design.md D8）：
 * - agy-shell（src/errors.ts、breaker.ts、server.ts）：rate_limit、tos_violation、
 *   auth、identity_cooldown、channel_frozen、client_disconnected、other。
 *   注意 draft 预置映射里的 channel_frozen_by_tos 实际不存在，正确码是 channel_frozen。
 * - assistant-adapter（src/errors.ts errorClassFor）：upstream_status_<401/403/429/5xx>
 *   形态、upstream_body、identity_unavailable、invalid_request。词表只登记进桶的
 *   upstream_status_429 与 upstream_status_403；其余状态形态（401、5xx 等）不登记，
 *   归 unclassified，不进 429/403 计数。
 * - 平台码子集（与 ERROR_CODE_CATALOG 对齐）：model_not_allowed、
 *   source_ip_not_allowed、caller_rpm_limit_exceeded、caller_concurrency_limit_exceeded；
 *   draft 码仅 daily_quota_exhausted 预置映射（转正前生产不产出）。
 * - 本地终态类：round_timeout、upstream_unavailable、internal；cancelled 为
 *   预留位（生产端当前对取消事件写 error_class=null，不产出该串）。
 */

/**
 * 台账错误分类桶。rate_limited 对应聚合输出列 status_429_count，
 * forbidden 对应 status_403_count，unclassified 不进任何计数列。
 */
export const LEDGER_ERROR_BUCKETS = ['rate_limited', 'forbidden', 'unclassified'] as const;
export type LedgerErrorBucket = (typeof LEDGER_ERROR_BUCKETS)[number];

/** 台账错误分类词表：生产端实际形态 + 平台码子集 + 本地终态类 + draft 预置。 */
export const LEDGER_ERROR_CLASS_VALUES = [
  // agy-shell 实际产出（mapUpstreamError / BreakerError.kind / client_disconnected）
  'rate_limit',
  'tos_violation',
  'auth',
  'identity_cooldown',
  'channel_frozen',
  'client_disconnected',
  'other',
  // assistant-adapter 实际产出（errorClassFor；仅登记进桶的两种 upstream_status 形态）
  'upstream_status_429',
  'upstream_status_403',
  'upstream_body',
  'identity_unavailable',
  'invalid_request',
  // 平台码子集（ERROR_CODE_CATALOG 非 draft）
  'model_not_allowed',
  'source_ip_not_allowed',
  'caller_rpm_limit_exceeded',
  'caller_concurrency_limit_exceeded',
  // 本地终态类（cancelled 为预留：生产端当前取消事件 error_class=null）
  'round_timeout',
  'upstream_unavailable',
  'cancelled',
  'internal',
  // draft 码预置映射（目录 draft=true，转正前生产不产出）
  'daily_quota_exhausted',
] as const;
export type LedgerErrorClassValue = (typeof LEDGER_ERROR_CLASS_VALUES)[number];

/**
 * rate_limited 桶成员（进 status_429_count 计数）。
 * 聚合 SQL 以 `error_class = ANY($n)` 消费该数组，null 行永不匹配（成功/取消不计数）。
 */
export const RATE_LIMITED_ERROR_CLASSES: readonly string[] = [
  'upstream_status_429',
  'caller_rpm_limit_exceeded',
  'caller_concurrency_limit_exceeded',
  // draft 预置：目录转正前生产不产出，登记后聚合语义先行稳定
  'daily_quota_exhausted',
];

/**
 * forbidden 桶成员（进 status_403_count 计数）。
 * channel_frozen 是 agy-shell 实际产出码（目录中 draft 的 channel_frozen_by_tos
 * 并不存在，勿回改）。
 */
export const FORBIDDEN_ERROR_CLASSES: readonly string[] = [
  'upstream_status_403',
  'model_not_allowed',
  'source_ip_not_allowed',
  'channel_frozen',
];

/** 词表 → 桶的映射查询表：未登记值不在表内，走 unclassified 兜底。 */
const BUCKET_BY_CLASS: ReadonlyMap<string, Exclude<LedgerErrorBucket, 'unclassified'>> = new Map([
  ...RATE_LIMITED_ERROR_CLASSES.map((value) => [value, 'rate_limited'] as const),
  ...FORBIDDEN_ERROR_CLASSES.map((value) => [value, 'forbidden'] as const),
]);

/**
 * 把台账 error_class 归入分类桶。
 *
 * null/undefined/未登记字符串 → unclassified（SQL 侧经 ANY(桶成员) 天然不计数，
 * 成功与取消事件的 null 不进 429/403 计数）。纯函数：不抛错、无副作用。
 */
export function classifyLedgerErrorClass(raw: string | null | undefined): LedgerErrorBucket {
  if (raw === null || raw === undefined) return 'unclassified';
  return BUCKET_BY_CLASS.get(raw) ?? 'unclassified';
}
