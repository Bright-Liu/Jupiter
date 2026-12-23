import { useEffect, useState } from 'react';

import type { PageKey } from '../router/route.js';
import { AdminApiError, AdminTokenRequiredError } from './admin-errors.js';
import { getApiMode } from './client.js';
import {
  fetchAttempts,
  fetchIdentityUsage,
  fetchModelUsage,
  fetchReconciliation,
} from './ledger-client.js';
import { describeLedgerError } from './ledger-errors.js';
import { BackendNotReadyError } from './live.js';
import { getMockLoader } from './registry.js';
import type {
  AttemptRow,
  AttemptsQuery,
  DatasetResult,
  IdentityAggregateRow,
  IdentityUsageQuery,
  ModelUsageQuery,
  ModelUsageRow,
  ReconciliationQuery,
  ReconciliationRow,
} from './types.js';

/**
 * 台账数据集的模式切换与取数 hook（add-console-ledger-live task 5）。
 *
 * 与 client.ts 的整页取数（loadPageData）并行：台账与请求监控改造成分页
 * 数据集后，页面按数据集键取数——live 走 ledger-client 的 fetch 函数，
 * mock 走 registry 里登记的模拟器（见 ledger-mock.ts）。数据集键是字符串
 * 字面量，带页面前缀避免与页面键混淆。
 */

/** 台账与请求监控的分页数据集键。 */
export type DatasetKey =
  | 'ledger:attempts'
  | 'ledger:models'
  | 'ledger:identities'
  | 'ledger:recon-quota-diff'
  | 'ledger:recon-aggregate'
  | 'requests:attempts';

/**
 * 数据集加载状态：loading 中间态；ready 带数据；error 带原因分类——
 * auth 是凭证缺失或被 401 拒绝（页面回到 token 输入），request 是其余
 * 失败（未注册、服务报错、网络不通、响应不符契约）。
 */
export type DatasetState<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; cause: 'auth' | 'request'; reason: string };

/**
 * 数据集取数 hook：挂载或 deps 变化时加载，卸载后不再写状态（同
 * usePageData 姿态）。错误按原因分类，提示走台账面文案表
 * describeLedgerError。
 */
export function useDataset<T>(load: () => Promise<T>, deps: readonly unknown[]): DatasetState<T> {
  const [state, setState] = useState<DatasetState<T>>({ status: 'loading' });

  useEffect(() => {
    let alive = true;
    load().then(
      (data) => {
        if (alive) setState({ status: 'ready', data });
      },
      (err: unknown) => {
        if (!alive) return;
        if (err instanceof AdminTokenRequiredError || (err instanceof AdminApiError && err.status === 401)) {
          // 401 时传输层已把被拒的 token 清除，页面回到凭证输入
          setState({ status: 'error', cause: 'auth', reason: describeLedgerError(err) });
          return;
        }
        setState({ status: 'error', cause: 'request', reason: describeLedgerError(err) });
      },
    );
    return () => {
      alive = false;
    };
  }, deps);

  return state;
}

/**
 * 数据集取数的公共骨架：live 走调用方给定的 fetch 实现；mock 查注册表，
 * 未注册按接线缺口抛 BackendNotReadyError（cause 取数据集所属页键）。
 */
async function loadDataset<T>(
  key: DatasetKey,
  notReadyPage: PageKey,
  live: () => Promise<T>,
  query: unknown,
): Promise<T> {
  if (getApiMode() === 'live') {
    return live();
  }
  const loader = getMockLoader(key);
  if (!loader) {
    throw new BackendNotReadyError(notReadyPage);
  }
  return (await loader(query)) as T;
}

/** 尝试明细分页查询。live 走 /ledger/v1/attempts；mock 走 ledger:attempts 数据集。 */
export async function loadAttempts(query: AttemptsQuery): Promise<DatasetResult<AttemptRow>> {
  return loadDataset('ledger:attempts', 'ledger', () => fetchAttempts(query), query);
}

/** 模型用量分页聚合。live 走 /ledger/v1/aggregate/models；mock 走 ledger:models 数据集。 */
export async function loadModelUsage(query: ModelUsageQuery): Promise<DatasetResult<ModelUsageRow>> {
  return loadDataset('ledger:models', 'ledger', () => fetchModelUsage(query), query);
}

/**
 * 坐席身份用量聚合（不分页）。live 走 /ledger/v1/aggregate/identities；
 * mock 走 ledger:identities 数据集。
 */
export async function loadIdentityUsage(query: IdentityUsageQuery): Promise<IdentityAggregateRow[]> {
  return loadDataset('ledger:identities', 'ledger', () => fetchIdentityUsage(query), query);
}

/** 对账报告分页查询：report_type 决定数据集键，live 与 mock 同键取数。 */
export async function loadReconciliation(query: ReconciliationQuery): Promise<DatasetResult<ReconciliationRow>> {
  const key: DatasetKey =
    query.reportType === 'aggregate_check' ? 'ledger:recon-aggregate' : 'ledger:recon-quota-diff';
  return loadDataset(key, 'ledger', () => fetchReconciliation(query), query);
}

/** 请求监控页的尝试明细分页查询；mock 走 requests:attempts 数据集。 */
export async function loadRequestAttempts(query: AttemptsQuery): Promise<DatasetResult<AttemptRow>> {
  return loadDataset('requests:attempts', 'requests', () => fetchAttempts(query), query);
}
