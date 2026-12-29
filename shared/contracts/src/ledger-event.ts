/**
 * 台账事件 schema（跨服务契约）。
 *
 * 来源（design.md D3）：生产设计篇 §12.2「指标与坐席台账」的五字段组表。
 * 本项目的台账是坐席台账，不是员工账单；一条事件对应一次上游尝试，
 * 每次换号另记一条（attempt_no 递增，switched_identity 标记是否换过身份）。
 *
 * 字段命名用 snake_case，与 §12.2 表格词条及未来台账库列名一致；
 * add-seat-ledger 的建库迁移以本 schema 为参照（proposal 不在本 change 内建表）。
 *
 * 禁存字段：员工邮箱、New API 原始令牌、提示词正文、员工计费金额。
 * schema 用 strict() 拒绝一切未知键，禁存键自然被拒；
 * FORBIDDEN_LEDGER_FIELDS 列出代表性禁存键，测试逐项验证拒绝。
 */

import { z } from 'zod';

import { correlationIdSchema, attemptIdSchema, newApiRequestIdSchema } from './correlation.js';
import { modalityCountsSchema } from './multimodal-input.js';

/**
 * 通道归属：channel1/channel2 与错误码目录同义（§6.3 两套调度形态）；
 * channel3（add-payg-fallback-guard）是官方 API PAYG 兜底事件——它没有开始项、
 * 没有 seat 字段组，只在终态项与事件 schema 的判别联合中出现。
 */
export const LEDGER_CHANNEL_VALUES = ['channel1', 'channel2', 'channel3'] as const;
export type LedgerChannel = (typeof LEDGER_CHANNEL_VALUES)[number];

/**
 * 兜底家族枚举（add-payg-fallback-guard tasks 1.4）：caller 的
 * allowed_fallback_families 与 channel3 台账 family 字段的合法值集合。
 * 当前唯一合法值 official-api（族一 A：Gemini Developer API 与 Vertex AI 平台
 * API 上的官方 generateContent）；新增家族走 OpenSpec 变更评审。
 */
export const FALLBACK_FAMILY_VALUES = ['official-api'] as const;
export type FallbackFamily = (typeof FALLBACK_FAMILY_VALUES)[number];

/**
 * 官方 API PAYG 用量的 quotatype 固定值（add-payg-fallback-guard design 7.3）。
 * quotatype 本身保持自由字符串（不破坏 channel2 现有取值），channel3 事件
 * 固定写入该值并在 schema 用 literal 锁死；对账按 family=official-api 且
 * quotatype=official-api-payg 筛选。
 */
export const PAYG_QUOTA_TYPE = 'official-api-payg';

/** channel3 事件的官方 provider 枚举（payg_fallback_policies.provider 同词表）。 */
export const PAYG_PROVIDER_VALUES = ['gemini-dev', 'vertex'] as const;
export type PaygProvider = (typeof PAYG_PROVIDER_VALUES)[number];

/**
 * channel3（官方 API PAYG 兜底）在 attempts 表身份列的稳定占位身份
 * （add-payg-fallback-guard design 7.3：官方流量没有坐席身份，NOT NULL 身份列
 * 写此占位且不进 identity 聚合；消费方 shared/ledger-client pg-sink 与
 * web/console mock 投影共用，正本在 contracts）。
 */
export const PAYG_IDENTITY_PLACEHOLDER = 'payg-official-api';

/** 尝试结果状态。 */
export const LEDGER_RESULT_STATUS_VALUES = ['success', 'failed'] as const;
export type LedgerResultStatus = (typeof LEDGER_RESULT_STATUS_VALUES)[number];

/** 禁存字段代表键（§12.2：需要还原调用人时，用关联标识到 New API 的请求日志查询）。 */
export const FORBIDDEN_LEDGER_FIELDS = [
  'employee_email',
  'new_api_token',
  'prompt_text',
  'employee_amount',
] as const;

/** ISO 8601 时间串，允许带时区偏移（官方窗口重置时刻可能给非 UTC 偏移）。 */
const isoDatetime = z.iso.datetime({ offset: true });

/**
 * 关联字段组。caller_id 与关联 ID 为 caller-access spec「请求关联与审计维度」
 * 对坐席尝试记录的 MUST 要求；attempt_id 语义见 src/correlation.ts，每次换号另记。
 */
const correlationGroup = z.object({
  caller_id: z.string().min(1),
  correlation_id: correlationIdSchema,
  attempt_id: attemptIdSchema.optional(),
  new_api_request_id: newApiRequestIdSchema.optional(),
  model: z.string().min(1),
}).strict();

/** 坐席字段组。通道一不占槽位、无本地进程，slot 与 pod 为 null。 */
const seatGroup = z.object({
  identity_id: z.string().min(1),
  /** 项目或许可域（官方按项目/location/edition 成池）。 */
  scope: z.string().min(1),
  pod: z.string().min(1).nullable(),
  slot: z.number().int().nonnegative().nullable(),
  /** ACP 会话或 GE session 的内部标识。 */
  internal_session_id: z.string().min(1),
}).strict();

/** 结果字段组。error_class 建议取错误码目录中的 code 或上游错误分类。 */
const resultGroup = z.object({
  status: z.enum(LEDGER_RESULT_STATUS_VALUES),
  error_class: z.string().min(1).nullable(),
  switched_identity: z.boolean(),
  attempt_no: z.number().int().positive(),
  first_chunk_ms: z.number().nonnegative().nullable(),
  total_ms: z.number().nonnegative().nullable(),
  /**
   * 多模态输入计量（add-multimodal-image-input design D7，optional 保持旧事件兼容）：
   * 只存图片数与格式/大小计数桶，绝不存单图精确值、URL、host 或图像内容。
   * 通道三（官方 API 兜底）不携带本字段，沿用自有结果组。
   */
  modality_counts: modalityCountsSchema.optional(),
}).strict();

/** 通道二用量组（完整形态）：六个 token 字段加 quotatype（官方配额类型，arjuna 实测 schema）。 */
const channel2Usage = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  candidates_tokens: z.number().int().nonnegative(),
  thoughts_tokens: z.number().int().nonnegative(),
  cached_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  quotatype: z.string().min(1),
}).strict();

/**
 * 用量缺失形态的登记制 reason 词表（design.md D7）。
 * intermediate_suppressed：tool_calls 挂起的中间估算按防双计裁决不作为终局用量。
 */
export const LEDGER_USAGE_MISSING_REASONS = [
  'upstream_error',
  'cancelled',
  'timeout',
  'usage_unavailable',
  'intermediate_suppressed',
] as const;
export type LedgerUsageMissingReason = (typeof LEDGER_USAGE_MISSING_REASONS)[number];

/**
 * 通道二用量缺失形态（complete-ledger-pipeline tasks 1.2 / design.md D7）：
 * 失败、取消、超时或用量不可解析的回合如实入账用这个形态，
 * MUST NOT 写全零 token 冒充真实用量。
 */
export const channel2UsageMissingSchema = z.object({
  status: z.literal('missing'),
  reason: z.enum(LEDGER_USAGE_MISSING_REASONS),
}).strict();
export type Channel2UsageMissing = z.infer<typeof channel2UsageMissingSchema>;

/** 通道二用量联合：完整六字段用量 | 缺失标记。 */
const channel2UsageUnion = z.union([channel2Usage, channel2UsageMissingSchema]);

/**
 * 通道一用量组：无 token 数值，一次尝试一条事件。query_count 允许 0 或 1：
 * 1=尝试触达上游（GE 收到并响应请求，含非 2xx）；0=尝试未发出上游请求
 * （凭证缺失、连接被拒、刷新 fail-closed 等），按次口径不虚计 GE 消耗
 * （2026-12-29 评审修复，生产端 assistant-adapter 以 upstreamDispatched 判定）。
 */
const channel1Usage = z.object({
  query_count: z.union([z.literal(0), z.literal(1)]),
}).strict();

/** 时间字段组：官方窗口重置时刻拿不到时为 null。 */
const timeGroup = z.object({
  received_at: isoDatetime,
  started_at: isoDatetime.nullable(),
  finished_at: isoDatetime,
  window_reset_at: isoDatetime.nullable(),
}).strict();

const baseEvent = {
  correlation: correlationGroup,
  seat: seatGroup,
  result: resultGroup,
  time: timeGroup,
};

/** 通道二台账事件（agy 周池，按 token 计量）。usage 为「完整六字段 | 缺失标记」联合。 */
export const channel2LedgerEventSchema = z
  .object({
    channel: z.literal('channel2'),
    ...baseEvent,
    usage: channel2UsageUnion,
  })
  .strict();

/** 通道一台账事件（Assistant 查询池，按次计数）。 */
export const channel1LedgerEventSchema = z
  .object({
    channel: z.literal('channel1'),
    ...baseEvent,
    usage: channel1Usage,
  })
  .strict();

/*
 * channel3（官方 API PAYG 兜底事件，add-payg-fallback-guard design 7.3）。
 *
 * 一次受控付费兜底一条事件：family/fallback 是常量字段（strict 下常量即归属保证，
 * 官方流量与通道一按次事件、通道二坐席池事件严格区分）。坐席字段组对官方流量
 * 不适用，用 origin 组替代（provider/project_ref/credential_ref，绝不存凭据值）；
 * 关联/时间字段组复用。attempt_no 固定 1（兜底是独立的一次付费尝试，不换号），
 * switched_identity 固定 false，均在 schema 层用 literal 锁死。
 */

/** channel3 结果组：复用通道二字段名，attempt_no/switched_identity 收紧为常量。 */
const channel3ResultGroup = z
  .object({
    status: z.enum(LEDGER_RESULT_STATUS_VALUES),
    error_class: z.string().min(1).nullable(),
    switched_identity: z.literal(false),
    attempt_no: z.literal(1),
    first_chunk_ms: z.number().nonnegative().nullable(),
    total_ms: z.number().nonnegative().nullable(),
  })
  .strict();

/** channel3 origin 组：官方流量的来源面（替代坐席字段组）。 */
const channel3OriginGroup = z
  .object({
    /** 官方 provider（PAYG_PROVIDER_VALUES），与 policy.provider 同词表。 */
    provider: z.enum(PAYG_PROVIDER_VALUES),
    /**
     * GCP 项目标识。非数字 project ID（如 my-project）；纯数字项目号按
     * assistant-adapter 脱敏纪律不进台账（数字项目号等同资源标识，泄漏面大）。
     */
    project_ref: z
      .string()
      .min(1)
      .refine((value) => !/^\d+$/.test(value), 'project_ref 必须是非数字项目 ID'),
    /** 凭据引用名（如 secret:seat-router-secret/GEMINI_API_KEY），绝不含凭据值。 */
    credential_ref: z.string().min(1),
  })
  .strict();

/** channel3 官方用量组：usageMetadata 五字段如实映射，quotatype 固定 official-api-payg。 */
const channel3Usage = z
  .object({
    prompt_tokens: z.number().int().nonnegative(),
    candidates_tokens: z.number().int().nonnegative(),
    thoughts_tokens: z.number().int().nonnegative(),
    cached_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
    quotatype: z.literal(PAYG_QUOTA_TYPE),
  })
  .strict();

/**
 * channel3 用量联合：完整五字段 | 缺失标记（复用通道二的缺失形态与 reason 词表）。
 * 成功但上游缺 usageMetadata 时 MUST 用缺失标记（usage_unavailable），不写零值冒充。
 */
const channel3UsageUnion = z.union([channel3Usage, channel2UsageMissingSchema]);

/** 官方 API PAYG 兜底台账事件。 */
export const channel3LedgerEventSchema = z
  .object({
    channel: z.literal('channel3'),
    family: z.enum(FALLBACK_FAMILY_VALUES),
    fallback: z.literal(true),
    correlation: correlationGroup,
    origin: channel3OriginGroup,
    result: channel3ResultGroup,
    time: timeGroup,
    usage: channel3UsageUnion,
  })
  .strict();

/** 台账事件统一 schema，按 channel 判别。 */
export const ledgerEventSchema = z.discriminatedUnion('channel', [
  channel2LedgerEventSchema,
  channel1LedgerEventSchema,
  channel3LedgerEventSchema,
]);

export type Channel2LedgerEvent = z.infer<typeof channel2LedgerEventSchema>;
export type Channel1LedgerEvent = z.infer<typeof channel1LedgerEventSchema>;
export type Channel3LedgerEvent = z.infer<typeof channel3LedgerEventSchema>;
export type LedgerEvent = z.infer<typeof ledgerEventSchema>;

/*
 * ingest 信封层（complete-ledger-pipeline tasks 1.2 / design.md D1）。
 *
 * 判别只存在于信封层：条目以 event_kind 区分开始项与终态项，
 * event_kind 不进入已冻结的 ledgerEventSchema 事件对象，strict 五字段组
 * 与既有黄金向量不受影响。信封对 error_class 不做词表校验（保持自由
 * 字符串入库），分类归桶走 error-classes.ts。
 */

/** ingest 条目判别键取值。 */
export const LEDGER_INGEST_EVENT_KIND_VALUES = ['attempt_start', 'attempt_finish'] as const;
export type LedgerIngestEventKind = (typeof LEDGER_INGEST_EVENT_KIND_VALUES)[number];

/**
 * 批量事件信封默认条数上限。服务端可用 LEDGER_INGEST_MAX_BATCH 覆盖，
 * 缺省与本常量同值；超限由 seat-ledger 路由层判 400 invalid_parameter
 * （design.md D1：413 是框架 bodyLimit 响应，与条数超限语义分开）。
 */
export const LEDGER_INGEST_MAX_BATCH = 200;

/**
 * 开始项 schema：对应写入端 StartRecord 全字段。
 * attempt_id 可缺省（服务端回填生成）；received_at 必填（生产端构造时已补）；
 * started_at / window_reset_at 缺省语义与服务端 StartRecord 一致（null）。
 */
export const attemptStartItemSchema = z
  .object({
    event_kind: z.literal('attempt_start'),
    channel: z.enum(LEDGER_CHANNEL_VALUES),
    attempt_id: attemptIdSchema.optional(),
    correlation_id: correlationIdSchema,
    new_api_request_id: newApiRequestIdSchema.optional(),
    caller_id: z.string().min(1),
    model: z.string().min(1),
    identity_id: z.string().min(1),
    scope: z.string().min(1),
    pod: z.string().min(1).nullable(),
    slot: z.number().int().nonnegative().nullable(),
    internal_session_id: z.string().min(1),
    switched_identity: z.boolean(),
    attempt_no: z.number().int().positive(),
    received_at: isoDatetime,
    started_at: isoDatetime.nullable().optional(),
    window_reset_at: isoDatetime.nullable().optional(),
  })
  .strict();
export type AttemptStartItem = z.infer<typeof attemptStartItemSchema>;

/** 终态项与已冻结事件共用五字段组（correlation/seat/result/time + usage）。 */
const finishEventBase = {
  correlation: correlationGroup,
  seat: seatGroup,
  result: resultGroup,
  time: timeGroup,
} as const;

/** 终态项（通道一）：usage 为按次计量形态。 */
export const channel1FinishItemSchema = z
  .object({
    event_kind: z.literal('attempt_finish'),
    channel: z.literal('channel1'),
    ...finishEventBase,
    usage: channel1Usage,
  })
  .strict();

/** 终态项（通道二）：usage 为「完整六字段 | 缺失标记」联合。 */
export const channel2FinishItemSchema = z
  .object({
    event_kind: z.literal('attempt_finish'),
    channel: z.literal('channel2'),
    ...finishEventBase,
    usage: channel2UsageUnion,
  })
  .strict();

export type Channel1FinishItem = z.infer<typeof channel1FinishItemSchema>;
export type Channel2FinishItem = z.infer<typeof channel2FinishItemSchema>;

/**
 * 终态项（channel3，add-payg-fallback-guard）：origin 组替代 seat 组，
 * family/fallback 常量字段与事件 schema 同构。PAYG 兜底不产生开始项
 * （一次付费尝试只写终态事件），ingest 信封只放行其终态项。
 */
export const channel3FinishItemSchema = z
  .object({
    event_kind: z.literal('attempt_finish'),
    channel: z.literal('channel3'),
    family: z.enum(FALLBACK_FAMILY_VALUES),
    fallback: z.literal(true),
    correlation: correlationGroup,
    origin: channel3OriginGroup,
    result: channel3ResultGroup,
    time: timeGroup,
    usage: channel3UsageUnion,
  })
  .strict();
export type Channel3FinishItem = z.infer<typeof channel3FinishItemSchema>;

/**
 * ingest 条目：event_kind 判别的开始项 | 通道一终态项 | 通道二终态项 |
 * channel3 终态项。多个终态项的 event_kind 同为 attempt_finish，zod 判别联合
 * 不允许重复判别值，这里用普通 union（按条校验，条数上限内性能足够）。
 */
export const ledgerIngestItemSchema = z.union([
  attemptStartItemSchema,
  channel1FinishItemSchema,
  channel2FinishItemSchema,
  channel3FinishItemSchema,
]);
export type LedgerIngestItem = z.infer<typeof ledgerIngestItemSchema>;

/** 批量事件信封：{ events: [...] }，数组非空；条数上限由服务端配置校验。 */
export const ledgerIngestEnvelopeSchema = z
  .object({
    events: z.array(ledgerIngestItemSchema).min(1),
  })
  .strict();
export type LedgerIngestEnvelope = z.infer<typeof ledgerIngestEnvelopeSchema>;
