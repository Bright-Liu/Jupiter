import { useEffect, useState } from 'react';

import { isAdminApiError } from './admin-errors.js';
import { adapterApiBaseUrl, fetchAdapterHealth, fetchAdapterModels } from './adapter-client.js';
import { describeAdapterError } from './adapter-errors.js';
import { getAdapterToken, useAdapterSession } from './adapter-session.js';
import type { AdapterHealth, AdapterModel } from './types.js';

/**
 * 通道与模型页的 live 取数（task 4.3，镜像 live-callers.ts 风格）。
 *
 * 与其他页不同，这里没有单一的整页数据源，而是两路互相独立的探测：
 * - 健康探测 GET /health/ready：匿名，不需要任何凭证；
 * - 模型清单 GET /v1/models：需要 adapter caller key（独立凭证平面）。
 * 两路各自收敛成结果对象，任何一路失败都不让另一路失败，也不产生伪造值；
 * 无来源字段由页面显示「—」或占位块。
 */

/** 健康探测结果：ready 带就绪体；unreachable 说明原因，不伪造状态。 */
export type AdapterHealthOutcome =
  | { state: 'ready'; health: AdapterHealth }
  | { state: 'unreachable'; reason: string };

/**
 * 模型清单结果。auth 表示尚未输入 caller key 或 key 刚被 401 拒绝
 * （传输层已把被拒的 key 从内存清除并记录拒绝原因），页面渲染 key 输入；
 * error 是其余失败（服务报错、网络不通、响应不符契约）。
 */
export type AdapterModelsOutcome =
  | { state: 'ready'; models: AdapterModel[] }
  | { state: 'auth' }
  | { state: 'error'; reason: string };

/** 通道与模型页的 live 数据：两路探测各自的结果。 */
export interface LiveChannelsData {
  health: AdapterHealthOutcome;
  models: AdapterModelsOutcome;
}

/** 模型清单一路取数：无凭证得到 auth；401 归入 auth，其余失败得到 error。 */
async function loadAdapterModels(baseUrl: string, signal?: AbortSignal): Promise<AdapterModelsOutcome> {
  const key = getAdapterToken();
  if (key === null) return { state: 'auth' };
  try {
    return { state: 'ready', models: await fetchAdapterModels(baseUrl, key, signal) };
  } catch (error) {
    if (isAdminApiError(error) && error.status === 401) return { state: 'auth' };
    return { state: 'error', reason: describeAdapterError(error) };
  }
}

/**
 * 通道与模型页 live 取数。健康与模型并行探测；两路都只收敛、不抛出——
 * 探测失败是页面的合法状态（占位或提示），不是整页异常。
 */
export async function loadLiveChannels(signal?: AbortSignal): Promise<LiveChannelsData> {
  const baseUrl = adapterApiBaseUrl();
  const [health, models] = await Promise.all([
    fetchAdapterHealth(baseUrl, signal).then(
      (value): AdapterHealthOutcome => ({ state: 'ready', health: value }),
      (error: unknown): AdapterHealthOutcome => ({ state: 'unreachable', reason: describeAdapterError(error) }),
    ),
    loadAdapterModels(baseUrl, signal),
  ]);
  return { health, models };
}

/**
 * 通道与模型页的 live 取数 hook。loadLiveChannels 不抛出，所以没有错误分支；
 * caller key 的设置与清除（credentialVersion）触发重新加载，健康探测随之
 * 重发一次，无副作用。卸载后不再写状态（与 usePageData 同姿态）。
 */
export function useLiveChannels(): { status: 'loading' } | { status: 'ready'; data: LiveChannelsData } {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'ready'; data: LiveChannelsData }>(
    { status: 'loading' },
  );
  const session = useAdapterSession();

  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    loadLiveChannels(controller.signal).then((data) => {
      if (alive) setState({ status: 'ready', data });
    });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [session.credentialVersion]);

  return state;
}
