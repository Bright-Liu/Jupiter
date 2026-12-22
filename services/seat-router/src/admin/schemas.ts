import { z } from 'zod';

/**
 * 管理 API 的请求形状校验。
 *
 * 这里只验证「是不是合法的 JSON 对象 / 字段 JSON 类型」；业务语义（caller_id 格式、
 * 限额范围、CIDR 与模型 pattern 合法性）统一在 CallerService 校验并返回
 * 400 invalid_caller_input / invalid_key_input，避免两处规则漂移。
 */

/** 请求体结构守卫：必须是普通 JSON 对象（数组、标量、null 都拒绝）。 */
export const jsonObjectSchema = z.custom<Record<string, unknown>>(
  (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
);

export const createKeyBodySchema = z.strictObject({
  /** 过期时刻，ISO 8601 含时区；缺省永不过期。 */
  expiresAt: z.iso.datetime({ offset: true }).optional(),
});

/** 审计查询参数。strict：未知参数直接拒绝；limit 超过 200 一律拒绝。 */
export const auditQuerySchema = z.strictObject({
  caller_id: z.string().trim().min(1).max(128).optional(),
  action: z.string().trim().min(1).max(128).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
