import type { ReactNode } from 'react';

import { Pager } from './Pager.js';
import { usePagination, type PageSize, type PaginationState } from './usePagination.js';

/** 列定义：header 为表头文字，render 缺省时直接显示字段值。 */
export interface Column<T> {
  key: string;
  header: ReactNode;
  render?: (row: T) => ReactNode;
  /** 单元格附加 class，如 mono。 */
  cellClass?: string;
}

/**
 * 服务端分页受控形态（spec「通用分页」）：分页状态由调用方持有，
 * rows 已是服务端切好的当前页数据；翻页与改页长通过回调通知调用方重新取数。
 */
export interface ServerPagination {
  /** 当前页（1 基）。 */
  page: number;
  pageSize: PageSize;
  /** 服务端真实总数。 */
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: PageSize) => void;
}

/**
 * 服务端分页适配器：把 ServerPagination 折算成 Pager 消费的 PaginationState。
 * slice 为恒等（rows 原样渲染，本页数据已由服务端切好）；
 * setPage 先收敛到 [1, pageCount] 再回调；改页长只回调，翻页重置由调用方负责。
 */
function serverPaginationState(server: ServerPagination): PaginationState {
  const pageCount = Math.max(1, Math.ceil(server.total / server.pageSize));
  const page = Math.min(Math.max(1, server.page), pageCount);
  const from = (page - 1) * server.pageSize;
  const to = Math.min(page * server.pageSize, server.total);
  return {
    page,
    pageSize: server.pageSize,
    total: server.total,
    pageCount,
    slice: <T,>(rows: readonly T[]) => rows as T[],
    setPage: (p: number) => server.onPageChange(Math.min(Math.max(1, p), pageCount)),
    setPageSize: (size: PageSize) => server.onPageSizeChange(size),
    range: server.total === 0 ? null : { from: from + 1, to },
  };
}

export interface PaginatedTableProps<T> {
  columns: readonly Column<T>[];
  rows: readonly T[];
  /** 行键提取函数；入参为过滤后全集中的下标。 */
  getRowKey: (row: T, index: number) => string;
  /** 受控过滤条件标识：变化时回到第一页。 */
  filterKey?: string;
  emptyText?: string;
  /** 表格附加 class，如 req。 */
  tableClass?: string;
  ariaLabel?: string;
  /** 传入时走服务端分页受控形态，客户端 usePagination 不生效。 */
  server?: ServerPagination;
}

/**
 * 记录列表统一约定（spec「通用分页」）：任意记录列表用它渲染，
 * 自动分页与总数显示；固定参照表不得使用本组件，直接写 table。
 * 传入 server 时为服务端分页：rows 原样渲染，页码用窗口形态。
 */
export function PaginatedTable<T>({
  columns,
  rows,
  getRowKey,
  filterKey,
  emptyText = '暂无数据',
  tableClass,
  ariaLabel,
  server,
}: PaginatedTableProps<T>) {
  const clientPagination = usePagination(rows.length, filterKey);
  const pagination = server ? serverPaginationState(server) : clientPagination;
  const visible = pagination.slice(rows);
  const base = (pagination.page - 1) * pagination.pageSize;
  return (
    <>
      <table className={tableClass}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <tr>
              <td colSpan={columns.length} className="note">
                {emptyText}
              </td>
            </tr>
          ) : (
            visible.map((row, i) => (
              <tr key={getRowKey(row, base + i)}>
                {columns.map((c) => (
                  <td key={c.key} className={c.cellClass}>
                    {c.render ? c.render(row) : String((row as Record<string, unknown>)[c.key] ?? '')}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
      <Pager pagination={pagination} ariaLabel={ariaLabel} windowed={server !== undefined} />
    </>
  );
}
