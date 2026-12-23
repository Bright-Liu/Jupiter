import { useEffect, useState } from 'react';

import type { PageKey } from '../router/route.js';
import { loadPageData, type PageResult } from './client.js';
import { BackendNotReadyError } from './live.js';

/**
 * 页面取数 hook：挂载时按当前模式加载，卸载后不再写状态。
 * live 模式下未接线页面得到 not_ready 与原因，页面据此渲染占位。
 * refreshKey 变化时重新加载（mock 增改后刷新列表用）。
 */
export function usePageData<T>(key: PageKey, refreshKey?: string | number): PageResult<T> {
  const [result, setResult] = useState<PageResult<T>>({ status: 'loading' });

  useEffect(() => {
    let alive = true;
    loadPageData<T>(key).then(
      (data) => {
        if (alive) setResult({ status: 'ready', data });
      },
      (err: unknown) => {
        if (!alive) return;
        const reason =
          err instanceof BackendNotReadyError
            ? err.message
            : err instanceof Error
              ? err.message
              : '未知错误';
        setResult({ status: 'not_ready', reason });
      },
    );
    return () => {
      alive = false;
    };
  }, [key, refreshKey]);

  return result;
}
