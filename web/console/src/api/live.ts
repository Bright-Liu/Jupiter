/**
 * live 适配层（design.md D3/D6；complete-console-operations task 1.4 更新）。
 *
 * 九页已全部接线：callers/channels 走整页 loader，其余七页走数据集式
 * useDataset（台账见 api/ledger-data.ts，调度/容量见 api/console-data.ts），
 * live 取数不经由本入口。NOT_READY_REASONS 保留为空表：后端仍有真实缺口
 * （逐日储备序列、Alertmanager 栈、取消排空端点等），缺口由各页块级
 * MissingDataSource 占位表达，不伪造数据；承接 change 见各页数据层注释。
 */
import type { PageKey } from '../router/route.js';

import { AdminProtocolError } from './admin-errors.js';
import { loadLiveCallers } from './live-callers.js';
import { loadLiveChannels } from './live-channels.js';

/**
 * 未接线页面占位说明：九页均已接线，此表恒为空。保留导出以维持
 * live.test.ts 的互补断言（就绪表 ∪ 原因表 = 全部页键且不相交）与
 * BackendNotReadyError 的文案来源（mock 注册缺失时仍会用到）。
 */
export const NOT_READY_REASONS: Partial<Record<PageKey, string>> = {};

/**
 * live 模式下已接线的页键（九页全集）：
 * - callers：接入方页接 add-platform-foundation 的管理 API（api/live-callers.ts），
 *   契约见 shared/contracts/openapi/admin-api.yaml；
 * - channels：通道与模型页接 assistant-adapter 的健康与模型端点（api/live-channels.ts），
 *   健康匿名、模型需独立 caller key，无来源字段显示占位；
 * - ledger/requests：台账与请求监控走台账 API 数据集（api/ledger-data.ts）；
 * - overview/pool/policy/capacity/alerts：走调度/容量数据集（api/console-data.ts），
 *   后端缺口按块显示「数据源未提供」，见 design 第 2 节数据源映射表。
 */
export const LIVE_READY_PAGES: readonly PageKey[] = [
  'overview',
  'pool',
  'policy',
  'capacity',
  'channels',
  'ledger',
  'requests',
  'alerts',
  'callers',
];

/** 未就绪错误：mock 模式下页面/数据集未注册模拟器时抛出（接线缺口）。 */
export class BackendNotReadyError extends Error {
  constructor(readonly page: PageKey) {
    super(NOT_READY_REASONS[page] ?? `页面 ${page} 的 mock fixtures 未注册（live 九页已全接线）`);
    this.name = 'BackendNotReadyError';
  }
}

/**
 * live 取数裁定：callers 调真实管理 API；channels 调 assistant-adapter 的
 * 健康与模型端点；其余七页已改为数据集取数（useDataset + 各 loadX），整页
 * 加载语义不存在，误经此入口取数按协议错误拒绝，不返回伪造数据。
 */
export function liveLoad<T>(key: PageKey, signal?: AbortSignal): Promise<T> {
  if (key === 'callers') {
    return loadLiveCallers(signal) as Promise<T>;
  }
  if (key === 'channels') {
    return loadLiveChannels(signal) as Promise<T>;
  }
  return Promise.reject(new AdminProtocolError(`页面 ${key} 使用数据集取数，不经由 liveLoad`));
}
