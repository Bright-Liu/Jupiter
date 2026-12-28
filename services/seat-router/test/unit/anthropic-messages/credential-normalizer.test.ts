import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import {
  createCallerAuthHook,
  errorHandler,
  hashApiKeySecret,
  type ApiKeyRecord,
  type ApiKeyStore,
  type CallerRecord,
  type CallerStore,
} from '@jupiter/admission';
import { anthropicCredentialNormalizer } from '../../../src/routes/anthropic-messages.js';

/**
 * 双头凭据归一单测（add-anthropic-messages-api tasks.md 2.1，design D2）：
 * 五类请求——仅 x-api-key、仅 Bearer、双头并存（Authorization 优先且不读第二个 key）、
 * 两头皆无（后续 401）、空白 x-api-key。归一后接真实 createCallerAuthHook（仓库桩），
 * 证明归一产物能通过既有形态校验（sk-seat 形态正则 + 哈希点查），不为 Anthropic
 * 另建密钥逻辑。
 */

/** 合法形态假 key：sk-seat-<32 hex>.<43 base64url>（非真实凭据）。 */
const KEY_ID_HEX = '0123456789abcdef0123456789abcdef';
const BEARER_KEY = `sk-seat-${KEY_ID_HEX}.${'b'.repeat(43)}`;
const XAPIKEY_KEY = `sk-seat-${KEY_ID_HEX}.${'c'.repeat(43)}`;

const CALLER: CallerRecord = {
  callerId: 'caller-1',
  displayName: '测试接入方',
  owner: 'platform',
  status: 'enabled',
  rpmLimit: 60,
  maxConcurrency: 4,
  allowedCidrs: ['0.0.0.0/0'],
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const KEY_RECORD: ApiKeyRecord = {
  keyId: '00000000-0000-0000-0000-000000000001',
  callerId: CALLER.callerId,
  keyPrefix: 'sk-seat-cccccccc',
  keyHash: hashApiKeySecret(XAPIKEY_KEY),
  status: 'active',
  expiresAt: null,
  lastUsedAt: null,
  createdAt: new Date(0),
  revokedAt: null,
};

/** callerAuth 仓库桩：只认注册进 recognized 的明文 key 哈希。 */
function stubStores(recognized: string[]): { keys: ApiKeyStore; callers: CallerStore } {
  const byHash = new Map<string, ApiKeyRecord>();
  for (const secret of recognized) {
    byHash.set(hashApiKeySecret(secret), { ...KEY_RECORD, keyHash: hashApiKeySecret(secret) });
  }
  return {
    keys: {
      async findByHash(keyHash) {
        return byHash.get(keyHash) ?? null;
      },
      async touchLastUsed(keyId) {
        return { ...KEY_RECORD, keyId };
      },
    },
    callers: {
      async findById(callerId) {
        return callerId === CALLER.callerId ? CALLER : null;
      },
      async listModelPatterns(callerId) {
        return [{ callerId, pattern: 'agy-*', createdAt: new Date(0) }];
      },
    },
  };
}

/** 构建挂归一钩子 + 真实 callerAuth 的探测应用：路由回显归一后的 Authorization 与 caller。 */
function buildProbeApp(recognizedSecrets: string[]): FastifyInstance {
  const app = Fastify();
  // 生产同款全局错误处理器：401 响应体为 OpenAI error 信封（error.code 可断言）。
  app.setErrorHandler(errorHandler);
  const callerAuth = createCallerAuthHook({
    ...stubStores(recognizedSecrets),
    trustedProxyCidrs: [],
  });
  app.post('/probe', { preHandler: [anthropicCredentialNormalizer, callerAuth] }, async (request) => ({
    authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : null,
    xApiKey: request.headers['x-api-key'] ?? null,
    callerId: request.caller?.callerId ?? null,
  }));
  return app;
}

describe('anthropicCredentialNormalizer（双头归一）', () => {
  it('synthesizes Bearer from a lone x-api-key and passes the existing callerAuth shape check', async () => {
    const app = buildProbeApp([XAPIKEY_KEY]);
    const response = await app.inject({
      method: 'POST',
      url: '/probe',
      headers: { 'x-api-key': XAPIKEY_KEY },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.authorization).toBe(`Bearer ${XAPIKEY_KEY}`);
    expect(body.callerId).toBe('caller-1');
  });

  it('keeps an existing Authorization header untouched (Bearer path works as before)', async () => {
    const app = buildProbeApp([BEARER_KEY]);
    const response = await app.inject({
      method: 'POST',
      url: '/probe',
      headers: { authorization: `Bearer ${BEARER_KEY}` },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.authorization).toBe(`Bearer ${BEARER_KEY}`);
    expect(body.callerId).toBe('caller-1');
  });

  it('prefers Authorization when both headers exist and never reads the second key', async () => {
    // 仓库桩只认 Bearer key：若归一误用 x-api-key 覆盖 Authorization，点查会 401。
    const app = buildProbeApp([BEARER_KEY]);
    const response = await app.inject({
      method: 'POST',
      url: '/probe',
      headers: {
        authorization: `Bearer ${BEARER_KEY}`,
        'x-api-key': XAPIKEY_KEY,
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.authorization).toBe(`Bearer ${BEARER_KEY}`);
    expect(body.callerId).toBe('caller-1');
  });

  it('lets a request with no credentials through to callerAuth (401 caller_api_key_required)', async () => {
    const app = buildProbeApp([XAPIKEY_KEY]);
    const response = await app.inject({ method: 'POST', url: '/probe' });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('caller_api_key_required');
  });

  it('treats a whitespace-only x-api-key as absent (no synthesized header → 401)', async () => {
    const app = buildProbeApp([XAPIKEY_KEY]);
    const response = await app.inject({
      method: 'POST',
      url: '/probe',
      headers: { 'x-api-key': '   ' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('caller_api_key_required');
  });

  it('rejects an unrecognized x-api-key with the standard invalid-key 401 after normalization', async () => {
    // 归一只改写头：无效 key 的判定完全由既有 callerAuth 给出（同一条 401 防枚举文案）。
    const app = buildProbeApp([BEARER_KEY]);
    const response = await app.inject({
      method: 'POST',
      url: '/probe',
      headers: { 'x-api-key': XAPIKEY_KEY },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('caller_api_key_invalid');
  });
});
