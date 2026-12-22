/**
 * admin/ops 鉴权（task 9）。
 *
 * 语义：Authorization: Bearer <token>；呈现值与配置值各算一遍 SHA-256 后用
 * crypto.timingSafeEqual 比较（32 字节定长），绝不明文比较，避免时序泄漏。
 * 命中 admin 集合 → 'admin'，命中 ops 集合 → 'ops'；两侧都未命中时，token 若以
 * `sk-seat-` 开头说明调用方误用了 caller key，给 403 admin_role_denied，否则
 * 401 admin_auth_required。错误信息不含任何 token 值。
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

import type { LedgerConfig } from './config.js';
import { AppError } from './errors.js';

export type AdminRole = 'admin' | 'ops';

/** SHA-256 摘要固定 32 字节，保证 timingSafeEqual 的长度前提恒成立。 */
const TOKEN_HASH_BYTES = 32;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** 常量时间比较：呈现值摘要与每个配置值摘要定长比对。 */
function matchesAnyToken(presented: string, configured: string[]): boolean {
  const presentedHash = sha256(presented);
  return configured.some(
    (candidate) =>
      candidate.length > 0 && timingSafeEqual(presentedHash, sha256(candidate))
  );
}

/**
 * 校验请求的 Bearer token 并给出角色。
 * 未携带/格式错误/未知 token → 401 admin_auth_required；
 * caller key（sk-seat- 前缀）误用 → 403 admin_role_denied。
 */
export function authenticateAdmin(request: FastifyRequest, config: LedgerConfig): AdminRole {
  const header = request.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ')
    ? header.slice('Bearer '.length).trim()
    : '';
  if (token.length === 0) {
    throw new AppError('admin authentication required', { code: 'admin_auth_required' });
  }
  if (matchesAnyToken(token, config.adminTokens)) return 'admin';
  if (matchesAnyToken(token, config.opsTokens)) return 'ops';
  if (token.startsWith('sk-seat-')) {
    throw new AppError('caller keys are not valid for the admin API', {
      code: 'admin_role_denied',
    });
  }
  throw new AppError('admin authentication required', { code: 'admin_auth_required' });
}

/** Fastify preHandler 形态。 */
type PreHandler = (request: unknown, reply: unknown) => Promise<void>;

/**
 * admin 专属守卫：ops 角色访问 admin 专属端点时 403 admin_role_denied。
 * 本任务的端点全部 admin+ops 可读，守卫形态先立住，Task 11/12 的 admin 专属
 * POST（对账触发等）复用。
 */
export function requireAdmin(config: LedgerConfig): PreHandler {
  return async (request) => {
    const role = authenticateAdmin(request as FastifyRequest, config);
    if (role !== 'admin') {
      throw new AppError('admin role required for this endpoint', { code: 'admin_role_denied' });
    }
  };
}

/** admin+ops 通用守卫：只要通过 authenticateAdmin 即放行。 */
export function requireAnyAdmin(config: LedgerConfig): PreHandler {
  return async (request) => {
    authenticateAdmin(request as FastifyRequest, config);
  };
}
