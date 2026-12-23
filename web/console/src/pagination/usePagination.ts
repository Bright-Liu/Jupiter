/**
 * 通用分页状态与切片逻辑（列表约定，spec「通用分页」）。
 *
 * 全部记录列表共用：每页 5 / 10 / 20、总数显示、受控过滤
 * （过滤条件变化时通过 resetOn 回到第一页）。
 */
import { useEffect, useMemo, useState } from 'react';

export const PAGE_SIZE_OPTIONS = [5, 10, 20] as const;
export type PageSize = (typeof PAGE_SIZE_OPTIONS)[number];
export const DEFAULT_PAGE_SIZE: PageSize = 5;

export interface PaginationState {
  page: number;
  pageSize: PageSize;
  total: number;
  pageCount: number;
  /** 当前页行切片。 */
  slice: <T>(rows: readonly T[]) => T[];
  setPage: (page: number) => void;
  setPageSize: (size: PageSize) => void;
  /** 起止条目序号（1 基），total 为 0 时返回 null。 */
  range: { from: number; to: number } | null;
}

/**
 * 分页 hook。rowsCount 为过滤后的总行数；filterKey 变化（受控过滤条件变更）时回到第一页。
 * rowsCount 减少导致当前页越界时收敛到最后一页。
 */
export function usePagination(rowsCount: number, filterKey?: string): PaginationState {
  const [page, setPageRaw] = useState(1);
  const [pageSize, setPageSizeRaw] = useState<PageSize>(DEFAULT_PAGE_SIZE);

  useEffect(() => {
    setPageRaw(1);
  }, [filterKey]);

  const pageCount = Math.max(1, Math.ceil(rowsCount / pageSize));
  const safePage = Math.min(Math.max(1, page), pageCount);
  const from = (safePage - 1) * pageSize;
  const to = Math.min(safePage * pageSize, rowsCount);

  return useMemo(() => {
    return {
      page: safePage,
      pageSize,
      total: rowsCount,
      pageCount,
      slice: <T,>(rows: readonly T[]) => rows.slice(from, to) as T[],
      setPage: (p: number) => setPageRaw(Math.min(Math.max(1, p), pageCount)),
      setPageSize: (size: PageSize) => {
        setPageSizeRaw(size);
        setPageRaw(1);
      },
      range: rowsCount === 0 ? null : { from: from + 1, to },
    };
  }, [safePage, pageSize, pageCount, rowsCount, from, to]);
}
