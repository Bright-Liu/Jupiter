/**
 * 台账事件构造与校验（tasks 2.1）。
 *
 * 职责：attempt_id 生成、开始记录（StartRecord）构造、结束事件基于
 * contracts zod schema 的校验与 attempt_id 回填。本模块是批量写入
 * SDK（后续任务）的事件层地基，只做事件层的构造与校验，不触库。
 *
 * 错误信息硬性要求（add-seat-ledger specs/seat-ledger「禁止字段」场景）：
 * 校验错误绝不回显字段值。LedgerValidationError.issues 只含字段路径
 * （如 correlation.caller_id）；zod issue 的 received/input/message 等
 * 可能携带字段值的属性一律不进入任何错误文本。
 */

import { randomUUID } from 'node:crypto';

import {
  ATTEMPT_ID_PREFIX,
  attemptIdSchema,
  correlationIdSchema,
  ledgerEventSchema,
  newApiRequestIdSchema,
  type LedgerEvent,
} from '@jupiter/contracts';

/** 开始尝试事件的入参：调用方视角的扁平字段，attempt_id 由本模块生成。 */
export interface StartAttemptInput {
  /**
   * channel3（官方 API PAYG 兜底，add-payg-fallback-guard）仅类型面放行：
   * 兜底一次付费尝试只写终态事件，PAYG 生产端不构造 channel3 开始记录。
   */
  channel: 'channel1' | 'channel2' | 'channel3';
  caller_id: string;
  correlation_id: string;
  new_api_request_id?: string;
  model: string;
  identity_id: string;
  scope: string;
  pod: string | null;
  slot: number | null;
  internal_session_id: string;
  switched_identity: boolean;
  attempt_no: number;
  received_at?: string;
  started_at?: string | null;
  window_reset_at?: string | null;
  /**
   * 调用方已为本尝试持有的标识（如 agy-shell 的 roundId=attempt-id 头）：显式
   * 传入即复用，保证同一尝试的 start/finish 两行 attempt_id 一致（幂等键
   * (correlation_id, attempt_no) 之外的身份锚点）。缺省由本模块生成。
   */
  attempt_id?: string;
  /** channel3 origin 组字段（仅 channel3 语义需要；开始记录当前不产出，类型面对齐契约）。 */
  provider?: string;
  project_ref?: string;
  credential_ref?: string;
}

/** 开始记录：入参字段加本模块生成的 attempt_id；received_at 缺省补当前时间。 */
export interface StartRecord extends StartAttemptInput {
  attempt_id: string;
  received_at: string;
}

/**
 * 台账事件校验失败。
 *
 * message 固定为 ledger event validation failed，不携带任何字段值；
 * issues 只含被拒字段的路径（如 correlation.caller_id）。
 */
export class LedgerValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super('ledger event validation failed');
    this.name = 'LedgerValidationError';
    this.issues = issues;
  }
}

/** zod issue 的最小结构视图：只读路径与未知键名，不触碰可能携带字段值的属性。 */
interface IssueLike {
  readonly path?: readonly PropertyKey[];
  readonly code?: unknown;
  readonly keys?: readonly unknown[];
}

/**
 * 把单个 zod issue 转成字段路径。
 *
 * strict() 的未知键问题（unrecognized_keys）把键名放在 keys 里、path 只指向
 * 父对象，这里用 keys 补出被拒字段的完整路径（如顶层禁存键 employee_email）。
 * 键名是字段路径不是字段值，可以出现在 issues 中；值绝不回显。
 */
function issueToFieldPaths(issue: IssueLike): string[] {
  const base = (issue.path ?? []).map(String).join('.');
  if (issue.code === 'unrecognized_keys' && Array.isArray(issue.keys)) {
    return issue.keys.map((key) => (base ? `${base}.${String(key)}` : String(key)));
  }
  return [base === '' ? '(root)' : base];
}

/** 从 zod error 提取全部字段路径，保证不含字段值。 */
export function toFieldPaths(error: { issues: readonly unknown[] }): string[] {
  return error.issues.flatMap((issue) => issueToFieldPaths(issue as IssueLike));
}

/** 生成单次上游尝试标识：att_<uuid>，匹配 contracts 的 ATTEMPT_ID_PATTERN。 */
export function generateAttemptId(): string {
  return `${ATTEMPT_ID_PREFIX}${randomUUID()}`;
}

/**
 * buildStartRecord 允许的入参键：StartAttemptInput 全字段（含可选 attempt_id）。
 * attempt_id 传入即复用（complete-ledger-pipeline 2.5：调用方持有本尝试标识时
 * start/finish 同 id）；缺省由本模块生成。调用方纪律：只传本尝试的标识，
 * 不跨尝试复用。
 */
const START_RECORD_KEYS: ReadonlySet<string> = new Set([
  'channel',
  'caller_id',
  'correlation_id',
  'new_api_request_id',
  'model',
  'identity_id',
  'scope',
  'pod',
  'slot',
  'internal_session_id',
  'switched_identity',
  'attempt_no',
  'received_at',
  'started_at',
  'window_reset_at',
  'attempt_id',
  // channel3 origin 组（add-payg-fallback-guard）：类型面对齐契约，当前无生产方。
  'provider',
  'project_ref',
  'credential_ref',
]);

/**
 * 构造开始记录。
 *
 * 用 contracts schema 校验 correlation_id 与 new_api_request_id，
 * 拒绝未知键；非法抛 LedgerValidationError。
 * attempt_id 显式传入即复用（缺省新生成；显式值补形态校验——HTTP 路径有
 * attemptStartItemSchema 同款 `att_<uuid>` 校验，直连路径此前缺这道闸，
 * 任意字符串可作 attempts 主键撞 23505 成毒批，评审修复），received_at 缺省补当前时间。
 */
export function buildStartRecord(input: StartAttemptInput): StartRecord {
  const issues: string[] = [];

  const unknownKeys = Object.keys(input).filter((key) => !START_RECORD_KEYS.has(key));
  issues.push(...unknownKeys);

  if (!correlationIdSchema.safeParse(input.correlation_id).success) {
    issues.push('correlation_id');
  }

  if (input.attempt_id !== undefined) {
    if (!attemptIdSchema.safeParse(input.attempt_id).success) {
      issues.push('attempt_id');
    }
  }

  if (input.new_api_request_id !== undefined) {
    if (!newApiRequestIdSchema.safeParse(input.new_api_request_id).success) {
      issues.push('new_api_request_id');
    }
  }

  if (issues.length > 0) {
    throw new LedgerValidationError(issues);
  }

  return {
    ...input,
    attempt_id: input.attempt_id ?? generateAttemptId(),
    received_at: input.received_at ?? new Date().toISOString(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 校验结束事件：走 contracts ledgerEventSchema（strict，按 channel 判别）。
 *
 * attempt_id 在 schema 中 optional：事件缺 attempt_id 时生成合法 att_ 值
 * 回填后再校验；显式传入的非法 attempt_id 由 schema 拒绝。
 * 合法事件原样返回，非法抛 LedgerValidationError。
 */
export function validateEndEvent(event: unknown): LedgerEvent {
  let candidate = event;
  if (
    isRecord(event) &&
    isRecord(event.correlation) &&
    event.correlation.attempt_id === undefined
  ) {
    candidate = {
      ...event,
      correlation: { ...event.correlation, attempt_id: generateAttemptId() },
    };
  }

  const parsed = ledgerEventSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new LedgerValidationError(toFieldPaths(parsed.error));
  }
  return parsed.data;
}
