import { useCallback, useEffect, useState } from 'react';

import { currentHash, formatHash, parseHash, type PageKey, type Route, type SubviewKey } from './route.js';

/**
 * hash 路由 hook：读当前路由、监听 hashchange、提供跳转。
 * 刷新保持：路由完全由 URL hash 派生，无额外状态。
 */
export function useHashRoute(): [Route, (tab: PageKey, view?: SubviewKey) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(currentHash()));

  useEffect(() => {
    const onHashChange = () => setRoute(parseHash(currentHash()));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigate = useCallback((tab: PageKey, view?: SubviewKey) => {
    const next = formatHash(tab, view);
    // hashchange 在部分环境异步触发（jsdom、部分浏览器排队），
    // 这里直接同步更新状态保证点击即切换；hashchange 监听器做去重兜底。
    setRoute(parseHash(next));
    if (window.location.hash !== next) {
      window.location.hash = next;
    }
  }, []);

  return [route, navigate];
}
