import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { PaginatedTable, type Column } from './index.js';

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
