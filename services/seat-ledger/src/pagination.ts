/**
 * 列表分页解析（task 9）。
 *
 * 规则：page 默认 1、page_size 默认 20、上限 100。page_size 非法或超过上限抛
 * 400 invalid_page_size（不得执行无界查询）；page 非法抛 400 invalid_parameter。
 */

import { AppError } from './errors.js';

export const DEFAULT_PAGE = 1;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

export interface Pagination {
  page: number;
  pageSize: number;
  /** SQL LIMIT，与 pageSize 相同。 */
  limit: number;
  /** SQL OFFSET。 */
  offset: number;
}

/** 只接受纯数字串：Number() 的宽松解析会把 "1e2"、"0x10" 当合法数值，这里显式收紧。 */
const DIGITS_ONLY = /^\d+$/;

/**
 * 解析可选的非负整数查询参数。只接受纯数字字符串（如 "3"）；
 * 缺失返回 null 且不算错误；其余一切形态（"abc"、"1e2"、"0x10"、"2.5"、"-1"、
 * 空串、数组）都返回 null，由调用方按参数归属抛 400。
 */
function parseDigits(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !DIGITS_ONLY.test(value)) return null;
  return Number(value);
}

/**
 * 从查询串解析分页参数。query 为 fastify 的 request.query（键值均为字符串）。
 * page_size 缺失时取默认 20；提供但非法（非纯数字、0 或超过 MAX_PAGE_SIZE）一律
 * invalid_page_size，避免把上限语义泄漏成两种错误码。page 非法或为 0 抛 invalid_parameter。
 */
export function parsePagination(query: Record<string, unknown>): Pagination {
  const page = parseDigits(query.page);
  if (page === null && query.page !== undefined) {
    throw new AppError('page must be a positive integer', { code: 'invalid_parameter' });
  }
  if (page === 0) {
    throw new AppError('page must be a positive integer', { code: 'invalid_parameter' });
  }

  const pageSize = parseDigits(query.page_size);
  if (pageSize === null && query.page_size !== undefined) {
    throw new AppError(`page_size must be a positive integer no greater than ${MAX_PAGE_SIZE}`, {
      code: 'invalid_page_size',
    });
  }
  if (pageSize !== null && (pageSize < 1 || pageSize > MAX_PAGE_SIZE)) {
    throw new AppError(`page_size must not exceed ${MAX_PAGE_SIZE}`, {
      code: 'invalid_page_size',
    });
  }

  const resolvedPage = page ?? DEFAULT_PAGE;
  const resolvedPageSize = pageSize ?? DEFAULT_PAGE_SIZE;
  return {
    page: resolvedPage,
    pageSize: resolvedPageSize,
    limit: resolvedPageSize,
    offset: (resolvedPage - 1) * resolvedPageSize,
  };
}
