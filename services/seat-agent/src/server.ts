/**
 * seat-agent 管理接口最小装配（tasks.md 3.3，完整路由面归 Task 10）。
 *
 * - createAuthHook（src/auth.ts，简报接口）：token 已配置且 Bearer 不符 → 401；
 *   token 未配置 → 跳过，暴露面由 resolveListenHost 的强制回环绑定收口。
 *   认证只挂在 /v1 管理路由（启动/停止/排空的所在）；/healthz 是可观测面（k8s 探针
 *   不携带服务间令牌），且 token 未配置时整服务仅回环可达——spec「未认证管理请求」
 *   约束的是会执行启动/停止/排空的管理接口，Task 10 契约测试 f) 将对变更类路由复验。
 * - resolveListenHost（server 绑定规则）：AGENT_SERVICE_TOKEN 未配置 → 强制
 *   '127.0.0.1'（即使 AGENT_LISTEN_HOST=0.0.0.0 也拦下）；配置了 token 才允许
 *   AGENT_LISTEN_HOST 指定的非回环地址，未配置回落 127.0.0.1。
 * - 路由（本任务最小面）：GET /healthz → podHealth 聚合；GET /v1/identities →
 *   {instances:[health()]}；GET /v1/identities/:id → health() | 404。
 */
import fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { createAuthHook } from './auth.js';
import { InstanceRegistry } from './instance.js';

export interface ListenHostOptions {
  /** AGENT_SERVICE_TOKEN；未配置时强制回环。 */
  authToken?: string;
  /** AGENT_LISTEN_HOST；仅 token 已配置时生效，缺省 127.0.0.1。 */
  listenHost?: string;
}

/** server 绑定地址解析（简报 Step 4 逐字规则）。 */
export function resolveListenHost(opts: ListenHostOptions): string {
  if (opts.authToken === undefined) return '127.0.0.1';
  const host = opts.listenHost?.trim();
  return host !== undefined && host !== '' ? host : '127.0.0.1';
}

export interface SeatAgentServerOptions {
  authToken?: string;
  /** 仅用于日志装饰；绑定地址由 resolveListenHost 决定。 */
  listenHost?: string;
}

/** 组装最小管理服务：/healthz 聚合 + 认证挂 /v1 管理路由（Task 10 在此扩展路由）。 */
export function createServer(registry: InstanceRegistry, opts: SeatAgentServerOptions = {}): FastifyInstance {
  const app = fastify({ logger: false });
  const auth = createAuthHook(opts.authToken);

  app.get('/healthz', async () => registry.podHealth());

  // /v1 管理路由统一挂认证 hook（封装作用域只影响本组路由）。
  app.register(async (v1) => {
    v1.addHook('preHandler', auth);
    v1.get('/v1/identities', async () => ({
      instances: registry.list().map((inst) => inst.health()),
    }));
    v1.get('/v1/identities/:identityId', async (request, reply) => {
      const { identityId } = request.params as { identityId: string };
      const inst = registry.get(identityId);
      if (inst === undefined) {
        await reply.code(404).send({ error: { code: 'identity_not_found', message: `no instance ${identityId}` } });
        return;
      }
      return inst.health();
    });
  });

  return app;
}
