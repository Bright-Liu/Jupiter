/**
 * 数据源切换（design.md D3）：VITE_API_MODE=mock|live，缺省 mock。
 * mock 模式读各页注册的 fixtures 实现；live 模式走 live 适配层。
 */
import type { PageKey } from '../router/route.js';
import { getMockLoader } from './registry.js';
import { BackendNotReadyError, liveLoad } from './live.js';

export type ApiMode = 'mock' | 'live';

export function getApiMode(): ApiMode {
  return import.meta.env.VITE_API_MODE === 'live' ? 'live' : 'mock';
}

/**
 * 页面不可用的原因分类：
 * - backend：mock 模式下页面未注册 fixtures（接线缺口）；live 模式九页已全接线，不再出现；
 * - auth：缺少或丢失管理员凭证，页面改为渲染 token 输入；
 * - request：管理 API 请求失败或响应不符契约。
 */
export type PageUnavailableCause = 'backend' | 'auth' | 'request';

/** 页面数据加载结果：ready 带数据；not_ready 带原因分类与说明；loading 中间态。 */
export type PageResult<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'not_ready'; cause: PageUnavailableCause; reason: string };

export async function loadPageData<T>(key: PageKey, signal?: AbortSignal): Promise<T> {
  if (getApiMode() === 'live') {
    return liveLoad<T>(key, signal);
  }
  const loader = getMockLoader(key);
  if (!loader) {
    // mock 模式下页面未注册 fixtures 属接线缺口，按未就绪处理并说明原因。
    throw new BackendNotReadyError(key);
  }
  return loader() as Promise<T>;
}
