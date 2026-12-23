/**
 * mock 数据注册表（design.md D2/D3，add-console-ledger-live task 5 放宽）。
 *
 * api/ 目录在骨架任务后冻结：各页面目录自持 fixtures 与 mock 实现，
 * 通过 registerMock 登记本页取数函数，api 不反向依赖 pages。
 *
 * task 5 起注册表同时承载两类键：
 * - 页面键（PageKey，如 'ledger'）：整页数据一次取回，loader 不带查询参数；
 * - 数据集键（如 'ledger:attempts'，见 api/ledger-data.ts 的 DatasetKey）：
 *   分页数据集，loader 收到可选的查询参数对象。
 * 两者都是字符串，Map 统一存取；loadPageData 的行为不变。
 */

type MockLoader = (query?: unknown) => Promise<unknown>;

const registry = new Map<string, MockLoader>();

/** 页面或数据集模块登记自己的 mock 取数函数；重复登记以后者为准（便于测试覆盖）。 */
export function registerMock<T>(key: string, loader: (query?: unknown) => Promise<T>): void {
  registry.set(key, loader as MockLoader);
}

/** 取页面或数据集的 mock 取数函数；未登记返回 undefined（视为接线缺口）。 */
export function getMockLoader(key: string): MockLoader | undefined {
  return registry.get(key);
}

/** 测试用：清空注册表。 */
export function resetMockRegistry(): void {
  registry.clear();
}
