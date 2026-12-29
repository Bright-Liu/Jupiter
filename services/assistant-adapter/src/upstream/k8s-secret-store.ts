/**
 * Kubernetes Secret 回写实现（add-ge-credential-refresh tasks 2.4 / design D3/D5）。
 *
 * 用 Pod 内 ServiceAccount 挂载的 token/CA 调 Kubernetes API，merge patch 只改
 * `refresh_token` 键与轮换注解（不触碰 client_id/client_secret 等其他键），
 * resourceVersion 乐观并发，409 有限重读重试。任何失败路径都不 delete、不清空：
 * 失败=抛 SecretStoreFailure，Secret 旧值原样保留（「不丢旧态」语义）。
 *
 * HTTP 通道用 node:https 而不是全局 fetch：API server 证书是挂载的自签 CA，
 * fetch 注入缝无 ca 参数；node:https 原生支持，且不新增依赖。测试经 requestImpl
 * 注入桩覆盖成功/409/403 路径，不发真实集群请求。
 */

import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';

import { SecretStoreFailure } from './oauth-token-provider.js';

/** 单次 HTTP 事务的抽象（测试注入桩）。 */
export interface K8sHttpRequest {
  method: 'GET' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  body: string | null;
  timeoutMs: number;
}

export interface K8sHttpResponse {
  status: number;
  body: string;
}

export type K8sRequestImpl = (request: K8sHttpRequest) => Promise<K8sHttpResponse>;

export interface KubernetesSecretStoreDeps {
  namespace: string;
  secretName: string;
  /** ServiceAccount 凭据挂载点（缺省集群内约定路径）。 */
  tokenFile?: string;
  caFile?: string;
  /** API server 基址；缺省集群内服务名。 */
  apiBaseUrl?: string;
  /** HTTP 注入缝；缺省 node:https 实现。 */
  requestImpl?: K8sRequestImpl;
  /** 409 冲突重读重试上限（含首次 PATCH），缺省 3。 */
  retryLimit?: number;
  requestTimeoutMs?: number;
  logWarn?: (message: string) => void;
}

const DEFAULT_TOKEN_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/token';
const DEFAULT_CA_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
const DEFAULT_API_BASE = 'https://kubernetes.default.svc';
const DEFAULT_RETRY_LIMIT = 3;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;

interface SecretDocument {
  data?: Record<string, string>;
  metadata?: { resourceVersion?: string };
}

/** 缺省实现：node:https + SA 挂载的 token（每次请求重读，令牌会轮换）与 CA。 */
function defaultRequestImpl(deps: KubernetesSecretStoreDeps): K8sRequestImpl {
  const tokenFile = deps.tokenFile ?? DEFAULT_TOKEN_FILE;
  const caFile = deps.caFile ?? DEFAULT_CA_FILE;
  return async (req) => {
    const [token, ca] = await Promise.all([readFile(tokenFile, 'utf8'), readFile(caFile, 'utf8')]);
    return await new Promise<K8sHttpResponse>((resolve, reject) => {
      const options: RequestOptions = {
        method: req.method,
        headers: { ...req.headers, authorization: `Bearer ${token.trim()}` },
        ca,
        timeout: req.timeoutMs,
      };
      const req2 = httpsRequest(req.url, options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      });
      req2.on('timeout', () => {
        req2.destroy(new Error('kubernetes api request timeout'));
      });
      req2.on('error', reject);
      if (req.body !== null) req2.write(req.body);
      req2.end();
    });
  };
}

function decodeBase64(value: string): string {
  return Buffer.from(value, 'base64').toString('utf8');
}

function encodeBase64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

export class KubernetesSecretStore {
  private readonly deps: KubernetesSecretStoreDeps;
  private readonly request: K8sRequestImpl;
  private readonly retryLimit: number;
  private readonly timeoutMs: number;

  constructor(deps: KubernetesSecretStoreDeps) {
    this.deps = deps;
    this.request = deps.requestImpl ?? defaultRequestImpl(deps);
    this.retryLimit = deps.retryLimit ?? DEFAULT_RETRY_LIMIT;
    this.timeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  secretUrl(): string {
    const base = this.deps.apiBaseUrl ?? DEFAULT_API_BASE;
    return `${base}/api/v1/namespaces/${this.deps.namespace}/secrets/${this.deps.secretName}`;
  }

  /** 读当前 Secret 的 refresh_token 与 resourceVersion。失败抛 SecretStoreFailure。 */
  async read(): Promise<{ refreshToken: string; resourceVersion: string }> {
    let response: K8sHttpResponse;
    try {
      response = await this.request({
        method: 'GET',
        url: this.secretUrl(),
        headers: { accept: 'application/json' },
        body: null,
        timeoutMs: this.timeoutMs,
      });
    } catch (error: unknown) {
      throw new SecretStoreFailure(
        'unavailable',
        `kubernetes api get failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
    if (response.status === 404) {
      throw new SecretStoreFailure('not_found', 'oauth secret not found');
    }
    if (response.status === 403) {
      throw new SecretStoreFailure('forbidden', 'kubernetes rbac denied secret get');
    }
    if (response.status !== 200) {
      throw new SecretStoreFailure('unavailable', `kubernetes api get status ${response.status}`);
    }
    let doc: SecretDocument;
    try {
      doc = JSON.parse(response.body) as SecretDocument;
    } catch {
      throw new SecretStoreFailure('unavailable', 'kubernetes api get returned non-json body');
    }
    const raw = doc.data?.['refresh_token'];
    const resourceVersion = doc.metadata?.resourceVersion;
    if (typeof raw !== 'string' || typeof resourceVersion !== 'string') {
      throw new SecretStoreFailure('unavailable', 'oauth secret missing refresh_token or resourceVersion');
    }
    return { refreshToken: decodeBase64(raw), resourceVersion };
  }

  /**
   * 乐观并发回写（tasks 2.4）：
   * - Secret 当前值已是 newToken → 'unchanged'（他副本已写回，无需覆盖）；
   * - Secret 当前值不是 oldToken 也不是 newToken → 'unchanged' 并告警（绝不覆盖
   *   第三方写入值，避免把更新的轮换值回滚成旧值）；
   * - 当前值等于 oldToken → 带 resourceVersion 的 merge patch；409 重读重试有限次；
   * - 403/404/网络/解析失败 → 抛 SecretStoreFailure（不清空、不删除）。
   */
  async compareAndUpdateRefreshToken(
    oldToken: string,
    newToken: string,
    annotations: Readonly<Record<string, string>>,
  ): Promise<'updated' | 'unchanged'> {
    for (let attempt = 1; attempt <= this.retryLimit; attempt += 1) {
      const current = await this.read();
      if (current.refreshToken === newToken) {
        return 'unchanged';
      }
      if (current.refreshToken !== oldToken) {
        this.deps.logWarn?.(
          'oauth secret refresh_token differs from in-memory old value; skipping writeback to avoid clobber',
        );
        return 'unchanged';
      }
      const patchBody = JSON.stringify({
        data: { refresh_token: encodeBase64(newToken) },
        metadata: {
          resourceVersion: current.resourceVersion,
          annotations: { ...annotations },
        },
      });
      let response: K8sHttpResponse;
      try {
        response = await this.request({
          method: 'PATCH',
          url: this.secretUrl(),
          headers: {
            accept: 'application/json',
            'content-type': 'application/merge-patch+json',
            'content-length': String(Buffer.byteLength(patchBody)),
          },
          body: patchBody,
          timeoutMs: this.timeoutMs,
        });
      } catch (error: unknown) {
        throw new SecretStoreFailure(
          'unavailable',
          `kubernetes api patch failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      }
      if (response.status === 200) {
        return 'updated';
      }
      if (response.status === 409) {
        continue; // 并发改动：重读最新 resourceVersion 再试。
      }
      if (response.status === 403) {
        throw new SecretStoreFailure('forbidden', 'kubernetes rbac denied secret patch');
      }
      if (response.status === 404) {
        throw new SecretStoreFailure('not_found', 'oauth secret not found on patch');
      }
      throw new SecretStoreFailure('unavailable', `kubernetes api patch status ${response.status}`);
    }
    throw new SecretStoreFailure('conflict_exhausted', 'resourceVersion conflict retry limit exhausted');
  }
}
