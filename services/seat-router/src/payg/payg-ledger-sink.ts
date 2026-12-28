/**
 * PAYG 台账事件 sink（add-payg-fallback-guard tasks 5.1、5.2 前半）。
 *
 * 设计依据：openspec/changes/add-payg-fallback-guard/design.md 5.2/5.3/7.3 与
 * shared/contracts/src/ledger-event.ts 的 channel3LedgerEventSchema。
 *
 * 职责边界：本模块只做 channel3 台账事件的构造、校验与转交，不触库、不触网。
 * 一次受控付费兜底对应一条终态事件（无开始项），family=official-api、
 * fallback=true 是常量归属字段；坐席字段组对官方流量不适用，用 origin 组替代。
 *
 * 写入端口结论（tasks 5.1 读码核对，2026-12-28）：
 * shared/ledger-client 的 LedgerClient 公开面只有 startAttempt/completeAttempt
 * 配对入口；completeAttempt(event) 是「校验后入队、批量 flush」的 fire-and-forget
 * 接口（返回 void，落库由 flush 循环异步完成），没有「单发 end 事件并 await 落库」
 * 的公开方法；直接落库面 persistEventBatch（pg-sink，经 writer.ts 再导出）是
 * ingest 服务端持久化函数，签名吃 start/end 混合批次。因此本模块定义自己的最小
 * 写入端口 PaygLedgerWriter（append(event)：转交一条已校验事件），生产装配
 * （wave 2 由主会话接线）再落到 LedgerClient.completeAttempt（有界队列批量写
 * seat_ledger.attempts）或 ingest HTTP writer。落库装配点与 complete-ledger-pipeline
 * 的串行合并关系：channel3 终态项 schema（channel3FinishItemSchema）已由契约
 * 扩展组合进 ingest 信封，attempts 表结构与聚合重算归 complete-ledger-pipeline，
 * 本模块不新建第二套台账表。
 *
 * 脱敏纪律（tasks 5.2 / design 8.1）：
 * - 输入接口在 TS 类型面就不收提示词正文、员工邮箱、令牌字段，绕过类型混入的键
 *   由 strict schema 拒绝（测试验证）；
 * - error_class 只允许有界枚举（与 tasks 2.1 ProviderResultClass 同词表），
 *   绝不透传上游 message；
 * - credential_ref 只允许 secret: 前缀的 Secret 键引用名，绝不含凭据值。
 *
 * 错误不回显纪律：构造期语义校验失败与 schema 校验失败都抛 LedgerValidationError
 * （@jupiter/ledger-client），message 固定为 'ledger event validation failed'，
 * issues 只含字段路径，不含字段值。
 */
import {
  FALLBACK_FAMILY_VALUES,
  LEDGER_USAGE_MISSING_REASONS,
  PAYG_PROVIDER_VALUES,
  PAYG_QUOTA_TYPE,
  type Channel3LedgerEvent,
  type FallbackFamily,
  type LedgerEvent,
  type LedgerUsageMissingReason,
  type PaygProvider,
} from '@jupiter/contracts';
import { LedgerValidationError, validateEndEvent } from '@jupiter/ledger-client';

import { PROVIDER_RESULT_CLASS_VALUES } from './provider-types.js';

/**
 * 兜底事件的脱敏错误分类词表：直接取 provider 端口的 ProviderResultClass 正本
 * （provider-types.ts），单一来源；这是有界枚举，上游 message 文本绝不进入台账。
 */
export const PAYG_ERROR_CLASS_VALUES = PROVIDER_RESULT_CLASS_VALUES;
export type PaygErrorClass = (typeof PAYG_ERROR_CLASS_VALUES)[number];

/**
 * PAYG 用量缺失 reason 词表：contracts LEDGER_USAGE_MISSING_REASONS 的 PAYG 子集。
 * intermediate_suppressed 是通道二 tool_calls 挂起的中间估算语义，PAYG 无此形态，
 * 不放进本模块输入类型；产出侧 schema 仍按契约全集兜底。
 */
export const PAYG_USAGE_MISSING_REASONS = [
  'upstream_error',
  'timeout',
  'cancelled',
  'usage_unavailable',
] as const;
export type PaygUsageMissingReason = (typeof PAYG_USAGE_MISSING_REASONS)[number];

/** usageMetadata 五 token 字段（Gemini usageMetadata 映射，tasks 2.4 口径）。 */
export interface PaygUsageTokens {
  promptTokens: number;
  candidatesTokens: number;
  thoughtsTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

/**
 * 用量输入形态（判别联合，调用方必须显式二选一）：
 * - ok：五 token 齐备（成功且上游给了 usageMetadata）；
 * - missing：用量缺失，reason 必须取自 PAYG_USAGE_MISSING_REASONS；
 *   缺失绝不写全零 token 冒充真实用量（design 7.3 缺失语义）。
 */
export type PaygUsageInput =
  | { status: 'ok'; tokens: PaygUsageTokens }
  | { status: 'missing'; reason: PaygUsageMissingReason };

/** buildPaygFallbackEvent 的入参。字段清单刻意最小化：不含任何禁存字段。 */
export interface PaygFallbackEventInput {
  /** 关联组：caller_id/correlation_id/model 直传；new_api_request_id 能取得时记录。 */
  callerId: string;
  correlationId: string;
  /**
   * 本次付费尝试的最终 attempt_id：由调用方新生成的 att_<uuid>。
   * design 5.3：contracts ATTEMPT_ID_PATTERN 不允许 att_<uuid>-payg 后缀，
   * 故不派生原池 attempt_id，而是新生成，并靠 correlation_id 与原池失败事件串联。
   * 生成可用 @jupiter/ledger-client 的 generateAttemptId()。
   */
  attemptId: string;
  model: string;
  newApiRequestId?: string;

  /** origin 组：provider/project_ref/credential_ref，绝不存凭据值。 */
  provider: PaygProvider;
  /** GCP 非数字项目 ID；纯数字项目号按脱敏纪律不进台账（构造期即拒）。 */
  projectRef: string;
  /** Secret 键引用名（如 secret:seat-router-secret/GEMINI_API_KEY）。 */
  credentialRef: string;

  /** result 组。 */
  status: 'success' | 'failed';
  /**
   * 脱敏错误分类：失败时取 PAYG_ERROR_CLASS_VALUES 词表（不可归类时可为 null），
   * 成功时必须为 null；绝不透传上游 message。
   */
  errorClass: PaygErrorClass | null;
  firstChunkMs?: number | null;
  totalMs?: number | null;

  /** time 组：ISO 8601（允许带时区偏移）；流未开始（headersSent 前失败）时 started_at 为 null。 */
  receivedAt: string;
  startedAt: string | null;
  finishedAt: string;

  /** 用量形态：必填，成功与失败都要显式给出（失败恒 missing）。 */
  usage: PaygUsageInput;
}

/**
 * PAYG 台账写入端口：转交一条已通过 validateEndEvent 校验的台账事件。
 *
 * 生产装配点（wave 2，主会话接线）：
 * - LedgerClient.completeAttempt(event)：入队批量写 seat_ledger.attempts
 *   （跨 schema 写入方案与 complete-ledger-pipeline 对齐，本模块不建表）；
 * - 或 ingest HTTP writer（shared/ledger-client/src/http-writer.ts）。
 * 端口保持 Promise<void>：装配侧若走 completeAttempt 的 fire-and-forget 队列，
 * 用 async 包装立即 resolve 即可；调用方（编排器）对台账转交失败只记日志，
 * 不打断响应回程（design 5.2：台账事件在响应回程路径上写）。
 */
export type PaygLedgerWriter = (event: LedgerEvent) => Promise<void>;

/** 语义构造校验失败：与 schema 校验失败同型，issues 只含字段路径，不含字段值。 */
function reject(issuePaths: string[]): never {
  throw new LedgerValidationError(issuePaths);
}

/** 纯数字项目号（GCP project number）形态：与契约 schema 的 refine 同一正则。 */
const NUMERIC_PROJECT_REF = /^\d+$/;

/** 凭据值形态（assistant-adapter 脱敏纪律的两类 Google 令牌）：出现在引用名即拒。 */
const CREDENTIAL_VALUE_SHAPES: RegExp[] = [/AIza[0-9A-Za-z_-]{30,}/, /ya29\.[A-Za-z0-9._-]*/];

/**
 * 构造 channel3 官方 API PAYG 兜底台账事件。
 *
 * 构造期语义校验（失败一律抛 LedgerValidationError，issues 只含字段路径）：
 * - project_ref 纯数字拒绝（GCP 项目号不入台账）；
 * - credential_ref 必须以 'secret:' 开头（保守校验：凭据真值形态不可能带此前缀），
 *   且不得含 AIza/ya29. 凭据值形态；
 * - 成功事件 error_class 必须为 null，失败事件 usage 必须为 missing 形态；
 * - 成功 + 用量缺失时 reason 必须是 'usage_unavailable'（成功回合不存在
 *   upstream_error/timeout/cancelled 语义）。
 * 语义校验通过后组装事件并立即经 validateEndEvent（contracts strict schema）
 * 校验，保证本函数产出的事件恒合法；非法（含调用方绕过 TS 类型混入禁存字段）
 * 由 schema 拒绝并抛 LedgerValidationError。
 */
export function buildPaygFallbackEvent(input: PaygFallbackEventInput): Channel3LedgerEvent {
  if (NUMERIC_PROJECT_REF.test(input.projectRef)) {
    reject(['origin.project_ref']);
  }
  if (!input.credentialRef.startsWith('secret:')) {
    reject(['origin.credential_ref']);
  }
  for (const shape of CREDENTIAL_VALUE_SHAPES) {
    if (shape.test(input.credentialRef)) {
      reject(['origin.credential_ref']);
    }
  }

  if (input.status === 'success') {
    if (input.errorClass !== null) {
      reject(['result.error_class']);
    }
    if (input.usage.status === 'missing' && input.usage.reason !== 'usage_unavailable') {
      reject(['usage.reason']);
    }
  } else if (input.usage.status === 'ok') {
    // 失败回合不写 token 计数（design 5.2：失败只有脱敏分类与缺失标记）。
    reject(['usage']);
  }

  const usage: Channel3LedgerEvent['usage'] =
    input.usage.status === 'ok'
      ? {
          prompt_tokens: input.usage.tokens.promptTokens,
          candidates_tokens: input.usage.tokens.candidatesTokens,
          thoughts_tokens: input.usage.tokens.thoughtsTokens,
          cached_tokens: input.usage.tokens.cachedTokens,
          total_tokens: input.usage.tokens.totalTokens,
          quotatype: PAYG_QUOTA_TYPE,
        }
      : { status: 'missing', reason: input.usage.reason };

  const family: FallbackFamily = FALLBACK_FAMILY_VALUES[0];

  const candidate: Channel3LedgerEvent = {
    channel: 'channel3',
    family,
    fallback: true,
    correlation: {
      caller_id: input.callerId,
      correlation_id: input.correlationId,
      attempt_id: input.attemptId,
      model: input.model,
      ...(input.newApiRequestId !== undefined
        ? { new_api_request_id: input.newApiRequestId }
        : {}),
    },
    origin: {
      provider: input.provider,
      project_ref: input.projectRef,
      credential_ref: input.credentialRef,
    },
    result: {
      status: input.status,
      error_class: input.status === 'success' ? null : input.errorClass,
      switched_identity: false,
      attempt_no: 1,
      first_chunk_ms: input.firstChunkMs ?? null,
      total_ms: input.totalMs ?? null,
    },
    time: {
      received_at: input.receivedAt,
      started_at: input.startedAt,
      finished_at: input.finishedAt,
      window_reset_at: null,
    },
    usage,
  };

  // 产出恒合法的保证点：strict schema 校验（validateEndEvent 对已带合法
  // attempt_id 的事件原样校验），非法抛 LedgerValidationError。
  const validated = validateEndEvent(candidate);
  if (validated.channel !== 'channel3') {
    // 不可达：candidate 是常量 channel3 构造；此分支只为收窄返回类型。
    reject(['channel']);
  }
  return validated;
}

/**
 * PAYG 台账 sink：持有写入端口，提供「构造 + 校验 + 转交」的单一入口。
 * 事件构造失败（语义或 schema）同步抛 LedgerValidationError，不进端口；
 * 端口转交失败由调用方按日志处置（回程不被台账打断）。
 */
export class PaygLedgerSink {
  constructor(private readonly writer: PaygLedgerWriter) {}

  /** 构造并转交一条 channel3 兜底事件；构造细节与校验纪律见 buildPaygFallbackEvent。 */
  async record(input: PaygFallbackEventInput): Promise<Channel3LedgerEvent> {
    const event = buildPaygFallbackEvent(input);
    await this.writer(event);
    return event;
  }
}

/** 词表成员运行时校验（调用方绕过 TS 类型时兜底，TS 类型面已收敛）。 */
export function isPaygUsageMissingReason(value: unknown): value is PaygUsageMissingReason {
  return typeof value === 'string' && (PAYG_USAGE_MISSING_REASONS as readonly string[]).includes(value);
}

/** 契约缺失 reason 全集再导出（仅供对账/测试引用；构造入口用 PAYG 子集）。 */
export const CONTRACT_LEDGER_USAGE_MISSING_REASONS = LEDGER_USAGE_MISSING_REASONS;

/** 契约 provider 词表再导出：与 payg_fallback_policies.provider 同源。 */
export const CONTRACT_PAYG_PROVIDER_VALUES = PAYG_PROVIDER_VALUES;
