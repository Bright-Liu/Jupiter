// Task 9 Step 3/4（tasks.md 3.3）：服务间认证与监听规则单测（fastify inject，无真监听）。
//
// 简报：createAuthHook(token?) — token 配置且 authorization: Bearer <token> 不符 → 401；
// token 未配置 → 跳过（此时 server 绑定强制 127.0.0.1，见 resolveListenHost）。
// spec「未认证管理请求」：401/403 且不执行启动、停止或排空——本文件断言 401 路径
// registry 无副作用；Task 10 的契约测试 f) 会对 start/stop/drain 全路由复验。
import { describe, expect, test } from 'vitest';
import { createServer, resolveListenHost } from '../../src/server.ts';
import { InstanceRegistry } from '../../src/instance.ts';

function makeRegistry(): InstanceRegistry {
  return new InstanceRegistry();
}

describe('createAuthHook（token 已配置）', () => {
  test('无 Authorization 头 → 401；错头 → 401；正确 Bearer → 200', async () => {
    const server = createServer(makeRegistry(), { authToken: 'svc-token-1' });
    const noHeader = await server.inject({ method: 'GET', url: '/v1/identities' });
    expect(noHeader.statusCode).toBe(401);
    const wrongHeader = await server.inject({ method: 'GET', url: '/v1/identities', headers: { authorization: 'Bearer wrong' } });
    expect(wrongHeader.statusCode).toBe(401);
    const rightHeader = await server.inject({ method: 'GET', url: '/v1/identities', headers: { authorization: 'Bearer svc-token-1' } });
    expect(rightHeader.statusCode).toBe(200);
    await server.close();
  });

  test('401 不产生副作用：registry 状态不变（spec「不执行启动、停止或排空」）', async () => {
    const registry = makeRegistry();
    const server = createServer(registry, { authToken: 'svc-token-2' });
    const res = await server.inject({ method: 'GET', url: '/v1/identities' });
    expect(res.statusCode).toBe(401);
    expect(registry.list()).toHaveLength(0);
    await server.close();
  });
});

describe('createAuthHook（token 未配置）', () => {
  test('跳过认证：无头请求放行（暴露面由 127.0.0.1 强制绑定收口）', async () => {
    const server = createServer(makeRegistry(), {});
    const res = await server.inject({ method: 'GET', url: '/v1/identities' });
    expect(res.statusCode).toBe(200);
    await server.close();
  });
});

describe('resolveListenHost（server 绑定规则）', () => {
  test('token 未配置：强制 127.0.0.1，AGENT_LISTEN_HOST=0.0.0.0 也被拦下', () => {
    expect(resolveListenHost({})).toBe('127.0.0.1');
    expect(resolveListenHost({ listenHost: '0.0.0.0' })).toBe('127.0.0.1');
  });

  test('token 已配置：AGENT_LISTEN_HOST 生效；未配置回落 127.0.0.1', () => {
    expect(resolveListenHost({ authToken: 't', listenHost: '0.0.0.0' })).toBe('0.0.0.0');
    expect(resolveListenHost({ authToken: 't' })).toBe('127.0.0.1');
  });
});

describe('最小路由面（/healthz 聚合 + /v1/identities 列表）', () => {
  test('/healthz 返回 podHealth；未知身份 404', async () => {
    const server = createServer(makeRegistry(), {});
    const healthz = await server.inject({ method: 'GET', url: '/healthz' });
    expect(healthz.statusCode).toBe(200);
    expect(healthz.json()).toEqual({
      healthy: 0,
      unhealthy: [],
      states: { starting: 0, ready: 0, busy: 0, idle: 0, unhealthy: 0, draining: 0, stopped: 0 },
      degraded: [],
    });
    const missing = await server.inject({ method: 'GET', url: '/v1/identities/nope' });
    expect(missing.statusCode).toBe(404);
    await server.close();
  });
});
