import type { FastifyInstance, FastifyRequest } from 'fastify';
import { type Redis } from 'ioredis';
import { type Pool } from 'pg';

import { resolveSourceIp } from '../admission/source-ip.js';
import { type AdminActor, type AuditContext } from '../callers/service.js';
import { type AdminPrincipal } from '../auth/admin-auth.js';
import { adminAuth } from '../auth/admin-auth.js';
import { AuditRepository } from '../audit/audit-repository.js';
import { AppError } from '../errors.js';
import { SchedulingBreakerStore } from '../scheduling/breaker-store.js';
import { IdentityRepository } from '../scheduling/identity-repository.js';
import { IdentityService, type IdentityRuntimeView } from '../scheduling/identity-service.js';
import { IdentityStateStore } from '../scheduling/identity-state-store.js';
import { type SchedulingPolicyRecord, PolicyRepository } from '../scheduling/policy-repository.js';
import { SchedulingEventRepository } from '../scheduling/scheduling-event-repository.js';
import {
  identityCreateBodySchema,
  identityPatchBodySchema,
  policyPatchBodySchema,
} from './scheduling-schemas.js';

/**
 * 调度侧管理路由（前缀 /admin/v1，tasks.md 4.1，Task 10）。
 *
 * 与既有 admin/routes.ts 同一模式：adminAuth(deps,'admin'|'ops') preHandler（ops 只读，
 * 写操作 403 admin_forbidden）、形状校验在本层（422 invalid_request_body）、语义校验与
 * 审计/事件落库在 IdentityService（400/404/409 由统一错误处理器映射）。
 *
 * 仓库与服务的装配在本模块完成（server.ts 只追加了本注册调用）：一个 IdentityStateStore
 * 实例独占注入的 redis 连接（identity-state-store 装配约定）；PG 仓库共享连接池。
 */

export interface SchedulingAdminRouteDeps {
  adminTokens: string[];
  opsTokens: string[];
  pool: Pool;
  /** 身份七态存储的专属 Redis 连接；本模块不建连接、不关闭连接。 */
  redis: Redis;
  audit: AuditRepository;
  /** 可信代理网段（TRUSTED_PROXY_CIDRS）。审计来源 IP 据此解析 X-Forwarded-For。 */
  trustedProxyCidrs: readonly string[];
}

function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/** 身份 DTO：snake_case 白名单逐字段挑选 + Redis 运行态合并字段（state/pod/inflight）。 */
function identityDto(view: IdentityRuntimeView): Record<string, unknown> {
  const record = view.record;
  return {
    identity_id: record.identityId,
    channel: record.channel,
    project_ref: record.projectRef,
    credential_ref: record.credentialRef,
    allowed_models: record.allowedModels,
    max_concurrency: record.maxConcurrency,
    enabled: record.enabled,
    tos_frozen: record.tosFrozen,
    cooldown_until: isoOrNull(record.cooldownUntil),
    quota_exhausted: record.quotaExhausted,
    notes: record.notes,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    state: view.state,
    pod: view.pod,
    inflight: view.inflight,
  };
}

/** 策略 DTO：policyData 原样透出（非敏感配置），version/updated_by/updated_at 供控制台展示。 */
function policyDto(record: SchedulingPolicyRecord): Record<string, unknown> {
  return {
    policy_data: record.policyData,
    version: record.version,
    updated_by: record.updatedBy,
    updated_at: record.updatedAt.toISOString(),
  };
}

function invalidRequestBody(): AppError {
  return new AppError('request body must be a JSON object with fields of valid JSON types', {
    code: 'invalid_request_body',
    statusCode: 422,
  });
}

/** preHandler 已保证身份存在；缺失属装配错误，按 500 内部错误处理。 */
function adminPrincipal(request: FastifyRequest): AdminActor {
  const principal: AdminPrincipal | undefined = request.adminPrincipal;
  if (!principal) {
    throw new AppError('admin authentication missing', { code: 'internal_error', statusCode: 500 });
  }
  return { actor: principal.actor, actorRole: principal.role };
}

/** 审计维度上下文：关联 ID 来自 Task 1 钩子；来源 IP 经可信代理解析（admin/routes.ts 同法）。 */
function auditContext(request: FastifyRequest, trustedProxyCidrs: readonly string[]): AuditContext {
  return {
    sourceIp: resolveSourceIp(request.ip, request.headers['x-forwarded-for'], trustedProxyCidrs),
    correlationId: request.correlationId,
  };
}

export function registerSchedulingAdminRoutes(app: FastifyInstance, deps: SchedulingAdminRouteDeps): void {
  const requireAdmin = adminAuth(deps, 'admin');
  const requireReader = adminAuth(deps, 'ops');
  const { trustedProxyCidrs } = deps;

  const identities = new IdentityRepository(deps.pool);
  const service = new IdentityService({
    pool: deps.pool,
    identities,
    policy: new PolicyRepository(deps.pool),
    events: new SchedulingEventRepository(deps.pool),
    audit: deps.audit,
    stateStore: new IdentityStateStore({ redis: deps.redis }),
    breakers: new SchedulingBreakerStore(deps.pool),
  });

  app.get('/admin/v1/identities', { preHandler: requireReader }, async () => {
    return { identities: (await service.listIdentities()).map(identityDto) };
  });

  app.post('/admin/v1/identities', { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = identityCreateBodySchema.safeParse(request.body);
    if (!parsed.success) throw invalidRequestBody();
    const view = await service.createIdentity(adminPrincipal(request), parsed.data, auditContext(request, trustedProxyCidrs));
    void reply.status(201);
    return identityDto(view);
  });

  app.patch('/admin/v1/identities/:identityId', { preHandler: requireAdmin }, async (request) => {
    const { identityId } = request.params as { identityId: string };
    const parsed = identityPatchBodySchema.safeParse(request.body);
    if (!parsed.success) throw invalidRequestBody();
    const view = await service.updateIdentity(adminPrincipal(request), identityId, parsed.data, auditContext(request, trustedProxyCidrs));
    return identityDto(view);
  });

  app.get('/admin/v1/scheduling/policy', { preHandler: requireReader }, async () => {
    const record = await service.getPolicy();
    return { policy: record ? policyDto(record) : null };
  });

  app.patch('/admin/v1/scheduling/policy', { preHandler: requireAdmin }, async (request) => {
    const parsed = policyPatchBodySchema.safeParse(request.body);
    if (!parsed.success) throw invalidRequestBody();
    const record = await service.updatePolicy(adminPrincipal(request), parsed.data.policyData, auditContext(request, trustedProxyCidrs));
    return { policy: policyDto(record) };
  });

  app.post('/admin/v1/scheduling/breakers/:scope/restore', { preHandler: requireAdmin }, async (request) => {
    const { scope } = request.params as { scope: string };
    return service.restoreBreaker(adminPrincipal(request), scope, auditContext(request, trustedProxyCidrs));
  });
}
