import {
  AdminNetworkError,
  AdminProtocolError,
  AdminRequestTimeoutError,
  AdminTokenRequiredError,
} from './admin-errors.js';
import { clearAdapterToken } from './adapter-session.js';
import { ADAPTER_PLANE_RULES, describeAdapterError } from './adapter-errors.js';
import { DEFAULT_REQUEST_TIMEOUT_MS, buildQueryUrl, expectArray, expectNumber, expectOneOf, expectRecord, expectString, readJson, toApiError } from './transport.js';
import type { AdapterHealth, AdapterModel } from './types.js';

/**
 * assistant-adapter API 客户端（task 4.3）。
 *
 * 对接 services/assistant-adapter 的两个只读端点：
 * - GET /health/ready：匿名（不携带任何凭证），探针 = PG + Redis；
 *   200 表示就绪、503 表示依赖故障，两种应答体都是就绪状态枚举
 *   { status, dependencies: { postgres, redis } }（shared/admission health/routes.ts）；
 * - GET /v1/models：需要 Authorization: Bearer <sk-seat- caller key>（caller key
 *   与管理 token 完全独立，取自 adapter-session），响应是 OpenAI 兼容 model list
 *   { object: 'list', data: [{ id, object: 'model', created, owned_by }] }，
 *   按调用方授权 patterns 过滤（server/app.ts handleListModels）。
 *
 * 错误体是 OpenAI 兼容 { error: { message, type, code, request_id? } }，code 全部
 * 在 contracts 错误码目录内；错误解析复用 transport.toApiError，会话联动按
 * ADAPTER_PLANE_RULES（401 清 adapter 凭证）。健康与模型两个函数自带请求骨架：
 * transport.bearerJsonRequest 绑定管理凭证平面且强制 Bearer 头，与匿名健康检查
 * 和独立 caller key 平面都不匹配，故不复用；URL 拼接、JSON 解析、错误解析与
 * 形态守卫仍取 transport 的同一份实现。
 */

/**
 * adapter API 的基址。缺省 /adapter：dev server 把该前缀代理到 SEAT_ADAPTER_URL
 * 并去掉前缀转发（adapter 端点挂在根路径 /health /v1，见 vite.config.ts）。
 * 部署后直连 adapter 时用 VITE_ADAPTER_API_BASE 覆盖为完整基址。
 */
export function adapterApiBaseUrl(): string {
  return (import.meta.env.VITE_ADAPTER_API_BASE ?? '/adapter').replace(/\/+$/, '');
}

/** 就绪状态的两种枚举值（shared/admission health/routes.ts 的 ReadinessBody）。 */
const HEALTH_STATUS = ['ok', 'unavailable'] as const;
const DEPENDENCY_STATUS = ['ok', 'unavailable'] as const;

/** /health/ready 的响应体守卫：只接受状态枚举，其他形态按契约违约拒绝。 */
function toAdapterHealth(body: unknown): AdapterHealth {
  const record = expectRecord(body, '就绪响应');
  const dependencies = expectRecord(record.dependencies, '字段 dependencies');
  return {
    status: expectOneOf(record.status, 'status', HEALTH_STATUS),
    dependencies: {
      postgres: expectOneOf(dependencies.postgres, 'dependencies.postgres', DEPENDENCY_STATUS),
      redis: expectOneOf(dependencies.redis, 'dependencies.redis', DEPENDENCY_STATUS),
    },
  };
}

/** /v1/models 的 data[] 元素守卫：id 原样取用，created/owned_by 是有来源字段。 */
function toAdapterModel(value: unknown): AdapterModel {
  const row = expectRecord(value, '模型条目');
  return {
    id: expectString(row.id, 'id'),
    created: expectNumber(row.created, 'created'),
    ownedBy: expectString(row.owned_by, 'owned_by'),
  };
}

/**
 * adapter 面的请求骨架：fetch 异常包成 AdminNetworkError；非 2xx 响应转成
 * AdminApiError 并按 ADAPTER_PLANE_RULES 联动 adapter 会话后抛出。token 为
 * null 表示匿名请求（健康检查），不携带 Authorization 头。响应一律不走缓存。
 * 超时（task 3.1，默认 15 秒）包成 AdminRequestTimeoutError——健康探测超时
 * 由调用方按 unreachable 收敛成降级占位，不整页报错。
 */
async function adapterJsonRequest(options: {
  baseUrl: string;
  method: 'GET';
  path: string;
  token: string | null;
  /** 外部取消信号；abort 原样抛出，由调用方静默。 */
  signal?: AbortSignal;
}): Promise<unknown> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.token !== null) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const timeoutController = new AbortController();
  const timer = setTimeout(
    () => timeoutController.abort(new DOMException('request timeout', 'TimeoutError')),
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const signal =
    options.signal === undefined
      ? timeoutController.signal
      : typeof AbortSignal.any === 'function'
        ? AbortSignal.any([options.signal, timeoutController.signal])
        : timeoutController.signal;
  let response: Response;
  try {
    response = await fetch(buildQueryUrl(options.baseUrl, options.path), {
      method: options.method,
      headers,
      // 凭证只来自 Authorization 头；带一次性明文的响应不得进入缓存
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'TimeoutError') {
      throw new AdminRequestTimeoutError(DEFAULT_REQUEST_TIMEOUT_MS);
    }
    if (options.signal?.aborted) throw cause;
    throw new AdminNetworkError(cause);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const failure = await toApiError(response);
    if (ADAPTER_PLANE_RULES.authRejected(failure)) {
      // caller key 被服务端拒绝：立刻从内存清除，页面回到重新输入
      clearAdapterToken(describeAdapterError(failure));
    }
    throw failure;
  }
  return readJson(response);
}

/**
 * 查询 assistant-adapter 就绪状态（匿名）。200 与 503 都是正常应答：
 * 200 status=ok（依赖全可用），503 status=unavailable（任一依赖故障）；
 * 两种情况都解析就绪体返回，由页面按 status 与 dependencies 呈现。
 * 其余状态（如网关 404/502）按错误处理。
 */
export async function fetchAdapterHealth(baseUrl: string, signal?: AbortSignal): Promise<AdapterHealth> {
  const timeoutController = new AbortController();
  const timer = setTimeout(
    () => timeoutController.abort(new DOMException('request timeout', 'TimeoutError')),
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const mergedSignal =
    signal === undefined
      ? timeoutController.signal
      : typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, timeoutController.signal])
        : timeoutController.signal;
  let response: Response;
  try {
    response = await fetch(buildQueryUrl(baseUrl, '/health/ready'), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      signal: mergedSignal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'TimeoutError') {
      throw new AdminRequestTimeoutError(DEFAULT_REQUEST_TIMEOUT_MS);
    }
    if (signal?.aborted) throw cause;
    throw new AdminNetworkError(cause);
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 200 || response.status === 503) {
    return toAdapterHealth(await readJson(response));
  }
  throw await toApiError(response);
}

/**
 * 查询 adapter 模型清单（需 caller key）。会话里没有 caller key 时抛
 * AdminTokenRequiredError，不发请求；401 时客户端已把被拒的 key 清除。
 * 响应 data[] 的顺序即服务端给的字典序，不做重排。
 */
export async function fetchAdapterModels(baseUrl: string, key: string, signal?: AbortSignal): Promise<AdapterModel[]> {
  if (key.trim().length === 0) throw new AdminTokenRequiredError();
  const body = await adapterJsonRequest({
    baseUrl,
    method: 'GET',
    path: '/v1/models',
    token: key,
    signal,
  });
  const record = expectRecord(body, '模型清单响应');
  if (record.object !== 'list') {
    throw new AdminProtocolError('模型清单响应的 object 不是 list');
  }
  return expectArray(record.data, 'data').map(toAdapterModel);
}
