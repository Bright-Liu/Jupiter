/**
 * 服务间认证（tasks.md 3.3 / spec「seat-agent 生命周期」）：非回环管理接口 MUST
 * 使用服务间认证。createAuthHook 产出 fastify preHandler：
 * - token 已配置：authorization 必须恰为 `Bearer <token>`，不符（含缺失、多值头、
 *   前缀不对）→ 401，不进入路由处理器（spec「未认证管理请求」：不执行启动、停止
 *   或排空操作）；
 * - token 未配置：跳过认证，暴露面由 server 绑定规则收口（resolveListenHost 强制
 *   127.0.0.1，见 server.ts——无令牌时服务只可能从本机访问）。
 *
 * 401 响应体统一 {error:{code,message}} 形态（Task 10 冻结的错误响应约定）。
 */
import type { FastifyReply, FastifyRequest } from 'fastify';

/** 服务间认证 preHandler（简报接口）。 */
export function createAuthHook(token?: string) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (token === undefined) return;
    const header = request.headers.authorization;
    if (header !== `Bearer ${token}`) {
      await reply.code(401).send({
        error: { code: 'unauthorized', message: 'missing or invalid Authorization bearer token' },
      });
    }
  };
}
