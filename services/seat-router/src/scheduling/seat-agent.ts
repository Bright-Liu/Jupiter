/**
 * seat-agent 客户端端口与 fake 实现（tasks.md 2.3 前半；内容面扩展归 add-seat-dispatch 1.1）。
 *
 * 端口（SeatAgentClient）把「把一个回合派发到上游坐席」抽象成两个动作：
 * - dispatch：发起一次派发，返回结果 union——成功带 attemptRef 与 upstreamSessionId；
 *   失败带三选一 outcome（client_cancelled / timeout / upstream_error）与 retryable。
 * - cancel：对仍在挂起中的派发放弃等待并让它以 client_cancelled 结束；对已结束的
 *   引用是 no-op（尽力而为的清理动作，不抛错）。
 *
 * 内容面（add-seat-dispatch）：dispatch 语义保持「回合终态才 resolve」——上游内容字节
 * 经 req.sink 在回合进行中逐段写出（响应头先经 onHeaders），dispatch 的 resolve/reject
 * 仍只表达回合终态。这样 DispatchService 的超时竞速、租约释放与粘滞落库时序完全不变：
 * 流式中途的取消/超时同样走既有 client_cancelled / timeout 收尾。成功分支的
 * upstreamSessionId 允许 null：上游未回传会话标识时以 null 落粘滞绑定（会话连续性由
 * 调度侧 session_key 确定性派生保证，不依赖上游回传）。
 *
 * 本文件零 Redis/PG 依赖，只有端口类型与 FakeSeatAgent；DispatchService（Task 6）
 * 与双副本测试（Task 12）把 FakeSeatAgent 作为注入桩，用脚本表达每次 dispatch 的
 * 结果，用挂起模式（deferred promise）从外部控制结束时机来测超时与取消。
 */

/** 一次派发请求：调度侧已选好身份并完成占用后，交给 seat-agent 执行回合所需的最小信息。 */
export interface SeatDispatchRequest {
  identityId: string;
  model: string;
  correlationId: string;
  attemptId: string;
  /** 粘滞重绑定时携带的原上游会话标识；新会话为 null/undefined。 */
  upstreamSessionId?: string | null;
  /**
   * 调度侧会话摘要（SchedulingSessionKey.sessionDigest）：上游未回传会话标识时的
   * session_key 兜底值。同一会话两次传入恒等（SHA-256 摘要），上游据它派生稳定会话。
   */
  sessionKey?: string;
  /**
   * 定向派发目标基址（add-pool-multinode tasks 2.3/design D4）：属主 Pod 的稳定基址
   * （SeatAgentDirectory 按身份查表产出）；缺省 undefined 走客户端构造基址
   * （单节点兼容回退）。cancel 同参转发，保证取消命中同一属主。
   */
  targetBaseUrl?: string;
  /** 取消信号：已 abort 时 dispatch 不再发起派发，立即返回 client_cancelled。 */
  signal?: AbortSignal;
  /** OpenAI 请求面消息（chat completions messages 数组），转发给 seat-agent。 */
  messages?: unknown;
  /** OpenAI 流式开关：true 时上游按 SSE 回程；缺省按非流式。 */
  stream?: boolean;
  /**
   * OpenAI stream_options 透传（add-anthropic-messages-api tasks 3.4，additive 扩展）：
   * HTTP 客户端在该选项存在时输出 `stream_options:{include_usage}`；缺省不产生该字段，
   * 既有请求体逐字节不变。
   */
  streamOptions?: { includeUsage?: boolean };
  /**
   * 内容回程 sink：上游响应头与内容字节的唯一出口。真实客户端在收到上游响应头时调
   * onHeaders（恰一次），随后逐段 write、终态时 end；非 2xx 响应不进 sink（走失败
   * 分支，调用方组装结构化错误）。调度侧（DispatchService/FakeSeatAgent）不感知 sink。
   */
  sink?: RoundContentSink;
}

/** 上游响应头信息：onHeaders 的载荷。status 恒为 2xx（非 2xx 不进 sink）。 */
export interface RoundContentHeaders {
  status: number;
  /** 上游 content-type（SSE 为 text/event-stream）；缺失时调用方按响应体性质兜底。 */
  contentType: string | null;
  /** 上游会话标识（如 x-agy-session 响应头）；上游未回传为 null。 */
  upstreamSessionId: string | null;
}

/** 内容回程 sink：调度派发把上游内容字节回传调用方的最小通道。 */
export interface RoundContentSink {
  /** 上游响应头到达（每回合恰一次，仅 2xx）；调用方此刻完成回程响应头写出发。 */
  onHeaders(info: RoundContentHeaders): void;
  /** 逐段写出上游内容字节（顺序与上游一致）。 */
  write(chunk: Uint8Array): void;
  /** 上游内容自然结束。取消/超时/流中断的截断收尾由调用方按终态处理。 */
  end(): void;
}

/** 派发结果 union：成功带 attemptRef 与上游会话标识；失败按 outcome 三分类并给出可否重试。 */
export type SeatDispatchResult =
  | { ok: true; attemptRef: string; upstreamSessionId: string | null }
  | {
      ok: false;
      outcome: 'client_cancelled' | 'timeout' | 'upstream_error';
      errorClass?: string;
      httpStatus?: number;
      /** 上游错误文本（截断后），供错误分类器做模式匹配；不进调用方响应体。 */
      message?: string;
      retryable: boolean;
      /**
       * 上游 429 携带的重置时刻（epoch 毫秒；缺省=上游未提供）。来源为防御式提取
       * （Retry-After 响应头秒值 / 错误体 reset_time ISO 串或 epoch、retry_after_ms），
       * 评审修复：fault-handler 的 resetTime 形参已就绪但此前无任何调用点传入，
       * 服务端 reset 明确时身份被多冻（兜底最长 7 天），白白收缩池容量。
       */
      upstreamResetTimeMs?: number;
    };

/** seat-agent 客户端端口：调度侧只依赖本接口，不感知上游通道实现（真实 agent / fake）。 */
export interface SeatAgentClient {
  dispatch(req: SeatDispatchRequest): Promise<SeatDispatchResult>;
  /** targetBaseUrl（add-pool-multinode 2.3）：多节点定向派发按属主 Pod 覆盖基址；缺省用构造基址。 */
  cancel(attemptRef: string, targetBaseUrl?: string): Promise<void>;
}

/** client_cancelled 结果的唯一定义处：cancel 与 signal 两条取消路径共用同一逐字值。 */
export const CLIENT_CANCELLED_RESULT: SeatDispatchResult = Object.freeze({
  ok: false,
  outcome: 'client_cancelled',
  retryable: false,
});

/**
 * 挂起哨兵：脚本项为它（或脚本函数返回它）时，该次 dispatch 不返回结果而是挂起，
 * 直到测试从外部 resolve/reject 或调 cancel。
 */
export const PENDING_DISPATCH = Symbol('seat-agent:pending-dispatch');

/** 脚本项：一个结果、挂起哨兵，或按本次 req 计算二者的函数；dispatch 逐次弹出。 */
export type SeatDispatchScriptEntry =
  | SeatDispatchResult
  | typeof PENDING_DISPATCH
  | ((req: SeatDispatchRequest) => SeatDispatchResult | typeof PENDING_DISPATCH);

/** 构造 FakeSeatAgent 时注入的脚本。 */
export type SeatDispatchScript = readonly SeatDispatchScriptEntry[];

/** 挂起中 dispatch 的外部操控句柄：从测试代码 resolve/reject 它以控制结束时机。 */
export interface PendingDispatch {
  /** 触发挂起的那次 dispatch 请求原对象。 */
  readonly req: SeatDispatchRequest;
  /** 挂起派发的 attemptRef，恒为 req.attemptId（结果返回前调用方唯一持有的引用）。 */
  readonly attemptRef: string;
  /** 从外部以任意结果结束该派发（成功或三种失败 outcome 均可）。 */
  resolve(result: SeatDispatchResult): void;
  /** 以异常结束该派发（超出结果契约，供测派发器对 agent 抛错的兜底路径）。 */
  reject(reason: unknown): void;
}

/** 挂起 dispatch 的内部形态：promise 加上 settle 收尾（移出挂起表、摘除 signal 监听）。 */
interface PendingDispatchInternal extends PendingDispatch {
  readonly promise: Promise<SeatDispatchResult>;
  readonly settle: (finish: () => void) => void;
}

function makePendingDispatch(
  req: SeatDispatchRequest,
  onSettled: (dispatch: PendingDispatchInternal) => void,
): PendingDispatchInternal {
  let resolvePromise!: (result: SeatDispatchResult) => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<SeatDispatchResult>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  let settled = false;
  const removeAbortListener = () => {
    req.signal?.removeEventListener('abort', onAbort);
  };
  const onAbort = () => {
    dispatch.resolve(CLIENT_CANCELLED_RESULT);
  };

  const dispatch: PendingDispatchInternal = {
    req,
    attemptRef: req.attemptId,
    promise,
    resolve(result) {
      dispatch.settle(() => resolvePromise(result));
    },
    reject(reason) {
      dispatch.settle(() => rejectPromise(reason));
    },
    settle(finish) {
      if (settled) return;
      settled = true;
      removeAbortListener();
      onSettled(dispatch);
      finish();
    },
  };

  // 挂监听前补一次 aborted 检查：dispatch 入口的短路检查与本行之间若有调用方提前 abort
  // （如真实 agent 实现在入口检查后有异步间隙），abort 事件已经错过，挂上的监听永不触发，
  // 派发将无限挂起；已 abort 直接以 client_cancelled resolve，不挂监听。
  if (req.signal?.aborted) {
    dispatch.resolve(CLIENT_CANCELLED_RESULT);
    return dispatch;
  }
  req.signal?.addEventListener('abort', onAbort, { once: true });

  return dispatch;
}

/**
 * seat-agent 的 fake 实现：脚本逐次弹出决定每次 dispatch 的结果，挂起模式支持从
 * 外部控制结束时机；dispatchCalls / cancelCalls 记录全部调用供测试断言。
 */
export class FakeSeatAgent implements SeatAgentClient {
  /** 每次 dispatch 收到的 req，按调用顺序追加（含被 signal 短路取消的调用）。 */
  readonly dispatchCalls: SeatDispatchRequest[] = [];

  /** 每次 cancel 的 attemptRef，按调用顺序追加（含 no-op 的 cancel）。 */
  readonly cancelCalls: string[] = [];

  /** 当前仍挂起的 dispatch 句柄；settle（resolve/reject/cancel/signal abort）后移出。 */
  readonly pendingDispatches: PendingDispatch[] = [];

  private readonly script: readonly SeatDispatchScriptEntry[];
  private cursor = 0;

  constructor(script: SeatDispatchScript = []) {
    this.script = [...script];
  }

  dispatch(req: SeatDispatchRequest): Promise<SeatDispatchResult> {
    this.dispatchCalls.push(req);

    // 已 abort 的请求没有上游调用发生：立即取消，不消耗脚本项。
    if (req.signal?.aborted) {
      return Promise.resolve(CLIENT_CANCELLED_RESULT);
    }

    const entry = this.script[this.cursor];
    if (entry === undefined) {
      return Promise.reject(
        new Error(`FakeSeatAgent: 脚本已耗尽（第 ${this.cursor + 1} 次 dispatch 没有脚本项）`),
      );
    }
    this.cursor += 1;

    const outcome = typeof entry === 'function' ? entry(req) : entry;
    if (outcome === PENDING_DISPATCH) {
      const dispatch = makePendingDispatch(req, (pending) => {
        const index = this.pendingDispatches.indexOf(pending);
        if (index >= 0) this.pendingDispatches.splice(index, 1);
      });
      this.pendingDispatches.push(dispatch);
      return dispatch.promise;
    }
    return Promise.resolve(outcome);
  }

  async cancel(attemptRef: string): Promise<void> {
    this.cancelCalls.push(attemptRef);

    // 只对仍挂起的 dispatch 生效；已完成或未知引用是 no-op，不抛错。
    const pending = this.pendingDispatches.find((candidate) => candidate.attemptRef === attemptRef);
    if (pending !== undefined) {
      pending.resolve(CLIENT_CANCELLED_RESULT);
    }
  }
}
