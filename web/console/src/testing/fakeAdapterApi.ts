import { vi } from 'vitest';

import { errorBody, jsonResponse, type RecordedRequest } from './fakeAdminApi.js';

/**
 * 测试用假 assistant-adapter（task 4.3）。
 *
 * 替换全局 fetch，按 services/assistant-adapter 的只读端点行为应答，
 * 单元与浏览器级测试都不发真实网络请求。行为逐条对齐事实源码：
 * - shared/admission/src/health/routes.ts：/health/live 恒 200 {status:'ok'}；
 *   /health/ready 依赖全 ok 时 200、任一 unavailable 时 503，响应体只含
 *   状态枚举 { status, dependencies: { postgres, redis } }；
 * - services/assistant-adapter/src/server/app.ts handleListModels：
 *   /v1/models 需要 Authorization: Bearer caller key，缺头 401
 *   caller_api_key_required、key 不对 401 caller_api_key_invalid（防枚举，
 *   不区分原因），响应 { object:'list', data:[{ id, object:'model',
 *   created, owned_by }] }，按 id 字典序排序；
 * - 错误体是 OpenAI 兼容 { error: { message, type, code, request_id } }。
 *
 * 客户端缺省走同源前缀 /adapter（dev 代理再剥前缀转发到根），因此本假
 * API 同时接受带与不带 /adapter 前缀的路径；请求日志记录浏览器发出的
 * 原始路径。故障注入工厂可返回 Response，也可直接抛错模拟断网。
 */

/** 假 adapter 认识的唯一 caller key（sk-seat- caller key 与管理 token 相互独立）。 */
export const ADAPTER_KEY = 'test-adapter-token';

export { errorBody, jsonResponse };
export type { RecordedRequest };

/** /v1/models 的 data[] 元素线格式：与 handleListModels 的响应一致。 */
export interface FakeWireModel {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
}

/** 就绪响应体：只含状态枚举（shared/admission health/routes.ts ReadinessBody）。 */
export interface FakeReadyBody {
  status: 'ok' | 'unavailable';
  dependencies: { postgres: 'ok' | 'unavailable'; redis: 'ok' | 'unavailable' };
}

/** 假 adapter API 实例：安装后接管全局 fetch。ready 与 models 是可变 seed。 */
export interface FakeAdapterApi {
  fetchMock: ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;
  /** 按到达顺序记录的请求。 */
  requests: RecordedRequest[];
  /** GET /health/ready 的应答体；status 改为 unavailable 时服务端回 503。 */
  ready: FakeReadyBody;
  /** GET /v1/models 的 data[]（服务端按 id 字典序排序后返回）。 */
  models: FakeWireModel[];
  /** 故障注入：键为 `${method} ${path}`（原始路径）；工厂抛错即模拟断网。 */
  failures: Map<string, () => Response>;
  /** 卸载：恢复全局 fetch 并清空记录。 */
  uninstall(): void;
}

class Rejection {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
  ) {}
}

/** 缺省模型清单：三个模型，id 与 mock fixtures 的演示清单刻意不同，便于断言 live 行为。 */
function defaultModels(): FakeWireModel[] {
  const created = 1766100000;
  return [
    { id: 'ge-assistant-delta', object: 'model', created, owned_by: 'jupiter' },
    { id: 'ge-assistant-echo', object: 'model', created, owned_by: 'jupiter' },
    { id: 'agy-gemini-5-flash', object: 'model', created, owned_by: 'jupiter' },
  ];
}

/**
 * 安装假 adapter API 并返回操作句柄。默认 ready 全 ok、模型三条；
 * caller key 是 ADAPTER_KEY，其余一律 401。
 */
export function installFakeAdapterApi(): FakeAdapterApi {
  const ready: FakeReadyBody = { status: 'ok', dependencies: { postgres: 'ok', redis: 'ok' } };
  const models: FakeWireModel[] = defaultModels();
  const requests: RecordedRequest[] = [];
  const failures = new Map<string, () => Response>();
  let seq = 400;

  const handle = (
    ctx: { method: string; path: string; requestId: string },
    authorization: string | null,
  ): Response => {
    const { method, path, requestId } = ctx;
    const failure = failures.get(`${method} ${path}`);
    if (failure) return failure();

    if (method === 'GET' && path === '/health/live') {
      return jsonResponse(200, { status: 'ok' }, requestId);
    }
    if (method === 'GET' && path === '/health/ready') {
      // 与真实服务一致：依赖故障时状态码 503，响应体仍是就绪状态枚举
      const httpStatus = ready.status === 'ok' ? 200 : 503;
      return jsonResponse(httpStatus, { status: ready.status, dependencies: { ...ready.dependencies } }, requestId);
    }
    if (method === 'GET' && path === '/v1/models') {
      const presented = authorization !== null ? /^Bearer (\S+)$/.exec(authorization)?.[1] : undefined;
      // 缺 Authorization 头与格式错误区分开，语义对齐 caller-auth.ts
      if (presented === undefined) {
        throw new Rejection(401, 'caller_api_key_required', 'caller API key required');
      }
      if (presented !== ADAPTER_KEY) {
        throw new Rejection(401, 'caller_api_key_invalid', 'invalid caller API key');
      }
      const data = [...models].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return jsonResponse(200, { object: 'list', data }, requestId);
    }
    throw new Rejection(404, 'invalid_request', 'route not found');
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://localhost:3000/');
    const headers = new Headers(init?.headers);
    const authorization = headers.get('authorization');
    requests.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: undefined,
      authorization,
      contentType: headers.get('content-type'),
    });
    seq += 1;
    // 客户端可能带同源前缀 /adapter（dev 代理负责剥掉），路由前先剥掉
    const path = url.pathname.replace(/^\/adapter(?=\/)/, '');
    try {
      return handle(
        { method: (init?.method ?? 'GET').toUpperCase(), path, requestId: `req_fake_${seq}` },
        authorization,
      );
    } catch (error) {
      if (error instanceof Rejection) {
        return jsonResponse(error.status, errorBody(error.code, error.message, `req_fake_${seq}`), `req_fake_${seq}`);
      }
      throw error;
    }
  });

  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    requests,
    ready,
    models,
    failures,
    uninstall(): void {
      vi.unstubAllGlobals();
    },
  };
}

/** 取某条路由的请求记录（path 是浏览器发出的原始路径，含 /adapter 前缀时原样保留）。 */
export function requestsToAdapter(api: FakeAdapterApi, method: string, path: string): RecordedRequest[] {
  return api.requests.filter((r) => r.method === method && r.path === path);
}
