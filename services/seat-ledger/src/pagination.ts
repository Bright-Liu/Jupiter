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

/** 解析可选正整数查询参数；非法返回 null，由调用方决定错误码。 */
function parseOptionalPositiveInt(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

/**
 * 从查询串解析分页参数。query 为 fastify 的 request.query（键值均为字符串）。
 * page_size 缺失时取默认 20；提供但非法（非正整数或超过 MAX_PAGE_SIZE）一律
 * invalid_page_size，避免把上限语义泄漏成两种错误码。
 */
export function parsePagination(query: Record<string, unknown>): Pagination {
  const page = parseOptionalPositiveInt(query.page);
  if (page === null && query.page !== undefined && query.page !== '') {
    throw new AppError('page must be a positive integer', { code: 'invalid_parameter' });
  }

  const pageSize = parseOptionalPositiveInt(query.page_size);
  if (pageSize === null && query.page_size !== undefined && query.page_size !== '') {
    throw new AppError(`page_size must be a positive integer no greater than ${MAX_PAGE_SIZE}`, {
      code: 'invalid_page_size',
    });
  }
  if (pageSize !== null && pageSize > MAX_PAGE_SIZE) {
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
