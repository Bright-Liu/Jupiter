import { identityStateSchema } from '@jupiter/contracts';
import { z } from 'zod';

/**
 * 调度身份/策略管理 API 的请求形状校验（Task 10，与 admin/schemas.ts 分层约定一致）。
 *
 * 这里只验证「是不是合法的 JSON 对象 / 字段 JSON 类型 / 键集合封闭」；业务语义
 * （identity_id 键段合法性、channel 取值域、并发上限范围、模型数组非空等）统一在
 * IdentityService 校验并返回 400 invalid_identity_params / invalid_policy_params，
 * 避免两处规则漂移。形状错误一律 422 invalid_request_body（路由层统一抛出）。
 */

/** 请求体结构守卫：必须是普通 JSON 对象（数组、标量、null 都拒绝）。 */
export const jsonObjectSchema = z.custom<Record<string, unknown>>(
  (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
);

/**
 * POST /admin/v1/identities 请求体。strict：未知字段（含 credential_value 这类凭据正文
 * 伪装键）直接 422，绝不进入服务层。字段只做 JSON 类型判定；channel 刻意用 string 而非
 * enum——「未知 channel」按 brief 属语义错误（400 invalid_identity_params），不是形状错误。
 */
export const identityCreateBodySchema = z.strictObject({
  identityId: z.string(),
  channel: z.string(),
  projectRef: z.string(),
  credentialRef: z.string(),
  allowedModels: z.array(z.string()),
  maxConcurrency: z.number(),
  enabled: z.boolean().optional(),
  tosFrozen: z.boolean().optional(),
  notes: z.string().optional(),
});

export type IdentityCreateBody = z.infer<typeof identityCreateBodySchema>;

/**
 * PATCH /admin/v1/identities/:identityId 请求体：全部字段可选，至少一个（服务层校验）。
 * identity_id 与 channel 不可改（仓库层白名单同口径）；cooldown_until / quota_exhausted
 * 是故障处置（Task 9 FaultHandler）的领地，不开放本 API 面。
 */
export const identityPatchBodySchema = z.strictObject({
  projectRef: z.string().optional(),
  credentialRef: z.string().optional(),
  allowedModels: z.array(z.string()).optional(),
  maxConcurrency: z.number().optional(),
  enabled: z.boolean().optional(),
  tosFrozen: z.boolean().optional(),
  notes: z.string().optional(),
});

export type IdentityPatchBody = z.infer<typeof identityPatchBodySchema>;

/** PATCH /admin/v1/scheduling/policy 请求体：policyData 必须是 JSON 对象（内容语义归服务层）。 */
export const policyPatchBodySchema = z.strictObject({
  policyData: z.record(z.string(), z.unknown()),
});

export type PolicyPatchBody = z.infer<typeof policyPatchBodySchema>;

/**
 * GET /admin/v1/scheduling/state 查询参数（Task 11，与 admin/schemas.ts 的 auditQuerySchema
 * 同风格：strict 拒绝未知参数，limit/offset 形状错误一律 400 invalid_scheduling_query）。
 *
 * 过滤参数语义（路由层只管形状，匹配规则在 SchedulingQueryService）：
 * - identity_id / channel 按 PG 登记精确匹配；未知 channel 只会得到空结果，不做取值域闸
 *   （filter 语义：不匹配 ≠ 非法，与 audit 的 caller_id/action 过滤同口径）。
 * - state 按 Redis 运行态值过滤；取值域是 contracts 冻结的七态枚举（状态枚举封闭），
 *   未知值在此直接 400 而不是静默空页。
 * - limit 缺省 50 上限 200，与 audit 一致；offset 从 0 起。
 */
export const schedulingStateQuerySchema = z.strictObject({
  identity_id: z.string().trim().min(1).max(128).optional(),
  state: identityStateSchema.optional(),
  channel: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type SchedulingStateQueryParams = z.infer<typeof schedulingStateQuerySchema>;

/**
 * GET /admin/v1/scheduling/events 查询参数：identity_id / kind 精确过滤。kind 的词汇表
 * 是开放集合（事件 kind 随调度链路演进），保持宽松字符串，未知 kind 过滤结果为空。
 */
export const schedulingEventsQuerySchema = z.strictObject({
  identity_id: z.string().trim().min(1).max(128).optional(),
  kind: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type SchedulingEventsQueryParams = z.infer<typeof schedulingEventsQuerySchema>;
