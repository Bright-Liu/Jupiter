import type { Redis } from 'ioredis';

/**
 * PAYG 预算存储（add-payg-fallback-guard tasks.md 4.1，design 6.1/6.2 逐条落地）。
 *
 * 职责边界（design 6）：只做「跨副本准确的预算计数与 kill switch 状态」，即
 * 预留-结算原子记账、窗口快照读、kill 键读写。谁有权发起兜底（授权判定）、
 * 预估 token 怎么算、actual 缺失时传什么，都是编排器（tasks 3.5）的事：
 * - 预估值由调用方以 `estTokens` 传入（design 6.2 误差说明的保守上界公式在编排器侧）；
 * - actual 缺失时调用方传估算值并自带 estimated 标记，本层只收数字。
 *
 * 键规范（design 6.1，前缀 `payg:`，全部由 policyId 与 UTC 窗口日期组成）：
 * - 日：`payg:budget:{policyId}:day:{YYYY-MM-DD}` hash（used_tokens/reserved_tokens/requests），TTL 48h
 * - 月：`payg:budget:{policyId}:month:{YYYY-MM}` 同结构，TTL 37 天
 * - 预留去重：`payg:reserve:{attemptId}` string（值为预留 token 数与时间戳 JSON），TTL 10 分钟
 * - kill：`payg:kill` string（JSON：reason + 置位毫秒时刻；键存在即全停），无 TTL
 * - 告警去重：`payg:alert:{policyId}:{period}:{window}:{level}`，SET NX + TTL 到窗口结束
 *
 * 防键注入：policyId 与 attemptId 都是键名组件，本模块在每次构键时重新校验形态
 * （policyId `^pol-[a-z0-9-]{1,60}$` 与 policy 表 CHECK 一致；attemptId 允许 contracts
 * `att_<uuid>` 及 design 5.3 的派生形态 `att_<uuid>-payg`），非法值抛错——上游校验
 * （callers/validation、policy 仓库）是第一道闸，这里是第二道闸，不是唯一闸门。
 *
 * 窗口语义（design 6.3）：日/月窗口一律按 UTC 日历滚动，键名里显式写 UTC 日期，
 * 避免副本时区差异；窗口重置无需定时任务，新窗口自然从 0 开始、旧键靠 TTL 过期。
 * 这是平台自我保护计数窗口，不声称等于 Google 太平洋时间账单日。
 *
 * 上限语义（design 4.3）：0=拒绝全部（不用 0 表示无限）；null=该维度不限制。
 * dayTokenLimit 在 policy 表 NOT NULL（本层仍校验形态）；monthTokenLimit/dayRequestLimit 可 null。
 *
 * 原子性：reserve/settle 是多键读改写，用 Lua 脚本（defineCommand 注册，照 shared/admission
 * scripts.ts 先例）保证跨副本原子；「读现值→判超限→写计数」落在同一脚本内，两个副本
 * 争抢最后名额时恰一方成功，拒绝分支不写任何键。决策逻辑同时抽成纯函数 decideReserve
 * （单测覆盖决策表），Lua 是同一张决策表的原子包装，集成测试验证真实原子性。
 *
 * 失败语义（design 6.4）：Redis 抛错一律向上抛，绝不吞（编排器据此 fail closed）。
 * 预留键 10 分钟 TTL 过期而未结算时，reserved_tokens 残留会让预算偏保守（多扣不漏放），
 * 窗口滚动后自然清零——宁紧勿松，不做自动回收。
 *
 * 连接纪律：ioredis 客户端由调用方注入，本模块不建连接、不关闭连接（「一 store 一连接」
 * 约定由装配层负责，wave 2 接线）；不要让两个 store 实例共享同一客户端（defineCommand
 * 虽有防重复注册守卫，但实例级互斥是 identity-state-store 确立的装配铁律）。
 */

/** 键前缀：PAYG 独占 `payg:` 命名空间，不与其他模块键混用（design 6.1）。 */
export const PAYG_KEY_PREFIX = 'payg:';

/** 日窗口键 TTL：48 小时（跨窗口后自动清理；盖住 24h 窗口 + 晚到结算余量）。 */
export const PAYG_DAY_TTL_SECONDS = 48 * 60 * 60;

/** 月窗口键 TTL：37 天（盖住最长 31 天月份 + 晚到结算余量）。 */
export const PAYG_MONTH_TTL_SECONDS = 37 * 24 * 60 * 60;

/** 预留去重键 TTL：10 分钟（design 6.1；超过未结算视为异常路径，预留残留宁紧勿松）。 */
export const PAYG_RESERVE_TTL_MS = 10 * 60 * 1000;

/** policyId 形态：与 payg_fallback_policies 表 CHECK 一致，防键注入的第二道闸。 */
export const PAYG_POLICY_ID_PATTERN = /^pol-[a-z0-9-]{1,60}$/;

/**
 * attemptId 形态：contracts 的 `att_<uuid>`，外加 design 5.3 的派生形态 `att_<uuid>-payg`。
 * 派生形态能否进 contracts 正本由台账组定稿，本模块按两种都收实现（键注入防线相同）。
 */
export const PAYG_ATTEMPT_ID_PATTERN =
  /^att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(-payg)?$/;

/** 告警去重键的 level 取值：near_limit=近限阈值首次触发；hard_stop=预算硬停拒绝（4.4 事件去重）。 */
export const PAYG_ALERT_LEVELS = ['near_limit', 'hard_stop'] as const;
export type PaygAlertLevel = (typeof PAYG_ALERT_LEVELS)[number];

/** 预算拒绝原因（design 6.2 步骤 2 的三个 reason，有界集）。 */
export const PAYG_DENY_REASONS = ['day_tokens', 'month_tokens', 'requests'] as const;
export type PaygDenyReason = (typeof PAYG_DENY_REASONS)[number];

/** 预算窗口用量：hash 三字段的安全读数（缺失按 0）。 */
export interface BudgetWindowUsage {
  readonly usedTokens: number;
  readonly reservedTokens: number;
  readonly requests: number;
}

/** 预算上限组（policy 快照）；null=该维度不限制，0=拒绝全部。 */
export interface ReserveLimits {
  /** 日 token 上限（policy 表 NOT NULL，0=拒绝全部）。 */
  readonly dayTokenLimit: number;
  /** 月 token 上限；null=不限制。 */
  readonly monthTokenLimit: number | null;
  /** 日请求上限；null=不限制。 */
  readonly dayRequestLimit: number | null;
}

/** 预留决策结果（纯函数输出；Lua 脚本按同一张表原子执行）。 */
export type ReserveDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: PaygDenyReason };

/**
 * 预留决策表（design 6.2 步骤 2 的纯函数形态；Lua 脚本与之逐条对应）：
 * - 日 token：现值（used+reserved）+ est 超过 dayTokenLimit → 拒绝；dayTokenLimit=0 恒拒绝。
 * - 月 token：monthTokenLimit 非 null 时同上。
 * - 请求：日窗口 requests + 1 超过 dayRequestLimit → 拒绝；=0 恒拒绝。
 * 判定顺序固定为日 token → 月 token → 请求，与脚本 reasonCode 1/2/3 一一对应。
 */
export function decideReserve(
  usage: { readonly day: BudgetWindowUsage; readonly month: BudgetWindowUsage },
  limits: ReserveLimits,
  estTokens: number
): ReserveDecision {
  if (limits.dayTokenLimit === 0) return { allowed: false, reason: 'day_tokens' };
  const dayTokens = usage.day.usedTokens + usage.day.reservedTokens;
  if (dayTokens + estTokens > limits.dayTokenLimit) return { allowed: false, reason: 'day_tokens' };
  if (limits.monthTokenLimit !== null) {
    if (limits.monthTokenLimit === 0) return { allowed: false, reason: 'month_tokens' };
    const monthTokens = usage.month.usedTokens + usage.month.reservedTokens;
    if (monthTokens + estTokens > limits.monthTokenLimit) return { allowed: false, reason: 'month_tokens' };
  }
  if (limits.dayRequestLimit !== null) {
    if (limits.dayRequestLimit === 0) return { allowed: false, reason: 'requests' };
    if (usage.day.requests + 1 > limits.dayRequestLimit) return { allowed: false, reason: 'requests' };
  }
  return { allowed: true };
}

/**
 * 窗口用量比（已用+预留）/上限；limit 为 null 或 <=0 时返回 null（无限/零额不产比值，
 * 零额的拒绝已由 decideReserve 表达，不需要比值）。
 */
export function windowUsageRatio(usedPlusReserved: number, limit: number | null): number | null {
  if (limit === null || limit <= 0) return null;
  return usedPlusReserved / limit;
}

/** 阈值判定：比值 ×100 >= 阈值百分比即近限（design 6.2 步骤 4；ratio=null 恒不告警）。 */
export function isNearLimit(ratio: number | null, alertThresholdPct: number): boolean {
  if (ratio === null) return false;
  return ratio * 100 >= alertThresholdPct;
}

/** UTC 日窗口：键名段 YYYY-MM-DD 与窗口结束时刻（次日 00:00 UTC，毫秒）。 */
export function paygDayWindow(nowMs: number): { readonly windowKey: string; readonly endsAtMs: number } {
  const d = new Date(nowMs);
  const windowKey =
    `${String(d.getUTCFullYear()).padStart(4, '0')}-` +
    `${String(d.getUTCMonth() + 1).padStart(2, '0')}-` +
    `${String(d.getUTCDate()).padStart(2, '0')}`;
  return { windowKey, endsAtMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) };
}

/** UTC 月窗口：键名段 YYYY-MM 与窗口结束时刻（次月 1 日 00:00 UTC，毫秒）。 */
export function paygMonthWindow(nowMs: number): { readonly windowKey: string; readonly endsAtMs: number } {
  const d = new Date(nowMs);
  const windowKey =
    `${String(d.getUTCFullYear()).padStart(4, '0')}-` + `${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  return { windowKey, endsAtMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) };
}

/**
 * 预留脚本（design 6.2 步骤 1-4 的原子形态；决策表见 decideReserve）。
 *
 * KEYS[1]=日窗口 hash  KEYS[2]=月窗口 hash  KEYS[3]=预留去重键
 * KEYS[4]=日 near_limit 去重键  KEYS[5]=月 near_limit 去重键
 * KEYS[6]=日 hard_stop 去重键  KEYS[7]=月 hard_stop 去重键（tasks 4.4：硬停事件也每窗口一次）
 * ARGV[1]=estTokens  ARGV[2]=dayTokenLimit  ARGV[3]=monthTokenLimit  ARGV[4]=dayRequestLimit
 * ARGV[5]=alertThresholdPct  ARGV[6]=reserveTtlMs  ARGV[7]=dayTtlSeconds  ARGV[8]=monthTtlSeconds
 * ARGV[9]=alertDayTtlSeconds  ARGV[10]=alertMonthTtlSeconds  ARGV[11]=reserveValueJson
 * 上限哨兵：-1=不限制（schema 可 null 的两个维度用）；0=拒绝全部。
 * 返回 {granted, reasonCode, alertDay, alertMonth, reentry, hardDay, hardMonth}：
 *   granted 1=成功（含幂等重入）0=拒绝；reasonCode 0=无 1=day_tokens 2=month_tokens 3=requests；
 *   alert*=1 表示本窗口首次触发 near_limit；reentry=1 表示幂等重入（未重复计数）；
 *   hard*=1 表示本窗口首次预算硬停（仅 day/month token 两类拒绝；请求上限拒绝不产硬停事件）。
 */
export const PAYG_RESERVE_SCRIPT = `-- PAYG 预算原子预留（add-payg-fallback-guard design 6.2 步骤 1-4）。
local reserveKey = KEYS[3]

-- 步骤 1：预留键已存在 → 幂等成功（重入不重复计数，不重复告警）。
if redis.call('EXISTS', reserveKey) == 1 then
  return {1, 0, 0, 0, 1, 0, 0}
end

local est = tonumber(ARGV[1])
local dayLimit = tonumber(ARGV[2])
local monthLimit = tonumber(ARGV[3])
local requestLimit = tonumber(ARGV[4])
local thresholdPct = tonumber(ARGV[5])

-- 步骤 2：读两窗口现值，任一维度超上限 → 拒绝且不写任何计数（决策顺序=reasonCode）。
-- 硬停拒绝分支同时 SET NX 写 hard_stop 去重键（TTL 到窗口结束），首次拒绝返回 hard*=1。
local dayUsed = tonumber(redis.call('HGET', KEYS[1], 'used_tokens')) or 0
local dayReserved = tonumber(redis.call('HGET', KEYS[1], 'reserved_tokens')) or 0
local dayRequests = tonumber(redis.call('HGET', KEYS[1], 'requests')) or 0
local monthUsed = tonumber(redis.call('HGET', KEYS[2], 'used_tokens')) or 0
local monthReserved = tonumber(redis.call('HGET', KEYS[2], 'reserved_tokens')) or 0

if dayLimit ~= -1 and (dayLimit == 0 or dayUsed + dayReserved + est > dayLimit) then
  local hardDay = 0
  if redis.call('SET', KEYS[6], '1', 'EX', ARGV[9], 'NX') then
    hardDay = 1
  end
  return {0, 1, 0, 0, 0, hardDay, 0}
end
if monthLimit ~= -1 and (monthLimit == 0 or monthUsed + monthReserved + est > monthLimit) then
  local hardMonth = 0
  if redis.call('SET', KEYS[7], '1', 'EX', ARGV[10], 'NX') then
    hardMonth = 1
  end
  return {0, 2, 0, 0, 0, 0, hardMonth}
end
if requestLimit ~= -1 and (requestLimit == 0 or dayRequests + 1 > requestLimit) then
  return {0, 3, 0, 0, 0, 0, 0}
end

-- 步骤 3：通过 → 两窗口 HINCRBY reserved_tokens/requests，写预留去重键（带 TTL），续两窗口 TTL。
redis.call('HINCRBY', KEYS[1], 'reserved_tokens', est)
redis.call('HINCRBY', KEYS[1], 'requests', 1)
redis.call('HINCRBY', KEYS[2], 'reserved_tokens', est)
redis.call('HINCRBY', KEYS[2], 'requests', 1)
redis.call('SET', reserveKey, ARGV[11], 'PX', ARGV[6])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[7]))
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[8]))

-- 步骤 4：预留后用量比首次 >= 阈值 → SET NX 写告警去重键（TTL 到窗口结束）并返回 near_limit。
local alertDay = 0
local alertMonth = 0
if dayLimit > 0 and (dayUsed + dayReserved + est) * 100 >= dayLimit * thresholdPct then
  if redis.call('SET', KEYS[4], '1', 'EX', ARGV[9], 'NX') then
    alertDay = 1
  end
end
if monthLimit > 0 and (monthUsed + monthReserved + est) * 100 >= monthLimit * thresholdPct then
  if redis.call('SET', KEYS[5], '1', 'EX', ARGV[10], 'NX') then
    alertMonth = 1
  end
end
return {1, 0, alertDay, alertMonth, 0, 0, 0}
`;

/**
 * 结算脚本（design 6.2 结算段；按预留键幂等）。
 *
 * KEYS[1]=日窗口 hash  KEYS[2]=月窗口 hash  KEYS[3]=预留去重键
 * ARGV[1]=reservedTokens（预留时的 est）  ARGV[2]=usedTokens（actual 或调用方估值；纯失败为 0）
 * ARGV[3]=dayTtlSeconds  ARGV[4]=monthTtlSeconds
 * 返回 {applied}：1=本次结算生效；0=预留键不存在（从未预留或已结算/已过期），幂等 no-op。
 * 释放量按窗口现值钳制在 >=0：调用方误传超额 est 也不会把 reserved_tokens 打成负数。
 * 两窗口同写 used 与 -reserved；成功路径 usedTokens=actual，失败路径=0（部分 usage 由调用方传入）。
 */
export const PAYG_SETTLE_SCRIPT = `-- PAYG 预算原子结算（add-payg-fallback-guard design 6.2）。
if redis.call('EXISTS', KEYS[3]) == 0 then
  return {0}
end
local est = tonumber(ARGV[1])
local used = tonumber(ARGV[2])
for i = 1, 2 do
  local key = KEYS[i]
  local reserved = tonumber(redis.call('HGET', key, 'reserved_tokens')) or 0
  if reserved < 0 then reserved = 0 end
  local release = est
  if release > reserved then release = reserved end
  if release > 0 then
    redis.call('HINCRBY', key, 'reserved_tokens', -release)
  end
  if used > 0 then
    redis.call('HINCRBY', key, 'used_tokens', used)
  end
  -- 结算续期：晚到的 actual（长流式）不该因键过期而丢账。
  if i == 1 then
    redis.call('EXPIRE', key, tonumber(ARGV[3]))
  else
    redis.call('EXPIRE', key, tonumber(ARGV[4]))
  end
end
redis.call('DEL', KEYS[3])
return {1}
`;

/** 注册了 PAYG Lua 命令的 Redis 客户端形态（ioredis defineCommand 先例见 shared/admission）。 */
export interface PaygBudgetRedis extends Redis {
  /** 预留脚本；调用形态 paygReserve(k1..k7, argv1..argv11)，返回 {granted, reason, alertDay, alertMonth, reentry, hardDay, hardMonth}。 */
  paygReserve(...args: (string | number)[]): Promise<number[]>;
  /** 结算脚本；调用形态 paygSettle(k1..k3, argv1..argv4)，返回 {applied}。 */
  paygSettle(...args: (string | number)[]): Promise<number[]>;
}

/** 已注册过脚本的客户端集合：同一客户端重复注册是装配事故，守卫改为幂等 no-op。 */
const SCRIPT_REGISTERED = new WeakSet<object>();

/** 在注入客户端上注册 PAYG Lua 命令（幂等）；返回带类型签名的同一客户端。 */
export function registerPaygBudgetScripts(redis: Redis): PaygBudgetRedis {
  if (!SCRIPT_REGISTERED.has(redis)) {
    redis.defineCommand('paygReserve', { numberOfKeys: 7, lua: PAYG_RESERVE_SCRIPT });
    redis.defineCommand('paygSettle', { numberOfKeys: 3, lua: PAYG_SETTLE_SCRIPT });
    SCRIPT_REGISTERED.add(redis);
  }
  return redis as PaygBudgetRedis;
}

/** 预留输入；limits 即 policy 快照（policyId 已在政策层校验，本层构键时再校验一次）。 */
export interface ReserveInput extends ReserveLimits {
  readonly policyId: string;
  readonly attemptId: string;
  /** 预估 token 数（保守上界，正整数；公式在编排器侧）。 */
  readonly estTokens: number;
  /** 近限阈值百分比（policy.alert_threshold_pct，1..100）。 */
  readonly alertThresholdPct: number;
  /** 窗口计算基准毫秒时刻；缺省 Date.now()（测试注入固定时刻）。 */
  readonly nowMs?: number;
}

/** 预留结果：成功（含幂等重入标记与首次近限窗口）或带原因拒绝（含首次硬停窗口）。 */
export type ReserveOutcome =
  | {
      readonly granted: true;
      /** true=预留键已存在的幂等重入（未重复计数）。 */
      readonly reentry: boolean;
      /** 本次首次跨过阈值的窗口（触发方据此外发 near_limit 告警；去重已由脚本 SET NX 完成）。 */
      readonly nearLimit: readonly ('day' | 'month')[];
    }
  | {
      readonly granted: false;
      readonly reason: PaygDenyReason;
      /**
       * 本次首次预算硬停的窗口（tasks 4.4：触发方据此写 hard_stop 告警事件，去重已由
       * 脚本 SET NX 完成）；仅 day/month token 两类拒绝会产生，请求上限拒绝恒空。
       */
      readonly hardStop: readonly ('day' | 'month')[];
    };

/** 结算输入：reservedTokens 必须与预留时传入的 estTokens 同值（幂等与钳制都依赖它）。 */
export interface SettleInput {
  readonly policyId: string;
  readonly attemptId: string;
  readonly reservedTokens: number;
  /** 记账用量：成功=actual（totalTokenCount）；缺失=调用方估值；纯失败=0。本层只收数字。 */
  readonly usedTokens: number;
}

/** 结算结果：applied=false 表示无预留可结算（重复结算或预留键已过期），幂等 no-op。 */
export type SettleOutcome = { readonly settled: true } | { readonly settled: false; readonly reason: 'no_reservation' };

/** 单窗口快照：三计数字段 + 窗口键名段 + 重置时刻（UTC 次日/次月 00:00 的 ISO 串）。 */
export interface BudgetWindowSnapshot {
  readonly usedTokens: number;
  readonly reservedTokens: number;
  readonly requests: number;
  readonly windowKey: string;
  readonly resetsAt: string;
}

/** 预算快照：日/月两窗口。 */
export interface BudgetSnapshot {
  readonly day: BudgetWindowSnapshot;
  readonly month: BudgetWindowSnapshot;
}

/** kill switch 状态；键存在即 active（值解析失败也按 active 处理，宁紧勿松）。 */
export interface KillSwitchState {
  readonly active: boolean;
  readonly reason: string | null;
  readonly setAtMs: number | null;
}

/** 结构化事件日志最小面（pino Logger 满足该结构；缺省时脏数据路径静默降级）。 */
export interface BudgetStoreLogger {
  warn(obj: object, msg: string): void;
}

/** hash 数值字段安全解析：缺失为 null；非数值视为损坏返回 null。 */
function hashNumberOrNull(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** HGETALL 三字段的防御性读取：缺失按 0，损坏值 warn 后按 0（不让一条脏数据炸掉读路径）。 */
function parseWindowUsage(entries: Record<string, string>, key: string, logger: BudgetStoreLogger | undefined): BudgetWindowUsage {
  const parse = (field: string): number => {
    const value = hashNumberOrNull(entries[field]);
    if (value === null && entries[field] !== undefined) {
      logger?.warn({ key, field }, 'payg budget hash field unreadable; treated as 0');
      return 0;
    }
    return value ?? 0;
  };
  return { usedTokens: parse('used_tokens'), reservedTokens: parse('reserved_tokens'), requests: parse('requests') };
}

/** 非负整数校验（token 数/请求计数类入参）。 */
function assertNonNegativeInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`payg budget ${name} must be a non-negative integer, got '${String(value)}'`);
  }
}

/** 「非 null 时必须是非负整数」校验（可 null 上限维度）。 */
function assertLimitOrNull(value: number | null, name: string): void {
  if (value !== null) assertNonNegativeInt(value, name);
}

/** 告警去重键 TTL（秒）：到窗口结束，下限 1（EX 0 是非法参数；键名含窗口段，边界多出的 1 秒无害）。 */
function secondsUntil(endsAtMs: number, nowMs: number): number {
  return Math.max(1, Math.ceil((endsAtMs - nowMs) / 1000));
}

/**
 * PAYG 预算存储。见文件头注释的键规范、原子性与失败语义。
 */
export class BudgetStore {
  private readonly redis: PaygBudgetRedis;
  private readonly logger: BudgetStoreLogger | undefined;

  constructor(deps: {
    /** 调用方注入的 ioredis 客户端；本模块不建连接、不关闭连接。 */
    redis: Redis;
    /** 结构化事件日志（脱敏管道由调用方负责）；缺省时脏数据路径静默降级。 */
    logger?: BudgetStoreLogger;
  }) {
    this.redis = registerPaygBudgetScripts(deps.redis);
    this.logger = deps.logger;
  }

  // ---- 键构造（每次构键重校验 policyId/attemptId，防键注入第二道闸） ----

  private dayKey(policyId: string, nowMs: number): string {
    assertPolicyId(policyId);
    return `${PAYG_KEY_PREFIX}budget:${policyId}:day:${paygDayWindow(nowMs).windowKey}`;
  }

  private monthKey(policyId: string, nowMs: number): string {
    assertPolicyId(policyId);
    return `${PAYG_KEY_PREFIX}budget:${policyId}:month:${paygMonthWindow(nowMs).windowKey}`;
  }

  private reserveKey(policyId: string, attemptId: string): string {
    assertPolicyId(policyId);
    assertAttemptId(attemptId);
    return `${PAYG_KEY_PREFIX}reserve:${attemptId}`;
  }

  private alertKey(policyId: string, period: 'day' | 'month', windowSegment: string, level: PaygAlertLevel): string {
    assertPolicyId(policyId);
    return `${PAYG_KEY_PREFIX}alert:${policyId}:${period}:${windowSegment}:${level}`;
  }

  // ---- 预留 / 结算（design 6.2） ----

  /**
   * 原子预留：Lua 单脚本完成「幂等检查 → 超限判定 → 计数落账 → 阈值告警去重」。
   * 拒绝分支不写任何键；Redis 抛错原样上抛（编排器 fail closed）。
   */
  async reserve(input: ReserveInput): Promise<ReserveOutcome> {
    const nowMs = input.nowMs ?? Date.now();
    assertPolicyId(input.policyId);
    assertAttemptId(input.attemptId);
    if (!Number.isInteger(input.estTokens) || input.estTokens <= 0) {
      throw new Error(`payg budget estTokens must be a positive integer, got '${String(input.estTokens)}'`);
    }
    assertNonNegativeInt(input.dayTokenLimit, 'dayTokenLimit');
    assertLimitOrNull(input.monthTokenLimit, 'monthTokenLimit');
    assertLimitOrNull(input.dayRequestLimit, 'dayRequestLimit');
    if (!Number.isInteger(input.alertThresholdPct) || input.alertThresholdPct < 1 || input.alertThresholdPct > 100) {
      throw new Error(
        `payg budget alertThresholdPct must be an integer in [1, 100], got '${String(input.alertThresholdPct)}'`
      );
    }

    const day = paygDayWindow(nowMs);
    const month = paygMonthWindow(nowMs);
    const dayK = this.dayKey(input.policyId, nowMs);
    const monthK = this.monthKey(input.policyId, nowMs);
    const reserveK = this.reserveKey(input.policyId, input.attemptId);
    const reserveValue = JSON.stringify({ policyId: input.policyId, tokens: input.estTokens, atMs: nowMs });

    const result = await this.redis.paygReserve(
      dayK,
      monthK,
      reserveK,
      this.alertKey(input.policyId, 'day', day.windowKey, 'near_limit'),
      this.alertKey(input.policyId, 'month', month.windowKey, 'near_limit'),
      this.alertKey(input.policyId, 'day', day.windowKey, 'hard_stop'),
      this.alertKey(input.policyId, 'month', month.windowKey, 'hard_stop'),
      input.estTokens,
      input.dayTokenLimit,
      input.monthTokenLimit ?? -1,
      input.dayRequestLimit ?? -1,
      input.alertThresholdPct,
      PAYG_RESERVE_TTL_MS,
      PAYG_DAY_TTL_SECONDS,
      PAYG_MONTH_TTL_SECONDS,
      secondsUntil(day.endsAtMs, nowMs),
      secondsUntil(month.endsAtMs, nowMs),
      reserveValue
    );

    const granted = result[0] === 1;
    if (!granted) {
      const reasonCode = result[1] ?? -1;
      const reason = PAYG_DENY_REASONS[reasonCode - 1];
      if (reason === undefined) {
        throw new Error(`payg reserve script returned unknown deny reason code '${String(result[1])}'`);
      }
      const hardStop: ('day' | 'month')[] = [];
      if (result[5] === 1) hardStop.push('day');
      if (result[6] === 1) hardStop.push('month');
      return { granted: false, reason, hardStop };
    }
    const nearLimit: ('day' | 'month')[] = [];
    if (result[2] === 1) nearLimit.push('day');
    if (result[3] === 1) nearLimit.push('month');
    return { granted: true, reentry: result[4] === 1, nearLimit };
  }

  /**
   * 原子结算：按预留键幂等（键不存在即 no-op）。成功路径 usedTokens=actual、释放预留；
   * 失败路径 usedTokens=0（部分 usage 由调用方折算传入）。Redis 抛错原样上抛。
   */
  async settle(input: SettleInput, nowMs: number = Date.now()): Promise<SettleOutcome> {
    assertPolicyId(input.policyId);
    assertAttemptId(input.attemptId);
    assertNonNegativeInt(input.reservedTokens, 'reservedTokens');
    assertNonNegativeInt(input.usedTokens, 'usedTokens');

    // 跨窗口结算（评审 P2）：两窗口键必须按预留时刻（reserveValue.atMs）还原，而非
    // 结算时刻——23:59 预留、00:00 结算时按结算时刻构键，释放钳制打在毫无预留的新
    // 窗口（release=0，旧窗口 reserved_tokens 残留到 TTL），用量还误记入新窗口。
    // 预留值写入后不可变，先 GET 再 EVAL 不破坏原子性：两步之间键过期时 EVAL 的
    // EXISTS 检查照常按 no_reservation 幂等收敛。
    const reserveK = this.reserveKey(input.policyId, input.attemptId);
    const reserveRaw = await this.redis.get(reserveK);
    if (reserveRaw === null) {
      return { settled: false, reason: 'no_reservation' };
    }
    let windowBaseMs = nowMs;
    try {
      const parsed = JSON.parse(reserveRaw) as { atMs?: unknown };
      if (typeof parsed.atMs === 'number' && Number.isFinite(parsed.atMs)) {
        windowBaseMs = parsed.atMs;
      }
    } catch {
      // 预留值形态异常（理论不可达）：退回结算时刻窗口，不阻断结算。
    }

    const result = await this.redis.paygSettle(
      this.dayKey(input.policyId, windowBaseMs),
      this.monthKey(input.policyId, windowBaseMs),
      reserveK,
      input.reservedTokens,
      input.usedTokens,
      PAYG_DAY_TTL_SECONDS,
      PAYG_MONTH_TTL_SECONDS
    );
    if (result[0] === 1) return { settled: true };
    return { settled: false, reason: 'no_reservation' };
  }

  // ---- 快照读（管理 API /admin/v1/payg/budget 的数据源） ----

  /**
   * 读两窗口计数。直接读当前 UTC 窗口键：跨窗口后旧键自然过期，新键从 0 开始
   * （design 6.3，无需定时任务）。resetsAt=UTC 次日/次月 00:00 的 ISO 串。
   */
  async getSnapshot(policyId: string, nowMs: number = Date.now()): Promise<BudgetSnapshot> {
    const day = paygDayWindow(nowMs);
    const month = paygMonthWindow(nowMs);
    const dayK = this.dayKey(policyId, nowMs);
    const monthK = this.monthKey(policyId, nowMs);
    const [dayEntries, monthEntries] = await Promise.all([
      this.redis.hgetall(dayK),
      this.redis.hgetall(monthK),
    ]);
    return {
      day: {
        ...parseWindowUsage(dayEntries, dayK, this.logger),
        windowKey: day.windowKey,
        resetsAt: new Date(day.endsAtMs).toISOString(),
      },
      month: {
        ...parseWindowUsage(monthEntries, monthK, this.logger),
        windowKey: month.windowKey,
        resetsAt: new Date(month.endsAtMs).toISOString(),
      },
    };
  }

  // ---- kill switch（design 6.1/6.4：键存在即全停，无 TTL，人工 DEL 才恢复） ----

  /** kill 键（无 TTL；恢复靠 clearKill/管理端点 DEL）。 */
  private killKey(): string {
    return `${PAYG_KEY_PREFIX}kill`;
  }

  /** 置位 kill switch：reason 必填（1..200 字符），写入 reason 与置位时刻。 */
  async setKill(reason: string): Promise<void> {
    if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > 200) {
      throw new Error('payg kill reason must be a non-empty string of at most 200 characters');
    }
    await this.redis.set(this.killKey(), JSON.stringify({ reason, atMs: Date.now() }));
  }

  /** 强读 kill 状态（每请求一次直读 Redis，不走任何快照缓存，design 6.4）。 */
  async getKill(): Promise<KillSwitchState> {
    const raw = await this.redis.get(this.killKey());
    if (raw === null) return { active: false, reason: null, setAtMs: null };
    try {
      const parsed = JSON.parse(raw) as { reason?: unknown; atMs?: unknown };
      const reason = typeof parsed.reason === 'string' ? parsed.reason : 'unreadable';
      const setAtMs = typeof parsed.atMs === 'number' && Number.isFinite(parsed.atMs) ? parsed.atMs : null;
      return { active: true, reason, setAtMs };
    } catch {
      // 值损坏：键存在本身就是全停信号，按 active 处理（宁紧勿松），reason 标记损坏。
      this.logger?.warn({ key: this.killKey() }, 'payg kill value unreadable; treated as active');
      return { active: true, reason: 'unreadable', setAtMs: null };
    }
  }

  /** 解除 kill switch（DEL 天然幂等：键不存在时 no-op）。 */
  async clearKill(): Promise<void> {
    await this.redis.del(this.killKey());
  }
}

/** policyId 形态校验（构键前强制；非法形态抛错不构键）。 */
function assertPolicyId(policyId: string): void {
  if (!PAYG_POLICY_ID_PATTERN.test(policyId)) {
    throw new Error(`payg policyId must match ${PAYG_POLICY_ID_PATTERN.source}, got '${String(policyId)}'`);
  }
}

/** attemptId 形态校验（contracts `att_<uuid>` 或 design 5.3 派生 `-payg` 后缀形态）。 */
function assertAttemptId(attemptId: string): void {
  if (!PAYG_ATTEMPT_ID_PATTERN.test(attemptId)) {
    throw new Error(`payg attemptId must match ${PAYG_ATTEMPT_ID_PATTERN.source}, got '${String(attemptId)}'`);
  }
}
