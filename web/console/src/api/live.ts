/**
 * live 适配层（design.md D3/D6）。
 *
 * live 模式下，后端尚未接线的页面 MUST 返回明确的未就绪结果，
 * 不伪造成功数据（spec「mock/live 数据切换」）。
 * 后端 change 落地一页，就在 LIVE_READY_PAGES 登记页键并从 NOT_READY_REASONS 移除原因，
 * 两张表互补且不相交，由 live.test.ts 校验。
 */
import type { PageKey } from '../router/route.js';

import { loadLiveCallers } from './live-callers.js';

/** 未接线页面的占位说明：页键 → 原因。只列尚未接线的页面。 */
export const NOT_READY_REASONS: Partial<Record<PageKey, string>> = {
  overview: '总览聚合各页指标，待坐席池、调度与容量相关后端 change 落地后接线。',
  pool: '坐席池状态数据由调度 change（add-seat-pool-scheduling）提供，尚未落地。',
  policy: '调度策略数据由调度 change 提供，尚未落地。',
  capacity: '容量数据由容量 change（add-capacity-control）提供，尚未落地。',
  channels: '通道与模型清单由各通道 change 提供注册信息，尚未落地。',
  ledger: '台账数据由台账 change（add-seat-ledger）按 contracts 台账事件 schema 落库后提供。',
  requests: '请求级明细由台账 change 落库后提供。',
  alerts: '告警与熔断状态由平台运维 change 提供，尚未落地。',
};

/**
 * live 模式下已接线的页键。
 * callers：接入方页接 add-platform-foundation 的管理 API，契约见 shared/contracts/openapi/admin-api.yaml。
 */
export const LIVE_READY_PAGES: readonly PageKey[] = ['callers'];

/** 未就绪错误：live 加载未接线页面时抛出。 */
export class BackendNotReadyError extends Error {
  constructor(readonly page: PageKey) {
    super(NOT_READY_REASONS[page] ?? `页面 ${page} 的后端尚未接线`);
    this.name = 'BackendNotReadyError';
  }
}

/** live 取数：已接线页面调真实 API，未接线页面抛 BackendNotReadyError，绝不返回伪造数据。 */
export function liveLoad<T>(key: PageKey): Promise<T> {
  if (key === 'callers') {
    return loadLiveCallers() as Promise<T>;
  }
  return Promise.reject(new BackendNotReadyError(key));
}
