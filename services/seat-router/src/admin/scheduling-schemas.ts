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
