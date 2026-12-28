import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { AuditRecord, AuditRepository } from '../audit/audit-repository.js';
import type { AdminPrincipal } from '../auth/admin-auth.js';
import { adminAuth } from '../auth/admin-auth.js';
import { resolveSourceIp } from '../admission/source-ip.js';
import type { CallerRecord } from '../callers/caller-repository.js';
import type { ApiKeyRecord } from '../callers/key-repository.js';
import type { AdminActor, AuditContext, CallerDetail, CallerService } from '../callers/service.js';
import { AppError } from '../errors.js';
import { auditQuerySchema, createKeyBodySchema, jsonObjectSchema } from './schemas.js';

export interface AdminRouteDeps {
  adminTokens: string[];
  opsTokens: string[];
  callerService: CallerService;
  audit: AuditRepository;
  /** 可信代理网段（TRUSTED_PROXY_CIDRS）。审计来源 IP 据此解析 X-Forwarded-For，默认无可信代理。 */
  trustedProxyCidrs: readonly string[];
}

function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function callerDto(record: CallerRecord): Record<string, unknown> {
  return {
    caller_id: record.callerId,
    display_name: record.displayName,
    owner: record.owner,
    status: record.status,
    rpm_limit: record.rpmLimit,
    max_concurrency: record.maxConcurrency,
    allowed_cidrs: record.allowedCidrs,
    // PAYG 兜底授权三字段（add-payg-fallback-guard design §4.2）；
    // fallback_policy_id 可为 null（未绑定），无任何密钥语义。
    fallback_enabled: record.fallbackEnabled,
    allowed_fallback_families: record.allowedFallbackFamilies,
    fallback_policy_id: record.fallbackPolicyId,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
  };
}

function callerDetailDto(detail: CallerDetail): Record<string, unknown> {
  return { ...callerDto(detail), model_patterns: detail.modelPatterns };
}

/** key 元数据线格式：白名单逐字段挑选，keyHash 与明文永不出管理 API（Task 3 交接约束）。 */
function keyDto(record: ApiKeyRecord): Record<string, unknown> {
  return {
    key_id: record.keyId,
    caller_id: record.callerId,
    key_prefix: record.keyPrefix,
    status: record.status,
    expires_at: isoOrNull(record.expiresAt),
    last_used_at: isoOrNull(record.lastUsedAt),
    created_at: record.createdAt.toISOString(),
    revoked_at: isoOrNull(record.revokedAt),
  };
}

function auditDto(record: AuditRecord): Record<string, unknown> {
  return {
    audit_id: record.auditId,
    actor: record.actor,
    actor_role: record.actorRole,
    action: record.action,
    caller_id: record.callerId,
    key_id: record.keyId,
    correlation_id: record.correlationId,
    source_ip: record.sourceIp,
    before: record.beforeData,
    after: record.afterData,
    created_at: record.createdAt.toISOString(),
  };
}

function invalidRequestBody(): AppError {
  return new AppError('request body must be a JSON object with fields of valid JSON types', {
    code: 'invalid_request_body',
    statusCode: 422,
  });
}

function invalidAuditQuery(): AppError {
  return new AppError('invalid audit query parameters', { code: 'invalid_audit_query', statusCode: 400 });
}

function parseJsonObjectBody(request: FastifyRequest): Record<string, unknown> {
  const parsed = jsonObjectSchema.safeParse(request.body);
  if (!parsed.success) throw invalidRequestBody();
  return parsed.data;
}

/**
 * preHandler 已保证身份存在；缺失属装配错误，按 500 内部错误处理。
 * 导出给同层 payg-routes.ts 复用（add-payg-fallback-guard 任务 3.3：审计助手单一出处，避免三处漂移）。
 */
export function adminPrincipal(request: FastifyRequest): AdminActor {
  const principal: AdminPrincipal | undefined = request.adminPrincipal;
  if (!principal) {
    throw new AppError('admin authentication missing', { code: 'internal_error', statusCode: 500 });
  }
  return { actor: principal.actor, actorRole: principal.role };
}

/**
 * 审计维度上下文：correlationId 来自 Task 1 的关联 ID 钩子；sourceIp 用 Task 5 的
 * resolveSourceIp 解析——对端在可信代理网段内才采信 X-Forwarded-For，否则按直连对端地址
 * （spec「伪造转发头」：直连调用方不能借转发头伪造来源；直连场景行为与一期一致）。
 * 导出给同层 payg-routes.ts 复用（add-payg-fallback-guard 任务 3.3）。
 */
export function auditContext(request: FastifyRequest, trustedProxyCidrs: readonly string[]): AuditContext {
  return {
    sourceIp: resolveSourceIp(request.ip, request.headers['x-forwarded-for'], trustedProxyCidrs),
    correlationId: request.correlationId,
  };
}

/**
 * 管理路由（前缀 /admin/v1，design §8）。
 *
 * 分层约定：形状校验在本层（422 invalid_request_body / 400 invalid_audit_query），
 * 语义校验与审计落库在 CallerService（400/404/409 由统一错误处理器映射）。
 */
export function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): void {
  const requireAdmin = adminAuth(deps, 'admin');
  const requireReader = adminAuth(deps, 'ops');
  const { trustedProxyCidrs } = deps;

  app.get('/admin/v1/callers', { preHandler: requireReader }, async () => {
    return { callers: (await deps.callerService.listCallers()).map(callerDto) };
  });

  app.post('/admin/v1/callers', { preHandler: requireAdmin }, async (request, reply) => {
    const body = parseJsonObjectBody(request);
    const record = await deps.callerService.createCaller(adminPrincipal(request), body, auditContext(request, trustedProxyCidrs));
    const detail = await deps.callerService.getCaller(record.callerId);
    if (!detail) {
      throw new AppError(`caller '${record.callerId}' does not exist`, { code: 'caller_not_found', statusCode: 404 });
    }
    void reply.status(201);
    return callerDetailDto(detail);
  });

  app.get('/admin/v1/callers/:callerId', { preHandler: requireReader }, async (request) => {
    const { callerId } = request.params as { callerId: string };
    const detail = await deps.callerService.getCaller(callerId);
    if (!detail) throw new AppError(`caller '${callerId}' does not exist`, { code: 'caller_not_found', statusCode: 404 });
    return callerDetailDto(detail);
  });

  app.patch('/admin/v1/callers/:callerId', { preHandler: requireAdmin }, async (request) => {
    const { callerId } = request.params as { callerId: string };
    const body = parseJsonObjectBody(request);
    await deps.callerService.updateCaller(adminPrincipal(request), callerId, body, auditContext(request, trustedProxyCidrs));
    const detail = await deps.callerService.getCaller(callerId);
    if (!detail) throw new AppError(`caller '${callerId}' does not exist`, { code: 'caller_not_found', statusCode: 404 });
    return callerDetailDto(detail);
  });

  app.delete('/admin/v1/callers/:callerId', { preHandler: requireAdmin }, async () => {
    // spec「物理删除被拒绝」：一期不提供物理删除，显式 409 提示停用，保留审计关联。
    throw new AppError('physical delete is not allowed; deactivate the caller instead (停用: PATCH status="disabled")', {
      code: 'caller_delete_not_allowed',
      statusCode: 409,
    });
  });

  app.get('/admin/v1/callers/:callerId/keys', { preHandler: requireReader }, async (request) => {
    const { callerId } = request.params as { callerId: string };
    const detail = await deps.callerService.getCaller(callerId);
    if (!detail) throw new AppError(`caller '${callerId}' does not exist`, { code: 'caller_not_found', statusCode: 404 });
    return { keys: (await deps.callerService.listKeys(callerId)).map(keyDto) };
  });

  app.post('/admin/v1/callers/:callerId/keys', { preHandler: requireAdmin }, async (request, reply) => {
    const { callerId } = request.params as { callerId: string };
    const parsed = createKeyBodySchema.safeParse(request.body);
    if (!parsed.success) throw invalidRequestBody();
    const created = await deps.callerService.createKey(
      adminPrincipal(request),
      callerId,
      parsed.data.expiresAt !== undefined ? new Date(parsed.data.expiresAt) : undefined,
      auditContext(request, trustedProxyCidrs)
    );
    void reply.status(201);
    return {
      key_id: created.keyId,
      caller_id: created.callerId,
      key_prefix: created.keyPrefix,
      status: created.status,
      expires_at: isoOrNull(created.expiresAt),
      created_at: created.createdAt.toISOString(),
      secret: created.secret,
    };
  });

  app.post('/admin/v1/callers/:callerId/keys/:keyId/revoke', { preHandler: requireAdmin }, async (request) => {
    const { callerId, keyId } = request.params as { callerId: string; keyId: string };
    const revoked = await deps.callerService.revokeKey(
      adminPrincipal(request),
      callerId,
      keyId,
      auditContext(request, trustedProxyCidrs)
    );
    return keyDto(revoked);
  });

  app.get('/admin/v1/audit', { preHandler: requireAdmin }, async (request) => {
    const parsed = auditQuerySchema.safeParse(request.query);
    if (!parsed.success) throw invalidAuditQuery();
    const events = await deps.audit.list({
      callerId: parsed.data.caller_id,
      action: parsed.data.action,
      from: parsed.data.from !== undefined ? new Date(parsed.data.from) : undefined,
      to: parsed.data.to !== undefined ? new Date(parsed.data.to) : undefined,
      limit: parsed.data.limit,
    });
    return { events: events.map(auditDto) };
  });
}
