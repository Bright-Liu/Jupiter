import { z } from 'zod';

import { FALLBACK_POLICY_ID_PATTERN } from '../callers/validation.js';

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

// ---- PAYG 管理面（add-payg-fallback-guard 任务 3.3，design §4.4）----
// 这里只做请求形状校验；凭据字段拒绝（payg_secret_rejected）、confirmEnable 跨字段
// 规则（invalid_payg_confirm）与 policy 语义校验（payg_policy_invalid）在 payg-routes.ts。

/** PATCH /admin/v1/payg/settings 请求体：至少给一个可写字段；未知字段直接拒绝。
 * activePolicyId 是 policy 引用（可 null 清空登记），形态与 policy 表 CHECK 同口径；
 * 一期仅登记不参与授权判定（design §4.3），故只校验形态不校验存在性。 */
export const paygSettingsPatchBodySchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    killSwitch: z.boolean().optional(),
    activePolicyId: z.string().regex(FALLBACK_POLICY_ID_PATTERN).nullable().optional(),
    confirmEnable: z.boolean().optional(),
  })
  .refine(
    (body) => body.enabled !== undefined || body.killSwitch !== undefined || body.activePolicyId !== undefined,
    { message: 'patch must contain at least one of enabled, killSwitch, activePolicyId' }
  );

/** POST /admin/v1/payg/kill-switch 请求体：active 必填布尔，reason 必填说明文字。
 * 长度约束与 BudgetStore.setKill 的入库校验同口径（非空、≤200 字符，按原文计），
 * 保证通过本层校验的 reason 不会在 setKill 处再炸成 500。 */
export const paygKillSwitchBodySchema = z.strictObject({
  active: z.boolean(),
  reason: z
    .string()
    .max(200)
    .refine((value) => value.trim().length > 0, { message: 'reason must not be blank' }),
});

/** GET /admin/v1/payg/budget 查询参数：policy_id 形态与 policy 表 CHECK 同口径。 */
export const paygBudgetQuerySchema = z.strictObject({
  policy_id: z.string().regex(FALLBACK_POLICY_ID_PATTERN),
  period: z.enum(['day', 'month']),
});
