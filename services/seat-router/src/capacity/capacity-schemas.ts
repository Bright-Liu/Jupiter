import { z } from 'zod';

/**
 * 容量管理 API 的请求形状校验（add-capacity-control tasks.md 2.1 / 3.1，Task 6）。
 *
 * 与 admin/scheduling-schemas.ts 分层约定一致：这里只验证「是不是合法的 JSON 对象 /
 * 字段 JSON 类型 / 键集合封闭 / reason 必填 1..512」；业务语义（mode 取值域与 auto
 * 拒绝、数值非负与百分比域、podId 格式、timeoutMs 正整数、active_target 硬上限）
 * 统一在容量控制服务 / 既有排空服务校验并返回 400 invalid_capacity_params 等。
 * 形状错误一律 422 invalid_request_body（路由层统一抛出）。
 *
 * reason 是审计必填项（spec：每次调整写审计并携带原因），长度 1..512 是形状约束：
 * 缺失、空串、超长都在本层 422，不进入服务层。
 */

/** PATCH /admin/v1/capacity/config 请求体：reason 必填 + 各可选配置字段。
 *  字段只做 JSON 类型判定（数字不带范围校验），mode 刻意用 string 而非 enum——
 *  「mode='auto' 被拒（E4/E7 未校准）」按 brief 属语义错误（400），不是形状错误。 */
export const capacityConfigPatchBodySchema = z.strictObject({
  reason: z.string().min(1).max(512),
  mode: z.string().optional(),
  activeTarget: z.number().optional(),
  maxTotalSlots: z.number().optional(),
  maxActiveIdentities: z.number().optional(),
  maxNewLoginsPerHour: z.number().optional(),
  maxIdentityTurnoverPercent: z.number().optional(),
  scaleUpStepMax: z.number().optional(),
  scaleDownStepMax: z.number().optional(),
  scaleUpCooldownMs: z.number().optional(),
  scaleDownCooldownMs: z.number().optional(),
  evaluationIntervalMs: z.number().optional(),
  /** 通道一日池三元组；null = 「未设置」（E8 校准前语义，库层 jsonb null 字面量）。 */
  dailyPool: z
    .strictObject({
      demand: z.number(),
      dailyCap: z.number(),
      targetRatio: z.number(),
    })
    .nullable()
    .optional(),
});

export type CapacityConfigPatchBody = z.infer<typeof capacityConfigPatchBodySchema>;

/**
 * POST /admin/v1/capacity/drain 请求体：identity/pod 二分支（Task 5），scope 是形状层
 * 判别键（结构路由，非语义）；identityId/podId/timeoutMs 只做 JSON 类型判定，格式与
 * 范围（podId 正则、正整数超时）归排空服务 400 invalid_capacity_params。
 */
export const capacityDrainBodySchema = z.discriminatedUnion('scope', [
  z.strictObject({
    scope: z.literal('identity'),
    identityId: z.string(),
    reason: z.string().min(1).max(512),
  }),
  z.strictObject({
    scope: z.literal('pod'),
    podId: z.string(),
    reason: z.string().min(1).max(512),
    timeoutMs: z.number(),
  }),
]);

export type CapacityDrainBody = z.infer<typeof capacityDrainBodySchema>;

/**
 * POST /admin/v1/capacity/drain/:drainId/cancel 请求体（complete-capacity-runtime tasks 2.5，
 * design D3.2）：reason 可选（缺省审计 reason=null，原排空 reason 保留在任务行）；形状错
 * 422 invalid_request_body。后端不引入 confirm 标志或二次确认令牌（design D3.2 裁决：
 * admin 凭证 + 全程审计已足，两段式确认是控制台交互职责）。
 */
export const capacityDrainCancelBodySchema = z.strictObject({
  reason: z.string().min(1).max(512).optional(),
});

export type CapacityDrainCancelBody = z.infer<typeof capacityDrainCancelBodySchema>;

/**
 * POST /admin/v1/capacity/pod-scale-events 请求体：reason 必填（审计）；slots 可选
 * （complete-capacity-runtime tasks 4.2，design D6）：拟新增 Pod 的槽位数，提供时服务层
 * 以「当前静态槽位总和 + slots」跑 max_total_slots 投影校验，越界 400；缺省维持
 * 「只留痕不扩容」的既有 advisory 行为。正整数域在本层判定（0/负数无投影语义）。
 */
export const podScaleEventBodySchema = z.strictObject({
  reason: z.string().min(1).max(512),
  slots: z.number().int().positive().optional(),
});

export type PodScaleEventBody = z.infer<typeof podScaleEventBodySchema>;

/**
 * GET /admin/v1/capacity/events 查询参数（与 schedulingEventsQuerySchema 同风格：
 * strict 拒绝未知参数，limit/offset 形状错误一律 400 invalid_capacity_query）。
 * kind 保持宽松字符串：未匹配的 kind 只会得到空结果，不做取值域闸（过滤语义：
 * 不匹配 ≠ 非法）；缺省时路由层按 CAPACITY_EVENT_KINDS 全集过滤。
 */
export const capacityEventsQuerySchema = z.strictObject({
  kind: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type CapacityEventsQueryParams = z.infer<typeof capacityEventsQuerySchema>;
