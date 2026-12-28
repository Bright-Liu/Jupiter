/**
 * 内部错误分类与对外错误体（assistant-adapter Task 2；tasks 4.2 增受控例外）。
 *
 * 来源（task-2-brief.md 与裁决口径）：
 * - AdapterError 按内部 kind 分类，httpStatus 字段记录上游原始状态
 *   （供指标与台账），对外响应不透传该状态；
 * - 对外 code 缺省恒为 contracts 可用集合中的 internal_error，draft 码
 *   （identity_unavailable 等）不出现在对外响应，准入类错误码由 3.x 准入链产生；
 * - 受控例外（tasks 4.2）：model_not_allowed 的对外码即为契约码（与 seat-router
 *   准入拒绝同码同状态同 type——403 + invalid_request_error），不可重试；
 * - detail 构造时先过 redactText，敏感凭证不进 message 与日志。
 */

import { AVAILABLE_ERROR_CODES, findErrorCodeEntry } from '@jupiter/contracts';

import { redactText } from './redact.js';

/** AdapterError 内部分类。 */
export type AdapterErrorKind =
  | 'upstream_status'
  | 'upstream_body'
  | 'upstream_unavailable'
  | 'identity_unavailable'
  | 'invalid_request'
  | 'model_not_allowed'
  | 'internal';

/** 无上游状态可记录的 kind 的默认 HTTP 状态（brief 映射表 + tasks 4.2）。 */
const DEFAULT_STATUS_BY_KIND: Record<Exclude<AdapterErrorKind, 'upstream_status'>, number> = {
  upstream_body: 502,
  upstream_unavailable: 503,
  identity_unavailable: 503,
  invalid_request: 400,
  model_not_allowed: 403,
  internal: 500,
};

/** 未提供 detail 时各 kind 的缺省对外文案；只含固定词句，不含任何敏感值。 */
const DEFAULT_MESSAGE_BY_KIND: Record<AdapterErrorKind, string> = {
  upstream_status: 'upstream returned an error status',
  upstream_body: 'upstream returned an unexpected response body',
  upstream_unavailable: 'upstream is temporarily unavailable',
  identity_unavailable: 'no assistant identity is currently available',
  invalid_request: 'invalid request',
  model_not_allowed: 'model is not allowed for this caller',
  internal: 'internal error',
};

/** 记入 httpStatus 字段的上游状态清单：401/403/429/5xx。 */
function isRecordedUpstreamStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * 计算 AdapterError.httpStatus 字段：
 * - upstream_status 记入上游 401/403/429/5xx（供指标与台账），其余取值回退 502；
 * - 其余 kind 按 brief 映射表：upstream_body=502、upstream_unavailable=503、
 *   identity_unavailable=503、invalid_request=400、internal=500。
 * 注意：该值不直接作为对外响应状态，对外状态见 responseStatusFor。
 */
export function httpStatusFor(kind: AdapterErrorKind, upstreamStatus?: number): number {
  if (kind === 'upstream_status') {
    return upstreamStatus !== undefined && isRecordedUpstreamStatus(upstreamStatus)
      ? upstreamStatus
      : 502;
  }
  return DEFAULT_STATUS_BY_KIND[kind];
}

/** 台账 error_class 取值：kind 本身，或 kind 拼接被记录的上游状态（如 upstream_status_429）。 */
function errorClassFor(kind: AdapterErrorKind, upstreamStatus?: number): string {
  if (kind === 'upstream_status' && upstreamStatus !== undefined && isRecordedUpstreamStatus(upstreamStatus)) {
    return `${kind}_${upstreamStatus}`;
  }
  return kind;
}

/** 重试语义：429 与 5xx、连接类故障可重试；401/403、请求非法与其余缺省不可重试。 */
function retryableFor(kind: AdapterErrorKind, upstreamStatus?: number): boolean {
  if (kind === 'upstream_status') {
    if (upstreamStatus === undefined) return false;
    return upstreamStatus === 429 || (upstreamStatus >= 500 && upstreamStatus <= 599);
  }
  return kind === 'upstream_unavailable';
}

/** AdapterError 构造参数。detail 为内部原始错误描述，构造时先脱敏。 */
export interface AdapterErrorOptions {
  kind: AdapterErrorKind;
  /** 上游 HTTP 状态码，仅 upstream_status 使用。 */
  upstreamStatus?: number;
  /** 内部错误描述（可能含敏感凭证），构造时先过 redactText。 */
  detail?: string;
  /** 关联的请求 ID，输出到对外错误体 request_id 字段。 */
  requestId?: string;
  /** 原始抛出对象，挂到 Error.cause，仅供日志排查。 */
  cause?: unknown;
  /**
   * 工具模拟请求侧拒绝原因（add-adapter-tool-simulation design D7/D8）：
   * 仅工具协议校验类 400 携带，供 tool_simulation 结构化事件的 outcome 字段；
   * 其他错误不设置。值域由抛出点保证为低基数枚举字面量。
   */
  toolReason?: string;
  /**
   * 显式对外错误码（add-multimodal-image-input tasks 3.2）：缺省 undefined 时
   * 保持既有映射（model_not_allowed → 契约码，其余 → internal_error）；
   * 设置时必须为 contracts 非 draft 可用码，对外错误体直接携带该码。
   * 图像类拒绝用 image_input_unsupported（HTTP 400，type invalid_request_error）。
   */
  outboundCode?: string;
}

/**
 * assistant-adapter 内部错误。
 * kind/httpStatus/retryable/errorClass 供指标与台账；message 由脱敏后的
 * detail 或各 kind 固定缺省文案构成，可直接进入对外错误体。
 */
export class AdapterError extends Error {
  readonly kind: AdapterErrorKind;
  /** 上游原始状态（upstream_status 的 401/403/429/5xx）或 kind 缺省状态；对外状态另见 responseStatusFor。 */
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly errorClass: string;
  readonly detail: string | undefined;
  readonly requestId: string | undefined;
  /** 工具模拟请求侧拒绝原因；仅协议校验类 400 携带（见 AdapterErrorOptions）。 */
  readonly toolReason: string | undefined;
  /** 显式对外错误码（tasks 3.2）；缺省 undefined 保持既有对外码映射。 */
  readonly outboundCode: string | undefined;

  constructor(options: AdapterErrorOptions) {
    const detail = options.detail === undefined ? undefined : redactText(options.detail);
    super(detail ?? DEFAULT_MESSAGE_BY_KIND[options.kind], {
      cause: options.cause,
    });
    this.name = 'AdapterError';
    this.kind = options.kind;
    this.httpStatus = httpStatusFor(options.kind, options.upstreamStatus);
    this.retryable = retryableFor(options.kind, options.upstreamStatus);
    this.errorClass = errorClassFor(options.kind, options.upstreamStatus);
    this.detail = detail;
    this.requestId = options.requestId;
    this.toolReason = options.toolReason;
    if (options.outboundCode !== undefined) {
      const entry = findErrorCodeEntry(options.outboundCode);
      if (entry === undefined || entry.draft || !AVAILABLE_ERROR_CODES.includes(options.outboundCode)) {
        throw new Error(`outboundCode ${options.outboundCode} 不是 contracts 非 draft 可用码`);
      }
    }
    this.outboundCode = options.outboundCode;
  }
}

/** 对外错误体形态（OpenAI 兼容 error 对象，request_id 可选）。 */
export interface AdapterErrorBody {
  error: {
    message: string;
    type: string;
    code: string;
    request_id?: string;
  };
}

/**
 * 缺省对外错误码与 type。model_not_allowed 之外的所有 kind 统一用它；
 * 429 等映射到准入码（caller_rpm_limit_exceeded 等）由 3.x 准入链产生，
 * 不在本模块实现。
 */
const OUTBOUND_ERROR_CODE = 'internal_error';
const OUTBOUND_ERROR_TYPE = 'internal_error';

/**
 * 受控例外（tasks 4.2）：model_not_allowed 的对外码即为契约码，与 seat-router
 * 准入拒绝同码（403）、同 type（invalid_request_error，AppError 按状态推导的
 * 4xx 粗分类）。码已在 contracts 目录（非 draft），模块加载即校验，漂移启动
 * 即失败；目录本身不改。
 */
const MODEL_NOT_ALLOWED_CODE = 'model_not_allowed';
const MODEL_NOT_ALLOWED_TYPE = 'invalid_request_error';

// 模块加载即校验对外码合法性：必须是 contracts 目录中的非 draft 可用码。
// contracts 漂移（internal_error 被移除或转 draft）时进程启动即失败，而不是运行期才暴露。
const outboundCodeEntry = findErrorCodeEntry(OUTBOUND_ERROR_CODE);
if (outboundCodeEntry === undefined || outboundCodeEntry.draft) {
  throw new Error(`对外错误码 ${OUTBOUND_ERROR_CODE} 不在 @jupiter/contracts 可用集合内`);
}
if (!AVAILABLE_ERROR_CODES.includes(OUTBOUND_ERROR_CODE)) {
  throw new Error(`对外错误码 ${OUTBOUND_ERROR_CODE} 未登记在 AVAILABLE_ERROR_CODES`);
}

// 受控例外码同纪律：目录漂移（model_not_allowed 被移除或转 draft）启动即失败。
const modelNotAllowedEntry = findErrorCodeEntry(MODEL_NOT_ALLOWED_CODE);
if (modelNotAllowedEntry === undefined || modelNotAllowedEntry.draft) {
  throw new Error(`对外错误码 ${MODEL_NOT_ALLOWED_CODE} 不在 @jupiter/contracts 可用集合内`);
}
if (!AVAILABLE_ERROR_CODES.includes(MODEL_NOT_ALLOWED_CODE)) {
  throw new Error(`对外错误码 ${MODEL_NOT_ALLOWED_CODE} 未登记在 AVAILABLE_ERROR_CODES`);
}

/**
 * 生成对外错误体。显式 outboundCode 优先（tasks 3.2：图像类拒绝用
 * image_input_unsupported）；其次 model_not_allowed 契约码（受控例外，tasks 4.2）；
 * 其余 kind 统一输出 code=internal_error。type：显式码与受控例外均为 4xx 形态
 * invalid_request_error（AppError 同款粗分类）。
 * message 已在 AdapterError 构造时脱敏，不含内部错误类名。
 */
export function toErrorBody(err: AdapterError): AdapterErrorBody {
  const controlled = err.kind === 'model_not_allowed';
  const explicit = err.outboundCode !== undefined;
  const body: AdapterErrorBody = {
    error: {
      message: err.message,
      type: controlled || explicit ? MODEL_NOT_ALLOWED_TYPE : OUTBOUND_ERROR_TYPE,
      code: explicit
        ? (err.outboundCode as string)
        : controlled
          ? MODEL_NOT_ALLOWED_CODE
          : OUTBOUND_ERROR_CODE,
    },
  };
  if (err.requestId !== undefined) {
    body.error.request_id = err.requestId;
  }
  return body;
}

/**
 * 对外响应 HTTP 状态：upstream_status 统一映射 502（上游原始状态仅进指标
 * 与台账，不透传给调用方），其余 kind 直接使用 httpStatus 字段
 * （upstream_body=502、upstream_unavailable=503、identity_unavailable=503、
 * invalid_request=400、model_not_allowed=403、internal=500）。
 */
export function responseStatusFor(err: AdapterError): number {
  return err.kind === 'upstream_status' ? 502 : err.httpStatus;
}
