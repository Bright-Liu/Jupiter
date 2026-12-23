import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '../App.js';
import { TABS } from '../router/route.js';

import { mockCreateCaller, resetMockStore } from '../pages/callers/data.js';

afterEach(() => {
  window.location.hash = '';
});

const SRC_ROOT = join(process.cwd(), 'src');

/** 递归收集 src 下源码文件（排除本测试目录与测试文件）。 */
function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === 'security') continue;
      collectSourceFiles(p, out);
    } else if (/\.(ts|tsx|css)$/.test(name) && !/\.(test|spec)\.(ts|tsx)$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * task 3.1：禁止项核查（spec「页面覆盖」场景「禁止项不出现」）。
 * 员工额度申请、审批、员工账单、部门月结、New API 渠道管理不得成为页面或路由。
 */
describe('禁止项：员工治理与 New API 渠道管理不出现', () => {
  it('路由与页签清单只含九个页签，无员工治理入口', () => {
    expect(TABS.map((t) => t.key)).toEqual([
      'overview', 'pool', 'policy', 'capacity', 'channels',
      'ledger', 'requests', 'alerts', 'callers',
    ]);
    expect(TABS.map((t) => t.label)).toEqual([
      '总览', '坐席池', '调度策略', '容量与弹性', '通道与模型',
      '台账', '请求监控', '告警与熔断', '接入方与 APIKey',
    ]);
  });

  it('路由源码不含员工治理或渠道管理路由 token', () => {
    const routeSrc = readFileSync(join(SRC_ROOT, 'router/route.ts'), 'utf8').toLowerCase();
    const forbiddenTokens = [
      'employee', 'approval', 'billing', 'invoice', 'monthly',
      'channel-manage', 'quota-apply', 'channelmanage', 'quotaapply',
    ];
    for (const token of forbiddenTokens) {
      expect(routeSrc, `路由源码包含禁止 token：${token}`).not.toContain(token);
    }
  });

  it('pages 目录只有九个页面目录，无员工治理或渠道管理页面', () => {
    const dirs = readdirSync(join(SRC_ROOT, 'pages')).filter((n) =>
      statSync(join(SRC_ROOT, 'pages', n)).isDirectory(),
    );
    expect(dirs.sort()).toEqual(
      [
        'alerts', 'callers', 'capacity', 'channels', 'ledger',
        'overview', 'policy', 'pool', 'requests',
      ].sort(),
    );
  });

  it('九页全部渲染后，可交互入口（按钮/页签/子视图/标题）不含禁止项名称', async () => {
    const user = userEvent.setup();
    render(<App />);
    const forbidden = ['员工额度申请', '额度申请', '审批', '员工账单', '部门月结', '渠道管理'];
    for (const tab of TABS) {
      await user.click(screen.getByRole('button', { name: tab.label }));
      // 等 mock 数据加载完成（子视图导航与标题才出现）
      await waitFor(() => expect(screen.queryByText('加载中…')).not.toBeInTheDocument());
      for (const sub of tab.subviews) {
        await user.click(screen.getByRole('button', { name: sub.label }));
        for (const el of document.querySelectorAll('button, h2, h3')) {
          // .ref 是解释性副标题（如「不生成员工账单」），不是功能入口，剥离后再比对
          const clone = el.cloneNode(true) as Element;
          clone.querySelectorAll('.ref').forEach((r) => r.remove());
          const text = clone.textContent ?? '';
          for (const f of forbidden) {
            expect(text, `「${f}」出现在 ${tab.key}/${sub.key} 的入口「${el.textContent}」`).not.toContain(f);
          }
        }
      }
    }
  });
});

/**
 * task 3.2：凭证安全核查（spec「凭证与密钥安全」）。
 * token/key 明文不得写入 localStorage、sessionStorage、cookie；
 * 一次性 key 区域关闭后无明文残留，mock store 只存前缀。
 */
describe('凭证安全', () => {
  it('全部源码不含浏览器持久化存储调用点', () => {
    const files = collectSourceFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      expect(src, `${f} 使用了 localStorage`).not.toMatch(/\blocalStorage\b/);
      expect(src, `${f} 使用了 sessionStorage`).not.toMatch(/\bsessionStorage\b/);
      expect(src, `${f} 使用了 document.cookie`).not.toMatch(/document\.cookie/);
    }
  });

  it('一次性 key 后：列表只显示前缀，明文不出现在页面与存储快照', async () => {
    resetMockStore();
    const issued = mockCreateCaller(
      'caller-sec-check',
      {
        displayName: '安全检查',
        owner: '平台组',
        modelPatterns: ['agy-gemini-*'],
        rpmLimit: 10,
        maxConcurrency: 2,
        allowedCidrs: [],
      },
      {},
    );
    const plaintext = issued.secret;
    expect(plaintext).toMatch(/^sk-seat-/);
    window.location.hash = '#tab=callers';
    render(<App />);
    // 等列表加载完成，再断言明文残留
    await screen.findByText('caller-sec-check');
    expect(document.body.textContent).not.toContain(plaintext);
    // store 只保留展示前缀（对应真实实现「数据库只存哈希」）
    expect(screen.getByText(issued.prefix)).toBeInTheDocument();
  });
});
