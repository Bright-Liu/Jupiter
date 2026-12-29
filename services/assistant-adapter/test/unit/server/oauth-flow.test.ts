import { hashApiKeySecret, type AdmissionRedis } from '@jupiter/admission';
import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';

import type { AdapterConfig } from '../../../src/config.js';
import { createFakeSelector } from '../../../src/identity/fake.js';
import { buildAdapterApp } from '../../../src/server/app.js';
import { createGeCredentialMetrics } from '../../../src/server/oauth-metrics.js';
import type { FetchLike } from '../../../src/upstream/client.js';
import { StaticFallbackCredentialProvider } from '../../../src/upstream/credentials.js';
import { CredentialFileStore } from '../../../src/upstream/credential-files.js';
import { OAuthRefreshTokenProvider } from '../../../src/upstream/oauth-token-provider.js';

/**
 * OAuth 刷新链路注入串测（add-ge-credential-refresh tasks 2.6/2.7）：
 * mock token 端点 + mock GE 上游（注入 fetchImpl 分流），fastify inject 断言
 * 刷新后请求携带新 Bearer、/health/ready 输出非密凭据状态、/metrics 无密钥。
 * 凭据全部是合成假值；不启动真实端口、不打真实端点。
 */

const VALID_SECRET = `sk-seat-${'a'.repeat(32)}.${'A'.repeat(43)}`;
const KEY_HASH = hashApiKeySecret(VALID_SECRET);
const TOKEN_URL = 'https://token.mock/token';
const ACCESS_V1 = 'ya29.synthetic-flow-access';
const REFRESH_V1 = '1//0synthetic-flow-refresh';

const API_KEY_ROW = {
  key_id: 'k-1',
  caller_id: 'caller-1',
  key_prefix: 'sk-seat-fixture',
  key_hash: KEY_HASH,
  status: 'active',
  expires_at: null,
  last_used_at: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
  revoked_at: null,
};
const CALLER_ROW = {
  caller_id: 'caller-1',
  display_name: 'Caller One',
  owner: 'team-a',
  status: 'enabled',
  rpm_limit: 60,
  max_concurrency: 4,
  allowed_cidrs: [] as string[],
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-02-01T00:00:00Z'),
};
const PATTERN_ROW = {
  caller_id: 'caller-1',
  pattern: 'ge-streamassist',
  created_at: new Date('2026-01-01T00:00:00Z'),
};

function testConfig(): AdapterConfig {
  return {
    port: 0,
    projectId: 'proj-1',
    location: 'global',
    appId: 'app-1',
    assistantId: 'assist-1',
    upstreamTimeoutMs: 300000,
    maxRetries: 1,
    modelMap: { 'ge-streamassist': 'model-id-1' },
    bearerToken: 'fake-static-bearer',
    databaseUrl: 'postgres://fixture.invalid/seat',
    redisUrl: 'redis://fixture.invalid/0',
    trustedProxyCidrs: [],
    geOAuth: {
      credentialsDir: '/mem/ge-oauth',
      tokenUrl: TOKEN_URL,
      refreshSkewSeconds: 300,
      refreshTimeoutMs: 10_000,
      fileCacheTtlMs: 30_000,
      backoffBaseMs: 1_000,
      backoffMaxMs: 300_000,
      invalidGrantRetryMs: 600_000,
      rotationWritebackEnabled: false, // 注入串测不接回写器。
      refreshLockTtlMs: 0, // 单进程注入：关跨副本锁。
    },
  };
}

function geEvent(json: Record<string, unknown>): string {
  return `data: ${JSON.stringify(json)}\n\n`;
}

function textFrame(text: string): string {
  return geEvent({ answer: { replies: [{ groundedContent: { content: { text } } }] } });
}

function textFrameOf(text: string): string {
  return textFrame(text);
}

interface FlowHarness {
  app: ReturnType<typeof buildAdapterApp>;
  provider: StaticFallbackCredentialProvider;
  registry: Registry;
  tokenRequests: Array<Record<string, string>>;
  upstreamAuthorizations: string[];
}

/** 组装 OAuth 流程夹具：内存凭据卷 + mock token/上游分流 fetch。 */
function createFlowHarness(options: { withCredentials?: boolean } = {}): FlowHarness {
  const files = options.withCredentials ?? true
    ? { client_id: 'flow-client.apps.googleusercontent.com', client_secret: 'GOCSPX-flow-synthetic', refresh_token: REFRESH_V1 }
    : null;
  const fileStore = new CredentialFileStore('/mem/ge-oauth', 30_000, {
    readFileImpl: async (path) => {
      const name = path.split('/').pop() ?? '';
      const value = files === null ? undefined : (files as Record<string, string>)[name];
      if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return value;
    },
  });

  const tokenRequests: Array<Record<string, string>> = [];
  const upstreamAuthorizations: string[] = [];
  const registry = new Registry();
  const geMetrics = createGeCredentialMetrics(registry);
  const fetchImpl: FetchLike = async (input, init) => {
    if (input === TOKEN_URL) {
      tokenRequests.push(Object.fromEntries(new URLSearchParams(init?.body?.toString() ?? '')));
      return new Response(JSON.stringify({ access_token: ACCESS_V1, expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    // buildUpstreamHeaders 的鉴权头键是大写 Authorization（client.ts）。
    const headers = (init?.headers ?? {}) as Record<string, string>;
    upstreamAuthorizations.push(headers['Authorization'] ?? headers['authorization'] ?? '');
    return new Response(textFrameOf('mock'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };

  const provider = new OAuthRefreshTokenProvider({
    now: Date.now,
    readCredentials: (opts) => fileStore.read(opts),
    fetchImpl,
    tokenUrl: TOKEN_URL,
    refreshSkewSeconds: 300,
    refreshTimeoutMs: 10_000,
    backoffBaseMs: 1_000,
    backoffMaxMs: 300_000,
    invalidGrantRetryMs: 600_000,
    writer: null,
    lock: null,
    events: null,
    metrics: geMetrics,
    identityId: 'flow-identity',
    secretRef: { namespace: 'jupiter', name: 'assistant-adapter-ge-oauth' },
    proactiveTimer: false,
  });
  const selection = new StaticFallbackCredentialProvider({
    filesRead: () => fileStore.read(),
    oauth: provider,
    staticToken: 'fake-static-bearer',
  });

  const pool = {
    query: async (sql: string) => {
      if (sql === 'SELECT 1') return { rows: [['1']] };
      if (sql.includes('FROM api_keys WHERE')) return { rows: [API_KEY_ROW] };
      if (sql.startsWith('UPDATE api_keys')) return { rows: [] };
      if (sql.includes('FROM callers WHERE')) return { rows: [CALLER_ROW] };
      if (sql.includes('FROM caller_models')) return { rows: [PATTERN_ROW] };
      throw new Error(`fake pool: unexpected query: ${sql.slice(0, 60)}`);
    },
  } as unknown as Pool;

  const fakeRedis = {
    async rpmConsume(): Promise<[number, number]> {
      return [1, 0];
    },
    async concurrencyAcquire(): Promise<[number, number]> {
      return [1, 0];
    },
    async concurrencyRenew(): Promise<number> {
      return 1;
    },
    async hdel(): Promise<number> {
      return 1;
    },
    async ping(): Promise<string> {
      return 'PONG';
    },
  } as unknown as AdmissionRedis;

  const app = buildAdapterApp({
    pool,
    redis: fakeRedis,
    config: testConfig(),
    identitySelector: createFakeSelector(),
    metricsRegistry: registry,
    credentialStatus: () => selection.status(),
    executor: {
      fetchImpl,
      provider: selection,
      onLedger: () => {},
      metrics: { observeAttempt: () => {} },
    },
  });
  return { app, provider: selection, registry, tokenRequests, upstreamAuthorizations };
}

async function injectChat(app: FlowHarness['app']): Promise<ReturnType<typeof app.inject>> {
  return await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${VALID_SECRET}` },
    payload: { model: 'ge-streamassist', stream: false, messages: [{ role: 'user', content: 'hi' }] },
  });
}

describe('OAuth 刷新链路注入串测（tasks 2.6）', () => {
  it('凭据卷就位：首个 chat 请求触发 cold→active 刷新，上游携带新 Bearer', async () => {
    const h = createFlowHarness({ withCredentials: true });

    const res = await injectChat(h.app);

    expect(res.statusCode).toBe(200);
    expect(h.tokenRequests).toHaveLength(1);
    expect(h.tokenRequests[0]!['grant_type']).toBe('refresh_token');
    expect(h.upstreamAuthorizations).toEqual([`Bearer ${ACCESS_V1}`]);
  });

  it('/health/ready 输出非密凭据状态（mode/state/expiresInSeconds），不含令牌', async () => {
    const h = createFlowHarness({ withCredentials: true });
    await injectChat(h.app);

    const res = await h.app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; credential?: { mode: string; state: string; expiresInSeconds: number | null } };
    expect(body.status).toBe('ok');
    expect(body.credential).toBeDefined();
    expect(body.credential?.mode).toBe('oauth');
    expect(body.credential?.state).toBe('active');
    expect(body.credential?.expiresInSeconds).toBeGreaterThan(3000);
    expect(res.body).not.toContain(ACCESS_V1);
    expect(res.body).not.toContain(REFRESH_V1);
  });

  it('/metrics 暴露 GE 凭据指标且全文不含凭据值', async () => {
    const h = createFlowHarness({ withCredentials: true });
    await injectChat(h.app);

    const res = await h.app.inject({ method: 'GET', url: '/metrics' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('jupiter_ge_credential_state{state="active"} 1');
    expect(res.body).toContain('jupiter_ge_credential_refresh_total{result="success"} 1');
    expect(res.body).toContain('jupiter_ge_token_expires_in_seconds');
    expect(res.body).not.toContain(ACCESS_V1);
    expect(res.body).not.toContain(REFRESH_V1);
    expect(res.body).not.toContain('GOCSPX-');
  });

  it('凭据卷缺位：回落静态令牌（迁移回归门），health 标 static 模式', async () => {
    const h = createFlowHarness({ withCredentials: false });

    const res = await injectChat(h.app);

    expect(res.statusCode).toBe(200);
    expect(h.tokenRequests).toHaveLength(0); // 未触发任何刷新。
    expect(h.upstreamAuthorizations).toEqual(['Bearer fake-static-bearer']);

    const health = await h.app.inject({ method: 'GET', url: '/health/ready' });
    const body = health.json() as { credential?: { mode: string; state: string } };
    expect(body.credential?.mode).toBe('static');
    expect(body.credential?.state).toBe('unconfigured');
  });
});
