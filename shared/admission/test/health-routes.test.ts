import fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { registerHealthRoutes, type CredentialHealth } from '../src/health/routes.js';

/**
 * 健康路由凭据快照字段（add-ge-credential-refresh tasks 2.6）。
 * 既有的 /health/ready 依赖枚举行为由消费方（seat-router/adapter）测试覆盖；
 * 这里只钉本 change 新增的可选 credential 字段三条语义：
 * 注入即输出、未注入不输出（响应体向后兼容）、快照抛错不影响 ready 判定。
 */

async function buildApp(checkers: Parameters<typeof registerHealthRoutes>[1]) {
  const app = fastify();
  registerHealthRoutes(app, checkers);
  await app.ready();
  return app;
}

describe('GET /health/ready credential 快照（tasks 2.6）', () => {
  it('注入 credentialStatus：响应体附加 mode/state/expiresInSeconds', async () => {
    const credential: CredentialHealth = {
      mode: 'oauth',
      state: 'active',
      expiresInSeconds: 3540,
    };
    const app = await buildApp({
      checkPostgres: async () => {},
      checkRedis: async () => {},
      credentialStatus: () => credential,
    });

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      status: string;
      dependencies: Record<string, string>;
      credential?: CredentialHealth;
    };
    expect(body.status).toBe('ok');
    expect(body.dependencies).toEqual({ postgres: 'ok', redis: 'ok' });
    expect(body.credential).toEqual(credential);
    await app.close();
  });

  it('未注入 credentialStatus：响应体无 credential 字段（既有消费方不受影响）', async () => {
    const app = await buildApp({ checkPostgres: async () => {}, checkRedis: async () => {} });

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('credential');
    await app.close();
  });

  it('快照抛错：只记 warn，不输出 credential，ready 判定不受影响', async () => {
    const app = await buildApp({
      checkPostgres: async () => {},
      checkRedis: async () => {},
      credentialStatus: () => {
        throw new Error('snapshot failed');
      },
    });

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(200);
    expect((res.json() as Record<string, unknown>).credential).toBeUndefined();
    await app.close();
  });

  it('凭据刷新失败（invalid_grant）不改变 ready 判定：依赖健康即 200', async () => {
    const app = await buildApp({
      checkPostgres: async () => {},
      checkRedis: async () => {},
      credentialStatus: () => ({ mode: 'oauth', state: 'invalid_grant', expiresInSeconds: 0 }),
    });

    const res = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(res.statusCode).toBe(200);
    expect((res.json() as { credential?: { state: string } }).credential?.state).toBe('invalid_grant');
    await app.close();
  });
});
