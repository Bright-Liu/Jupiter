import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PolicyPage } from './PolicyPage.js';

/**
 * 调度策略页 mock 渲染回归（complete-console-operations task 2.3.5）。
 *
 * mock 模式走 data.ts 注册的 policy:record / policy:events 模拟器：策略卡
 * 渲染自造最小策略对象的结构化视图，派单理由表渲染 fixtures 的 7 行假派单
 * （details 结构化投影与 live 同一层），行序与 fakeAdminApi/真实服务一致按
 * event_id 升序。live 行为见 PolicyPage.live.test.tsx。
 */
describe('mock：策略卡与派单理由表', () => {
  it('mock 记录结构化渲染，fixtures 派单理由经 details 投影进表', async () => {
    render(<PolicyPage />);
    expect(await screen.findByText('version 3')).toBeInTheDocument();
    expect(screen.getByText('classification（已消费键）')).toBeInTheDocument();
    expect(screen.getByText('dispatch（已消费键）')).toBeInTheDocument();
    // fixtures 7 行派单理由按 event_id 升序渲染（页长 5，最旧一行在首页，最新一行翻页可见）
    expect(await screen.findByText('sess-e2c7…')).toBeInTheDocument();
    expect(screen.queryByText('sess-8f3a…')).not.toBeInTheDocument();
    // 打分与落选从 details 投影（与 live 同一投影层），fixtures 展示串不再直接渲染
    expect(screen.getByText('已在岗 +50 · 余量 +16 · 并发 −5')).toBeInTheDocument();
    expect(screen.getByText('seat-0187：预警 B 停派 · seat-0203：用完 A')).toBeInTheDocument();
    expect(screen.getByText(/共 7 条/)).toBeInTheDocument();
  });
});
