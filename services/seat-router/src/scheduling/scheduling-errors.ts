/**
 * 调度派发侧的专用错误（tasks.md 2.4：无可用身份错误与 Retry-After）。
 *
 * 有意不是 AppError：全池无可用身份的拒绝不得复用任何未转正的 draft 错误码
 * （identity_unavailable 等）映射 HTTP 响应——draft 码转正之前，该错误不进
 * AppError 注册表，也不走 `error instanceof AppError` 的统一错误处理分类。
 * HTTP 层（后续任务接线）按实例的 retryAfterSeconds 组装 503 + Retry-After 响应头，
 * 本类只承载语义，不做任何 HTTP 映射。
 */

/** 全池无可用身份：拒绝发生在调用 agent 之前，携带建议的重试间隔（秒）。 */
export class SchedulingUnavailableError extends Error {
  /** 建议调用方等待的重试间隔（秒）：全池最早冷却截止的剩余秒数，无截止信息时兜底 30。 */
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'SchedulingUnavailableError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
