import { describe, expect, it } from 'vitest';

import { KubernetesSecretStore, type K8sHttpRequest, type K8sHttpResponse } from '../../src/upstream/k8s-secret-store.js';
import { SecretStoreFailure } from '../../src/upstream/oauth-token-provider.js';

const OLD_TOKEN = '1//0old-synthetic-refresh';
const NEW_TOKEN = '1//0new-synthetic-refresh';

/** 可编程 K8s API 桩：按脚本返回队列中的响应，记录全部请求。 */
function scriptedApi(handlers: Array<(req: K8sHttpRequest) => K8sHttpResponse>) {
  const requests: K8sHttpRequest[] = [];
  let index = 0;
  const impl = async (req: K8sHttpRequest): Promise<K8sHttpResponse> => {
    requests.push({ ...req, body: req.body ?? null });
    const handler = handlers[Math.min(index, handlers.length - 1)];
    index += 1;
    return handler(req);
  };
  return { requests, impl, count: () => index };
}

function secretDoc(refreshToken: string, resourceVersion: string): K8sHttpResponse {
  return {
    status: 200,
    body: JSON.stringify({
      data: {
        refresh_token: Buffer.from(refreshToken).toString('base64'),
        client_id: Buffer.from('test-client-id').toString('base64'),
        client_secret: Buffer.from('GOCSPX-synthetic').toString('base64'),
      },
      metadata: { resourceVersion },
    }),
  };
}

function makeStore(impl: (req: K8sHttpRequest) => Promise<K8sHttpResponse>): KubernetesSecretStore {
  return new KubernetesSecretStore({
    namespace: 'jupiter',
    secretName: 'assistant-adapter-ge-oauth',
    apiBaseUrl: 'https://kubernetes.default.svc',
    requestImpl: impl,
    retryLimit: 3,
  });
}

describe('KubernetesSecretStore.compareAndUpdateRefreshToken（tasks 2.4）', () => {
  it('成功路径：GET 取 resourceVersion 后 merge patch，仅改 refresh_token 与注解', async () => {
    const api = scriptedApi([
      () => secretDoc(OLD_TOKEN, '42'),
      () => ({ status: 200, body: '{"metadata":{"resourceVersion":"43"}}' }),
    ]);
    const store = makeStore(api.impl);

    const result = await store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {
      'jupiter/rotated-at': '2026-12-29T00:00:00Z',
      'jupiter/credential-status': 'active',
    });

    expect(result).toBe('updated');
    expect(api.count()).toBe(2);
    const patch = api.requests[1]!;
    expect(patch.method).toBe('PATCH');
    expect(patch.headers['content-type']).toBe('application/merge-patch+json');
    expect(patch.url).toBe('https://kubernetes.default.svc/api/v1/namespaces/jupiter/secrets/assistant-adapter-ge-oauth');
    const body = JSON.parse(patch.body ?? '{}') as {
      data: Record<string, string>;
      metadata: { resourceVersion: string; annotations: Record<string, string> };
    };
    // merge patch 只含 refresh_token 键（base64）与注解；绝不动 client_id/client_secret。
    expect(Object.keys(body.data)).toEqual(['refresh_token']);
    expect(Buffer.from(body.data['refresh_token']!, 'base64').toString()).toBe(NEW_TOKEN);
    expect(body.metadata.resourceVersion).toBe('42');
    expect(body.metadata.annotations['jupiter/rotated-at']).toBe('2026-12-29T00:00:00Z');
    expect(JSON.stringify(body)).not.toContain('GOCSPX-');
  });

  it('Secret 当前值已是新值 → unchanged，不发 patch（他副本已写回）', async () => {
    const api = scriptedApi([() => secretDoc(NEW_TOKEN, '44')]);
    const store = makeStore(api.impl);

    await expect(store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {})).resolves.toBe('unchanged');
    expect(api.count()).toBe(1);
    expect(api.requests.every((r) => r.method === 'GET')).toBe(true);
  });

  it('Secret 当前值是第三方写入的其他值 → unchanged 不覆盖（不丢他态）', async () => {
    const api = scriptedApi([() => secretDoc('1//0third-party-value', '45')]);
    const store = makeStore(api.impl);

    await expect(store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {})).resolves.toBe('unchanged');
    expect(api.count()).toBe(1);
  });

  it('409 冲突重读重试后成功', async () => {
    const api = scriptedApi([
      () => secretDoc(OLD_TOKEN, '42'),
      () => ({ status: 409, body: '{"reason":"Conflict"}' }),
      () => secretDoc(OLD_TOKEN, '43'),
      () => ({ status: 200, body: '{"metadata":{"resourceVersion":"44"}}' }),
    ]);
    const store = makeStore(api.impl);

    await expect(store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {})).resolves.toBe('updated');
    expect(api.count()).toBe(4);
    // 第二次 patch 用重读到的 resourceVersion。
    const secondPatch = JSON.parse(api.requests[3]!.body ?? '{}') as { metadata: { resourceVersion: string } };
    expect(secondPatch.metadata.resourceVersion).toBe('43');
  });

  it('409 耗尽 → conflict_exhausted 失败（不删除不清空，旧值语义保留）', async () => {
    const api = scriptedApi([
      () => secretDoc(OLD_TOKEN, '42'),
      () => ({ status: 409, body: '{"reason":"Conflict"}' }),
      () => secretDoc(OLD_TOKEN, '43'),
      () => ({ status: 409, body: '{"reason":"Conflict"}' }),
      () => secretDoc(OLD_TOKEN, '44'),
      () => ({ status: 409, body: '{"reason":"Conflict"}' }),
    ]);
    const store = makeStore(api.impl);

    await expect(store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {})).rejects.toMatchObject({
      name: 'SecretStoreFailure',
      reason: 'conflict_exhausted',
    });
    // 全程只有 GET 与 PATCH，绝无 DELETE 或清空 patch。
    expect(api.requests.every((r) => r.method === 'GET' || r.method === 'PATCH')).toBe(true);
    for (const req of api.requests) {
      if (req.method === 'PATCH' && req.body !== null) {
        const body = JSON.parse(req.body) as { data?: Record<string, string> };
        if (body.data !== undefined) {
          expect(body.data['refresh_token']).toBeDefined();
        }
      }
    }
  });

  it('403 → forbidden 立即失败不重试', async () => {
    const api = scriptedApi([
      () => secretDoc(OLD_TOKEN, '42'),
      () => ({ status: 403, body: '{"reason":"Forbidden"}' }),
    ]);
    const store = makeStore(api.impl);

    await expect(store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {})).rejects.toMatchObject({
      reason: 'forbidden',
    });
    expect(api.count()).toBe(2);
  });

  it('Secret 不存在 → not_found（吊销 runbook 删 Secret 的窗口）', async () => {
    const api = scriptedApi([() => ({ status: 404, body: '{"reason":"NotFound"}' })]);
    const store = makeStore(api.impl);

    await expect(store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {})).rejects.toMatchObject({
      reason: 'not_found',
    });
  });

  it('GET 抛错（API 不可用）→ unavailable；SecretStoreFailure 挂 reason 供事件 reason_code', async () => {
    const store = makeStore(async () => {
      throw new Error('connection refused');
    });

    const error = await store.compareAndUpdateRefreshToken(OLD_TOKEN, NEW_TOKEN, {}).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(SecretStoreFailure);
    expect((error as SecretStoreFailure).reason).toBe('unavailable');
    // 错误消息是网络层摘要，不回显令牌。
    expect((error as Error).message).not.toContain('1//0');
  });
});
