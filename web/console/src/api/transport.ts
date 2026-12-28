import {
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminRequestTimeoutError,
  AdminTokenRequiredError,
} from './admin-errors.js';
import { clearAdminToken, demoteToReadOnly, getAdminToken } from './admin-session.js';

/**
 * console 共享传输核心（task 1）。
 *
 * 管理面（admin-client）与后续接入的台账面共用同一套 Bearer 请求骨架：
 * token 都取自 admin-session 的同一内存变量，fetch 选项、错误响应解析与
 * 响应形态守卫只在本文件实现一份。各 API 面通过 PlaneRules 声明自己的
 * 错误语义（哪些码算凭证被拒、哪些算越权），传输层不感知具体错误码。
 *
 * 请求超时与取消（complete-console-operations task 3.1）：每次请求默认
 * 15 秒超时，调用方可传外部 AbortSignal（组件卸载取消）。超时转成
 * AdminRequestTimeoutError；外部 abort 原样抛出 AbortError 由调用方静默。
 * 两者都不清除凭证、不降级角色——只有服务端 401/403 才联动会话。
 */

/** 各 API 面的错误语义：传输层按判定结果联动会话，具体错误码由各面自行定义。 */
export interface PlaneRules {
  /** 返回 true 表示凭证被服务端拒绝，传输层随即清除凭证。 */
  authRejected: (e: AdminApiError) => boolean;
  /** 返回 true 表示凭证有效但角色权限不足，传输层随即把会话降级为只读。 */
  readOnlyDemoted: (e: AdminApiError) => boolean;
  /** 把错误翻译成给用户看的提示，作为清除凭证时留下的拒绝原因。 */
  describeError: (e: unknown) => string;
}

// ---------- 请求 ----------

/** 请求超时缺省值（毫秒）。服务端 15 秒不响应即按超时失败，绝不无限 pending。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 组合外部 signal 与超时 signal：任一触发都 abort。AbortSignal.any 在
 * 目标环境（Node 22+ 与现代浏览器）可用，不可用时手写转发兜底。
 */
function combineSignals(external: AbortSignal | undefined, timeoutSignal: AbortSignal): AbortSignal {
  if (external === undefined) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([external, timeoutSignal]);
  const merged = new AbortController();
  const forward = (source: AbortSignal) => {
    if (source.aborted) {
      merged.abort(source.reason);
      return;
    }
    source.addEventListener('abort', () => merged.abort(source.reason), { once: true });
  };
  forward(external);
  forward(timeoutSignal);
  return merged.signal;
}

/** 拼接请求 URL：baseUrl 由各 API 面传入，query 存在时转成 URLSearchParams。 */
export function buildQueryUrl(baseUrl: string, path: string, query?: Record<string, string>): string {
  const search = query !== undefined ? new URLSearchParams(query).toString() : '';
  return `${baseUrl}${path}${search.length > 0 ? `?${search}` : ''}`;
}

/** 读取成功响应的 JSON 体；响应体不是 JSON 时按契约违约处理。 */
export async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new AdminProtocolError('成功响应不是 JSON');
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 把错误响应转成 AdminApiError：解析 { error: { message, code, request_id } }，
 * request_id 缺失时回退到响应头 x-request-id。不做会话联动，联动判定
 * 由调用方的 PlaneRules 决定。
 */
export async function toApiError(response: Response): Promise<AdminApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // 错误体不是 JSON（如网关返回的 HTML 页）：按没有错误码处理，状态照常保留
  }
  const error = isRecord(body) && isRecord(body.error) ? body.error : null;
  const code = typeof error?.code === 'string' ? error.code : null;
  const serverMessage = typeof error?.message === 'string' ? error.message : '';
  const requestId =
    typeof error?.request_id === 'string' ? error.request_id : response.headers.get('x-request-id');
  return new AdminApiError(response.status, code, requestId, serverMessage);
}

/**
 * 共享的 Bearer JSON 请求骨架。行为约定：
 * - 会话里没有 token 时抛 AdminTokenRequiredError，不发请求；
 * - 请求头恒带 Authorization: Bearer 与 Accept: application/json，
 *   Content-Type: application/json 仅在有请求体时携带；
 * - 凭证只来自 Bearer 头（credentials: 'omit'），响应一律不走缓存（cache: 'no-store'）；
 * - fetch 异常包成 AdminNetworkError；非 2xx 响应转成 AdminApiError，
 *   并按 rules 联动会话后抛出；
 * - 超时（默认 15 秒，timeoutMs 可配）转成 AdminRequestTimeoutError；
 *   外部 signal abort 原样抛出 AbortError（DOMException），调用方静默处理。
 */
export async function bearerJsonRequest(options: {
  baseUrl: string;
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  query?: Record<string, string>;
  body?: object;
  rules: PlaneRules;
  /** 超时毫秒数；缺省 DEFAULT_REQUEST_TIMEOUT_MS。 */
  timeoutMs?: number;
  /** 外部取消信号（组件卸载等）；abort 时请求中断并原样抛出 AbortError。 */
  signal?: AbortSignal;
}): Promise<unknown> {
  const token = getAdminToken();
  if (token === null) throw new AdminTokenRequiredError();

  const url = buildQueryUrl(options.baseUrl, options.path, options.query);
  const hasBody = options.body !== undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const timer = setTimeout(
    () => timeoutController.abort(new DOMException('request timeout', 'TimeoutError')),
    timeoutMs,
  );
  const signal = combineSignals(options.signal, timeoutController.signal);
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(options.body) : undefined,
      // 凭证只来自 Bearer 头；带一次性明文的响应不得进入缓存
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  } catch (cause) {
    // 超时与外部 abort 都走 fetch reject：按 reason 区分——超时包成
    // AdminRequestTimeoutError 给中文文案；外部 abort 原样抛出让调用方静默。
    if (cause instanceof DOMException && cause.name === 'TimeoutError') {
      throw new AdminRequestTimeoutError(timeoutMs);
    }
    if (options.signal?.aborted) throw cause;
    throw new AdminNetworkError(cause);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const failure = await toApiError(response);
    if (options.rules.authRejected(failure)) {
      // 凭证被服务端拒绝：立刻从内存清除，页面回到重新输入
      clearAdminToken(options.rules.describeError(failure));
    }
    if (options.rules.readOnlyDemoted(failure)) {
      // 凭证有效但角色权限不足：降级为只读视图
      demoteToReadOnly();
    }
    throw failure;
  }
  return readJson(response);
}

// ---------- 响应形态守卫 ----------

export function expectRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value)) throw new AdminProtocolError(`${what} 不是 JSON 对象`);
  return value;
}

export function expectArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new AdminProtocolError(`${what} 不是数组`);
  return value;
}

export function expectString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new AdminProtocolError(`字段 ${field} 缺失或不是字符串`);
  return value;
}

export function expectOptionalString(value: unknown, field: string): string | null {
  return value === null ? null : expectString(value, field);
}

export function expectNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new AdminProtocolError(`字段 ${field} 缺失或不是数字`);
  return value;
}

export function expectStringArray(value: unknown, field: string): string[] {
  return expectArray(value, `字段 ${field}`).map((item) => expectString(item, field));
}

export function expectOneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  const text = expectString(value, field);
  if (!(allowed as readonly string[]).includes(text)) throw new AdminProtocolError(`字段 ${field} 的取值 ${text} 不在契约枚举内`);
  return text as T;
}
