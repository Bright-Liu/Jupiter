import { createHash, timingSafeEqual } from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';

import type { AdminRole } from '../callers/service.js';
import { AppError } from '../errors.js';

/** 管理端请求者身份：role 用于鉴权，actor 进入审计行（token 指纹，不含凭证本体）。 */
export interface AdminPrincipal {
  role: AdminRole;
  actor: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    adminPrincipal?: AdminPrincipal;
  }
}

export interface AdminTokenLists {
  adminTokens: string[];
  opsTokens: string[];
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** 恒定时间比对候选 token 与整个列表：摘要定长避免长度泄漏，遍历全部条目避免命中位置影响耗时。 */
function matchesAny(candidate: Buffer, digests: Buffer[]): boolean {
  let matched = false;
  for (const digest of digests) {
    if (timingSafeEqual(candidate, digest)) matched = true;
  }
  return matched;
}

/**
 * 管理 API 的认证与角色 preHandler 工厂。
 *
 * - 凭证只从 `Authorization: Bearer` 读取，与接入方 APIKey（sk-seat-…）体系完全独立；
 *   接入方 key 不在管理员名单里，天然 401（spec：接入方 key 不得获得管理员权限）。
 * - admin token 同时满足 ops 读权限；ops token 访问 admin 路由返回 403 admin_forbidden。
 * - token 支持多值配置以支持轮换（design §8）；任何失败都不回显提交内容、不写日志。
 */
export function adminAuth(tokens: AdminTokenLists, requiredRole: AdminRole) {
  const adminDigests = tokens.adminTokens.map(sha256);
  const opsDigests = tokens.opsTokens.map(sha256);

  return async function adminAuthPreHandler(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const unauthorized = () =>
      new AppError('admin credentials required', { code: 'admin_unauthorized', statusCode: 401 });
    const header = request.headers.authorization;
    const bearer = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
    const presented = bearer?.[1];
    if (presented === undefined) throw unauthorized();

    const candidate = sha256(presented);
    const isAdmin = matchesAny(candidate, adminDigests);
    const isOps = matchesAny(candidate, opsDigests);
    if (!isAdmin && !isOps) throw unauthorized();

    const role: AdminRole = isAdmin ? 'admin' : 'ops';
    if (requiredRole === 'admin' && role !== 'admin') {
      throw new AppError('ops credentials are read-only; admin role required', {
        code: 'admin_forbidden',
        statusCode: 403,
      });
    }
    // 审计操作者用 token 摘要前 8 位区分不同管理员，绝不落凭证本体（spec：审计不记录管理员凭证）。
    request.adminPrincipal = { role, actor: `${role}:${candidate.toString('hex').slice(0, 8)}` };
  };
}
