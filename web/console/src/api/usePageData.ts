import { useEffect, useState } from 'react';

import type { PageKey } from '../router/route.js';
import { loadPageData, type PageResult } from './client.js';
import { AdminApiError, AdminTokenRequiredError, describeAdminError } from './admin-errors.js';
import { BackendNotReadyError } from './live.js';

/**
 * 页面取数 hook：挂载时按当前模式加载，卸载后不再写状态。
 * 失败按原因分类成 not_ready，页面据此选择占位、凭证输入或错误提示：
 * - 后端未接线得到 backend；
 * - 缺少管理员凭证得到 auth；
 * - 其余失败（管理 API 报错、网络不通、响应不符契约）得到 request，提示按错误码语义翻译。
 * refreshKey 变化时重新加载（增改后刷新列表、凭证变化时重取）。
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
        if (err instanceof BackendNotReadyError) {
          setResult({ status: 'not_ready', cause: 'backend', reason: err.message });
          return;
        }
        if (err instanceof AdminTokenRequiredError || (err instanceof AdminApiError && err.status === 401)) {
          // 401 时客户端已把被拒的 token 从内存清除，页面回到凭证输入
          setResult({ status: 'not_ready', cause: 'auth', reason: describeAdminError(err) });
          return;
        }
        setResult({ status: 'not_ready', cause: 'request', reason: describeAdminError(err) });
      },
    );
    return () => {
      alive = false;
    };
  }, [key, refreshKey]);

  return result;
}
