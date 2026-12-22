/**
 * IdentitySelector 端口类型（assistant-adapter Task 7，design D4）。
 *
 * 来源（task-7-brief.md 与裁决）：
 * - 端口只含 select/release 两个方法；attemptId 形态 att_<uuid>
 *   （contracts §关联 ID 的 ATTEMPT_ID_PATTERN）；
 * - IdentityLease 是单次上游尝试的身份租约：attempt/台账/日志各处引用
 *   租约字段，不引用 selector 实例；
 * - AttemptResult 是 attempt 终态三值，release 时告知 selector；
 * - 本文件只放类型，不放运行时逻辑。
 */

/** 单次上游尝试的身份租约（design D4）。 */
export interface IdentityLease {
  /** 尝试标识，att_<uuid>，每次 select 新生成。 */
  attemptId: string;
  /** 使用的坐席身份 ID。 */
  identityId: string;
  /** 身份适用范围（如通道维度），随身份配置透出。 */
  scope: string;
  /** 内部 GE 会话标识占位：ge-session-<uuid>，粘滞语义归调度 change。 */
  internalSessionId: string;
}

/** attempt 终态：release 时告知 selector 本次尝试结果。 */
export type AttemptResult = 'success' | 'failed' | 'cancelled';

/** select 入参：调用方、会话粘滞键与请求模型，供选择与关联记录使用。 */
export interface IdentitySelectInput {
  /** 调用方标识（New API 侧渠道/租户维度）。 */
  callerId: string;
  /** 会话粘滞键（Task 6 resolveSessionKey 产出）。 */
  sessionKey: string;
  /** 对外请求的 model 名。 */
  model: string;
}

/**
 * 身份选择端口（design D4）。
 * select 返回本次尝试的身份租约，无可用身份时抛 AdapterError
 * （kind='identity_unavailable'）；release 释放租约并告知结果，实现须幂等。
 */
export interface IdentitySelector {
  select(input: IdentitySelectInput): Promise<IdentityLease>;
  release(lease: IdentityLease, result: AttemptResult): Promise<void>;
}
