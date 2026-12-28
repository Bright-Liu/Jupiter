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

/** 通道归属，取值与错误码目录的 channel1/channel2 同义（§6.3 两套调度形态）。 */
export const LEDGER_CHANNEL_VALUES = ['channel1', 'channel2'] as const;
export type LedgerChannel = (typeof LEDGER_CHANNEL_VALUES)[number];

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

/** 通道一用量组：无 token 数值，一次查询一条事件，query_count 恒为 1。 */
const channel1Usage = z.object({
  query_count: z.literal(1),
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

/** 台账事件统一 schema，按 channel 判别。 */
export const ledgerEventSchema = z.discriminatedUnion('channel', [
  channel2LedgerEventSchema,
  channel1LedgerEventSchema,
]);

export type Channel2LedgerEvent = z.infer<typeof channel2LedgerEventSchema>;
export type Channel1LedgerEvent = z.infer<typeof channel1LedgerEventSchema>;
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
 * ingest 条目：event_kind 判别的开始项 | 通道一终态项 | 通道二终态项。
 * 两个终态项的 event_kind 同为 attempt_finish，zod 判别联合不允许重复判别值，
 * 这里用普通三选一 union（按条校验，条数上限内性能足够）。
 */
export const ledgerIngestItemSchema = z.union([
  attemptStartItemSchema,
  channel1FinishItemSchema,
  channel2FinishItemSchema,
]);
export type LedgerIngestItem = z.infer<typeof ledgerIngestItemSchema>;

/** 批量事件信封：{ events: [...] }，数组非空；条数上限由服务端配置校验。 */
export const ledgerIngestEnvelopeSchema = z
  .object({
    events: z.array(ledgerIngestItemSchema).min(1),
  })
  .strict();
export type LedgerIngestEnvelope = z.infer<typeof ledgerIngestEnvelopeSchema>;
