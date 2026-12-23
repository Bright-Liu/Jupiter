/**
 * mock 数据注册表（design.md D2/D3）。
 *
 * api/ 目录在骨架任务后冻结：各页面目录自持 fixtures 与 mock 实现，
 * 通过 registerMock 登记本页取数函数，api 不反向依赖 pages。
 */
import type { PageKey } from '../router/route.js';

type MockLoader = () => Promise<unknown>;

const registry = new Map<PageKey, MockLoader>();

/** 页面模块登记自己的 mock 取数函数；重复登记以后者为准（便于测试覆盖）。 */
export function registerMock<T>(key: PageKey, loader: () => Promise<T>): void {
  registry.set(key, loader as MockLoader);
}

/** 取页面的 mock 取数函数；未登记返回 undefined（视为接线缺口）。 */
export function getMockLoader(key: PageKey): MockLoader | undefined {
  return registry.get(key);
}

/** 测试用：清空注册表。 */
export function resetMockRegistry(): void {
  registry.clear();
}
