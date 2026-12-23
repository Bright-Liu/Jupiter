import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { PaginatedTable, pagerWindow, type Column } from './index.js';

interface Row {
  id: string;
  name: string;
}

const columns: Column<Row>[] = [
  { key: 'id', header: 'ID', cellClass: 'mono' },
  { key: 'name', header: '名称' },
];

const rows: Row[] = Array.from({ length: 12 }, (_, i) => ({
  id: `r-${String(i + 1).padStart(2, '0')}`,
  name: `行 ${i + 1}`,
}));

function renderTable(over: Partial<{ rows: Row[]; filterKey: string }> = {}) {
  return render(
    <PaginatedTable
      columns={columns}
      rows={over.rows ?? rows}
      getRowKey={(r) => r.id}
      filterKey={over.filterKey}
    />,
  );
}

describe('PaginatedTable 通用分页', () => {
  it('默认每页 5 条，显示总数与页码', () => {
    renderTable();
    expect(screen.getByText('第 1–5 条 · 共 12 条')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '第 3 页' })).toBeInTheDocument();
    expect(screen.getByText('行 1')).toBeInTheDocument();
    expect(screen.queryByText('行 6')).not.toBeInTheDocument();
  });

  it('翻页：下一页显示第 6–10 条，上一页回退', async () => {
    const user = userEvent.setup();
    renderTable();
    await user.click(screen.getByRole('button', { name: '下一页' }));
    expect(screen.getByText('第 6–10 条 · 共 12 条')).toBeInTheDocument();
    expect(screen.getByText('行 6')).toBeInTheDocument();
    expect(screen.queryByText('行 5')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '上一页' }));
    expect(screen.getByText('第 1–5 条 · 共 12 条')).toBeInTheDocument();
  });

  it('点击页码直达对应页', async () => {
    const user = userEvent.setup();
    renderTable();
    await user.click(screen.getByRole('button', { name: '第 3 页' }));
    expect(screen.getByText('第 11–12 条 · 共 12 条')).toBeInTheDocument();
    expect(screen.getByText('行 12')).toBeInTheDocument();
  });

  it('改页长：切到 20 后单页放下全部，切到 10 每页 10 条', async () => {
    const user = userEvent.setup();
    renderTable();
    await user.selectOptions(screen.getByLabelText('每页条数'), '20');
    expect(screen.getByText('第 1–12 条 · 共 12 条')).toBeInTheDocument();
    expect(screen.getByText('行 12')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('每页条数'), '10');
    expect(screen.getByText('第 1–10 条 · 共 12 条')).toBeInTheDocument();
  });

  it('改页长后回到第一页', async () => {
    const user = userEvent.setup();
    renderTable();
    await user.click(screen.getByRole('button', { name: '第 2 页' }));
    expect(screen.getByText('第 6–10 条 · 共 12 条')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('每页条数'), '10');
    expect(screen.getByText('第 1–10 条 · 共 12 条')).toBeInTheDocument();
  });

  it('边界：末页不足一页时只显示剩余行；首页与末页按钮按需禁用', async () => {
    const user = userEvent.setup();
    renderTable();
    const next = screen.getByRole('button', { name: '下一页' });
    expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled();
    await user.click(next);
    await user.click(screen.getByRole('button', { name: '第 3 页' }));
    expect(screen.getByText('第 11–12 条 · 共 12 条')).toBeInTheDocument();
    expect(next).toBeDisabled();
  });

  it('越界页收敛：过滤后行数减少，当前页不超过末页', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <PaginatedTable columns={columns} rows={rows} getRowKey={(r) => r.id} filterKey="a" />,
    );
    await user.click(screen.getByRole('button', { name: '第 3 页' }));
    rerender(
      <PaginatedTable
        columns={columns}
        rows={rows.slice(0, 3)}
        getRowKey={(r) => r.id}
        filterKey="a"
      />,
    );
    expect(screen.getByText('第 1–3 条 · 共 3 条')).toBeInTheDocument();
  });

  it('空态：无数据显示空文案且不渲染页码', () => {
    renderTable({ rows: [] });
    expect(screen.getByText('暂无数据')).toBeInTheDocument();
    expect(screen.getByText('共 0 条'));
    expect(screen.queryByRole('button', { name: /第 \d+ 页/ })).not.toBeInTheDocument();
  });

  it('受控过滤：filterKey 变化回到第一页', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <PaginatedTable columns={columns} rows={rows} getRowKey={(r) => r.id} filterKey="f1" />,
    );
    await user.click(screen.getByRole('button', { name: '第 2 页' }));
    expect(screen.getByText('第 6–10 条 · 共 12 条')).toBeInTheDocument();
    rerender(
      <PaginatedTable columns={columns} rows={rows} getRowKey={(r) => r.id} filterKey="f2" />,
    );
    expect(screen.getByText('第 1–5 条 · 共 12 条')).toBeInTheDocument();
  });
});

describe('pagerWindow 窗口页码', () => {
  it('页数多时含 1、末页、当前页及其邻页，间隙折叠为省略号', () => {
    expect(pagerWindow(5, 25)).toEqual([1, '…', 4, 5, 6, '…', 25]);
  });

  it('页数不超过 7 时返回全量页码', () => {
    expect(pagerWindow(3, 6)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('首页与末页邻域不越界：第 1 页收拢为 [1,2,…]，末页收拢为 […,n-1,n]', () => {
    expect(pagerWindow(1, 25)).toEqual([1, 2, '…', 25]);
    expect(pagerWindow(25, 25)).toEqual([1, '…', 24, 25]);
  });
});

describe('PaginatedTable 服务端分页', () => {
  const serverRows: Row[] = Array.from({ length: 10 }, (_, i) => ({
    id: `s-${String(i + 1).padStart(2, '0')}`,
    name: `服务端行 ${i + 1}`,
  }));

  interface ServerOver {
    page?: number;
    pageSize?: 5 | 10 | 20;
    total?: number;
    rows?: Row[];
    onPageChange?: (page: number) => void;
    onPageSizeChange?: (size: number) => void;
  }

  function renderServerTable(over: ServerOver = {}) {
    const onPageChange = over.onPageChange ?? vi.fn();
    const onPageSizeChange = over.onPageSizeChange ?? vi.fn();
    const { container } = render(
      <PaginatedTable
        columns={columns}
        rows={over.rows ?? serverRows}
        getRowKey={(r) => r.id}
        server={{
          page: over.page ?? 5,
          // 250 条 / 每页 10 = 25 页，页码窗口与 pagerWindow(5, 25) 示例一致
          pageSize: over.pageSize ?? 10,
          total: over.total ?? 250,
          onPageChange,
          onPageSizeChange,
        }}
      />,
    );
    return { container, onPageChange, onPageSizeChange };
  }

  it('总数取服务端 total，起止由 page/pageSize/total 计算，不再对 rows 切片', () => {
    const { container } = renderServerTable();
    expect(screen.getByText('第 41–50 条 · 共 250 条')).toBeInTheDocument();
    const dataRows = container.querySelectorAll('tbody tr');
    expect(dataRows).toHaveLength(serverRows.length);
    expect(screen.getByText('s-01')).toBeInTheDocument();
    expect(screen.getByText('s-10')).toBeInTheDocument();
  });

  it('页码用窗口形态：含 1/4/5/6/25 与省略号，不含 2', () => {
    renderServerTable();
    for (const p of [1, 4, 5, 6, 25]) {
      expect(screen.getByRole('button', { name: `第 ${p} 页` })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: '第 2 页' })).not.toBeInTheDocument();
    expect(screen.getAllByText('…')).toHaveLength(2);
    expect(screen.getByRole('button', { name: '第 5 页' })).toHaveAttribute('aria-current', 'page');
  });

  it('点击页码回调 onPageChange，省略号不可点击', async () => {
    const user = userEvent.setup();
    const onPageChange = vi.fn();
    renderServerTable({ onPageChange });
    await user.click(screen.getByRole('button', { name: '第 6 页' }));
    expect(onPageChange).toHaveBeenCalledWith(6);
    expect(onPageChange).toHaveBeenCalledTimes(1);
    for (const gap of screen.getAllByText('…')) {
      expect(gap.closest('button')).toBeNull();
    }
  });

  it('改页长回调 onPageSizeChange，页码跳转不触发 onPageSizeChange', async () => {
    const user = userEvent.setup();
    const onPageSizeChange = vi.fn();
    const onPageChange = vi.fn();
    renderServerTable({ onPageChange, onPageSizeChange });
    await user.selectOptions(screen.getByLabelText('每页条数'), '20');
    expect(onPageSizeChange).toHaveBeenCalledWith(20);
    await user.click(screen.getByRole('button', { name: '第 4 页' }));
    expect(onPageChange).toHaveBeenCalledWith(4);
    expect(onPageSizeChange).toHaveBeenCalledTimes(1);
  });

  it('空页：total 为 0 显示共 0 条且无页码按钮', () => {
    renderServerTable({ page: 1, total: 0, rows: [] });
    expect(screen.getByText('共 0 条')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /第 \d+ 页/ })).not.toBeInTheDocument();
  });
});
