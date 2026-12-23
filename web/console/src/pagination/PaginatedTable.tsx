import type { ReactNode } from 'react';

import { Pager } from './Pager.js';
import { usePagination } from './usePagination.js';

/** 列定义：header 为表头文字，render 缺省时直接显示字段值。 */
export interface Column<T> {
  key: string;
  header: ReactNode;
  render?: (row: T) => ReactNode;
  /** 单元格附加 class，如 mono。 */
  cellClass?: string;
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
}

/**
 * 记录列表统一约定（spec「通用分页」）：任意记录列表用它渲染，
 * 自动分页与总数显示；固定参照表不得使用本组件，直接写 table。
 */
export function PaginatedTable<T>({
  columns,
  rows,
  getRowKey,
  filterKey,
  emptyText = '暂无数据',
  tableClass,
  ariaLabel,
}: PaginatedTableProps<T>) {
  const pagination = usePagination(rows.length, filterKey);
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
      <Pager pagination={pagination} ariaLabel={ariaLabel} />
    </>
  );
}
