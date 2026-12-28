import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AdminApiError,
  AdminNetworkError,
  AdminProtocolError,
  AdminRequestTimeoutError,
  AdminTokenRequiredError,
  describeAdminError,
} from './admin-errors.js';
import { getAdminSession, getAdminToken, resetAdminSession, setAdminToken } from './admin-session.js';
import { DEFAULT_REQUEST_TIMEOUT_MS, bearerJsonRequest, type PlaneRules } from './transport.js';

/**
 * 共享传输层的超时与取消单测（complete-console-operations task 3.1）：
 * 可控延迟 fetch 覆盖超时、外部 abort、成功后 timer 清理；并钉住
 * 「超时/abort 不清凭证、不降级角色」的会话语义。
 */

const RULES: PlaneRules = {
  authRejected: (e) => e.status === 401 && e.code === 'admin_unauthorized',
  readOnlyDemoted: (e) => e.code === 'admin_forbidden',
  describeError: describeAdminError,
};

/**
 * 仿真真实 fetch 的 abort 语义：请求本身永不完成（需要响应的测试另设
 * 实现），signal 已 abort 或中途 abort 时以 signal.reason reject——这是
 * 浏览器对 aborted fetch 的行为，transport 的超时/abort 区分正建立在
 * 这个 reject 语义上，stub 必须同构。
 */
function abortAwareFetch(_url: unknown, init?: RequestInit): Promise<Response> {
  const signal = init?.signal;
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
  }
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason ?? new DOMException('aborted', 'AbortError')), {
      once: true,
    });
  });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  setAdminToken('test-token');
  fetchMock = vi.fn(abortAwareFetch);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetAdminSession();
});

describe('请求超时（默认 15 秒）', () => {
  it('服务端超时不响应：抛 AdminRequestTimeoutError，文案带秒数', async () => {
    const promise = bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES });
    const assertion = expect(promise).rejects.toBeInstanceOf(AdminRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS + 1);
    await assertion;
    const error = new AdminRequestTimeoutError(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(describeAdminError(error)).toBe('请求超时（15 秒），请检查网络或稍后重试');
  });

  it('timeoutMs 可配置：按传入值触发', async () => {
    const promise = bearerJsonRequest({
      baseUrl: '',
      method: 'GET',
      path: '/admin/v1/x',
      rules: RULES,
      timeoutMs: 50,
    });
    const assertion = expect(promise).rejects.toBeInstanceOf(AdminRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(51);
    await assertion;
  });

  it('超时不清除凭证、不降级角色', async () => {
    const promise = bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES });
    const assertion = expect(promise).rejects.toBeInstanceOf(AdminRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS + 1);
    await assertion;
    // 会话未被联动：token 仍在、角色仍是 admin
    expect(getAdminToken()).toBe('test-token');
    expect(getAdminSession().role).toBe('admin');
    expect(getAdminSession().rejection).toBeNull();
  });

  it('成功响应后 timer 已清理（无遗留挂起定时器）', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const body = await bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES });
    expect(body).toEqual({ ok: true });
    // 若 clearTimeout 缺失，这里会剩一个 15 秒的挂起定时器
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS + 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('失败响应后 timer 同样清理', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { message: 'x', code: 'admin_unauthorized', request_id: 'req_1' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await expect(
      bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES }),
    ).rejects.toBeInstanceOf(AdminApiError);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('外部 AbortSignal', () => {
  it('外部 abort：原样抛出 AbortError（不是网络错误包装）', async () => {
    const controller = new AbortController();
    const promise = bearerJsonRequest({
      baseUrl: '',
      method: 'GET',
      path: '/admin/v1/x',
      rules: RULES,
      signal: controller.signal,
    });
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    await expect(promise.catch((e: unknown) => Promise.reject(e))).rejects.not.toBeInstanceOf(AdminNetworkError);
  });

  it('外部 abort 不清除凭证、不降级角色', async () => {
    const controller = new AbortController();
    const promise = bearerJsonRequest({
      baseUrl: '',
      method: 'GET',
      path: '/admin/v1/x',
      rules: RULES,
      signal: controller.signal,
    });
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
    expect(getAdminToken()).toBe('test-token');
    expect(getAdminSession().role).toBe('admin');
  });

  it('外部已 abort 的 signal：立即以 AbortError 失败', async () => {
    const controller = new AbortController();
    controller.abort();
    // transport 把 signal 交给 fetch 后依赖 fetch 自身的 abort 语义（浏览器
    // 同样行为）：fetch 函数被调用，但对已 abort 的 signal 立即 reject。
    await expect(
      bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('外部 abort 与超时竞争：先触发者生效', async () => {
    const controller = new AbortController();
    const promise = bearerJsonRequest({
      baseUrl: '',
      method: 'GET',
      path: '/admin/v1/x',
      rules: RULES,
      signal: controller.signal,
      timeoutMs: 1_000,
    });
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await assertion;
  });
});

describe('既有错误语义不回归', () => {
  it('无 token 时抛 AdminTokenRequiredError，不发请求', async () => {
    resetAdminSession();
    await expect(
      bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES }),
    ).rejects.toBeInstanceOf(AdminTokenRequiredError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('网络失败包成 AdminNetworkError', async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    await expect(
      bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES }),
    ).rejects.toBeInstanceOf(AdminNetworkError);
  });

  it('401 按规则清除凭证并留下拒绝原因', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { message: 'x', code: 'admin_unauthorized', request_id: 'req_1' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await expect(
      bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES }),
    ).rejects.toBeInstanceOf(AdminApiError);
    expect(getAdminToken()).toBeNull();
    expect(getAdminSession().rejection).not.toBeNull();
  });

  it('成功响应不是 JSON 按协议违约处理', async () => {
    fetchMock.mockImplementation(async () => new Response('<html>', { status: 200 }));
    await expect(
      bearerJsonRequest({ baseUrl: '', method: 'GET', path: '/admin/v1/x', rules: RULES }),
    ).rejects.toBeInstanceOf(AdminProtocolError);
  });
});
