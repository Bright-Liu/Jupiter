/**
 * 查询时间范围解析（tasks 3.4 / design.md D10，#43）。
 *
 * 所有列表/聚合/对账窗口共用一个收敛函数，杜绝无界查询入口：
 * - 两端显式给出：校验跨度 ≤ maxDays（LEDGER_QUERY_MAX_RANGE_DAYS），超界
 *   400 invalid_parameter；
 * - 只给一端：另一端按 maxDays 补齐（给上界则下界=上界-maxDays，反之亦然）；
 * - 都不给：默认近 defaultDays（attempts/models/identities/reconciliation GET
 *   均为 7 天；对账 run 的窗口由 body 给定，仅受 maxDays 约束，无默认值）。
 *
 * 错误消息只含参数名与上限值，不回显提交的时间值（与全仓校验失败姿态一致）。
 */

import { AppError } from './errors.js';
import { optionalString, parseTimestamp } from './routes/attempts.js';

export interface TimeRangeOptions {
  /** 两端都缺省时的窗口长度（天）。 */
  defaultDays: number;
  /** 窗口最大跨度（天），来自 LedgerConfig.queryMaxRangeDays。 */
  maxDays: number;
  /** 下界查询参数名，缺省 'from'（identities 用 'since'）。 */
  fromName?: string;
  /** 上界查询参数名，缺省 'to'（identities 用 'until'）。 */
  toName?: string;
}

export interface ResolvedTimeRange {
  from: Date;
  to: Date;
}

const MS_PER_DAY = 24 * 3600 * 1000;

/**
 * 从查询串解析并收敛时间范围。query 为 fastify 的 request.query（键值均为
 * 字符串）。任何超界/不可解析失败都以 invalid_parameter 抛出，不返回部分结果。
 */
export function resolveTimeRange(
  query: Record<string, unknown>,
  options: TimeRangeOptions
): ResolvedTimeRange {
  const fromName = options.fromName ?? 'from';
  const toName = options.toName ?? 'to';
  const maxMs = options.maxDays * MS_PER_DAY;
  const spanError = (): AppError =>
    new AppError(
      `${fromName}/${toName} span must not exceed ${options.maxDays} days (LEDGER_QUERY_MAX_RANGE_DAYS)`,
      { code: 'invalid_parameter' }
    );

  const fromRaw = optionalString(query, fromName);
  const toRaw = optionalString(query, toName);

  if (fromRaw !== undefined && toRaw !== undefined) {
    const from = parseTimestamp(fromRaw, fromName);
    const to = parseTimestamp(toRaw, toName);
    if (to.getTime() - from.getTime() > maxMs) {
      throw spanError();
    }
    return { from, to };
  }
  if (toRaw !== undefined) {
    const to = parseTimestamp(toRaw, toName);
    return { from: new Date(to.getTime() - maxMs), to };
  }
  if (fromRaw !== undefined) {
    const from = parseTimestamp(fromRaw, fromName);
    return { from, to: new Date(from.getTime() + maxMs) };
  }
  const to = new Date();
  return { from: new Date(to.getTime() - options.defaultDays * MS_PER_DAY), to };
}

/** 校验 body 给定的窗口跨度（对账 run / 导入）：超 maxDays 抛 invalid_parameter。 */
export function assertWindowSpan(
  windowStart: Date,
  windowEnd: Date,
  maxDays: number,
  startName = 'window_start',
  endName = 'window_end'
): void {
  if (windowEnd.getTime() - windowStart.getTime() > maxDays * MS_PER_DAY) {
    throw new AppError(
      `${startName}/${endName} span must not exceed ${maxDays} days (LEDGER_QUERY_MAX_RANGE_DAYS)`,
      { code: 'invalid_parameter' }
    );
  }
}
