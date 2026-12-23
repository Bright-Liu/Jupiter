import { PAGE_SIZE_OPTIONS, type PaginationState, type PageSize } from './usePagination.js';

/**
 * 通用分页器（spec「通用分页」）：起止条目与总数、上一页、页码、下一页、每页 5/10/20。
 * 视觉结构对齐原型 .pager；生产计数为真实总数，不带原型演示文案。
 */
export function Pager({ pagination, ariaLabel }: { pagination: PaginationState; ariaLabel?: string }) {
  const { page, pageCount, range, total } = pagination;
  return (
    <div className="pager" role="navigation" aria-label={ariaLabel ?? '分页'}>
      <span className="info">
        {range ? `第 ${range.from}–${range.to} 条 · 共 ${total} 条` : '共 0 条'}
      </span>
      <button
        type="button"
        onClick={() => pagination.setPage(page - 1)}
        disabled={page <= 1}
        aria-label="上一页"
      >
        ‹ 上一页
      </button>
      {pageCount > 1 && (
        <span className="pgs">
          {Array.from({ length: pageCount }, (_, i) => i + 1).map((p) => (
            <button
              key={p}
              type="button"
              className={p === page ? 'cur' : ''}
              onClick={() => pagination.setPage(p)}
              aria-label={`第 ${p} 页`}
              aria-current={p === page ? 'page' : undefined}
            >
              {p}
            </button>
          ))}
        </span>
      )}
      <button
        type="button"
        onClick={() => pagination.setPage(page + 1)}
        disabled={page >= pageCount}
        aria-label="下一页"
      >
        下一页 ›
      </button>
      <span>
        每页{' '}
        <select
          aria-label="每页条数"
          value={pagination.pageSize}
          onChange={(e) => pagination.setPageSize(Number(e.target.value) as PageSize)}
        >
          {PAGE_SIZE_OPTIONS.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>{' '}
        条
      </span>
    </div>
  );
}
