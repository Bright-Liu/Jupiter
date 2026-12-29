import { CLIENT_CANCELLED_RESULT, type RoundContentSink, type SeatAgentClient, type SeatDispatchRequest, type SeatDispatchResult } from './seat-agent.js';

/**
 * seat-agent 的 HTTP 真实客户端（add-seat-dispatch tasks.md 1.2）。
 *
 * 端点映射（seat-agent 既有契约，server.ts 透传 agy-shell OpenAI 兼容接口）：
 * - dispatch → `POST /v1/identities/:identityId/rounds`，体为
 *   `{correlation_id, attempt_id, session_key, model, messages, stream}`。session_key
 *   取粘滞重绑定的原上游会话标识，缺省回落调度侧会话摘要（同一会话恒等，上游据此
 *   派生稳定 ACP 会话；上游自身不回传会话号时粘滞连续性由该确定性派生保证）。
 * - cancel → `POST /v1/rounds/:roundId/cancel`（roundId = attempt_id，seat-agent 口径），
 *   尽力而为：网络失败/404 一律吞掉不抛（对已结束引用是 no-op 的语义）。
 *
 * 内容回程（端口契约 seat-agent.ts）：2xx 响应头到达即 sink.onHeaders（恰一次），随后
 * 字节流逐段 sink.write、自然结束 sink.end；dispatch 在上游字节耗尽后才以 ok:true
 * resolve（回合终态语义与 FakeSeatAgent 一致，DispatchService 的超时竞速/租约/粘滞
 * 时序不变）。非 2xx 不进 sink：读错误文本（截断）后按 upstream_error 分类返回，供
 * FaultHandler 处置与调用方结构化错误。上游会话标识从 `x-agy-session` 响应头读取，
 * 上游未回传为 null（v1 实况：agy-shell 响应头仅含关联字段，粘滞会话连续性靠
 * session_key 确定性派生）。
 *
 * 错误文本截断与脱敏：上游错误体只截断保留（默认 2000 字符）用于分类与日志，绝不
 * 进入调用方响应体；请求 messages 原文不落本类日志（本类不打日志，排障靠
 * correlation_id 在上下游日志间串联）。
 *
 * 取消传播：req.signal abort → AbortController 中断 fetch 与字节流；入口已 abort
 * 直接短路 CLIENT_CANCELLED（与 FakeSeatAgent 同款守卫）。本地超时路径由
 * DispatchService 竞速 + cancel 端点收尾，本类不设独立超时。
 *
 * 连接纪律：不建连接池（undici 全局 agent 承载），不持回合外状态；fetch 实现可注入
 * （单测用 mock fetch 覆盖五类结果，不起真实网络）。
 */

/** 上游错误文本截断上限：够分类器匹配与排障，避免错误体撑爆日志与内存。 */
const UPSTREAM_MESSAGE_MAX_CHARS = 2000;

/** cancel 的本地等待上限：尽力而为的清理动作不该拖住回合收尾路径。 */
const CANCEL_TIMEOUT_MS = 5_000;

/** seat-agent /v1/rounds/:id/cancel 的 404 语义：回合已结束，等价 no-op。 */
function isNotFoundError(status: number): boolean {
  return status === 404;
}

/** 截断文本到上限，超限补省略号标记；非字符串输入原样返回 undefined。 */
function truncateMessage(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text.length > UPSTREAM_MESSAGE_MAX_CHARS
    ? `${text.slice(0, UPSTREAM_MESSAGE_MAX_CHARS)}…[truncated]`
    : text;
}

/** 从 seat-agent 错误响应体提取结构化错误码（{error:{code}} OpenAI 形态），失败为 undefined。 */
function extractErrorCode(bodyText: string | undefined): string | undefined {
  if (bodyText === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed === 'object' && parsed !== null) {
      const error = (parsed as { error?: unknown }).error;
      if (typeof error === 'object' && error !== null) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && code.length > 0) return code;
      }
    }
  } catch {
    // 非 JSON 错误体：按纯文本处理，errorClass 留空。
  }
  return undefined;
}

/**
 * 429 的服务端重置时刻提取（评审修复，防御式可空）：
 * - Retry-After 响应头：秒数（数字）或 HTTP-date；
 * - 错误体 JSON 的 reset_time（epoch 秒/毫秒或 ISO 串）与 retry_after_ms（毫秒）。
 * 任一可解析即返回 epoch 毫秒；全不可解析返回 undefined（调用方走默认兜底推算）。
 */
function extractResetTimeMs(retryAfterHeader: string | null, bodyText: string | undefined): number | undefined {
  if (retryAfterHeader !== null) {
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Date.now() + seconds * 1000;
    }
    const asDate = Date.parse(retryAfterHeader.trim());
    if (!Number.isNaN(asDate)) return asDate;
  }
  if (bodyText === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const source = parsed as Record<string, unknown>;
    const error = typeof source.error === 'object' && source.error !== null ? (source.error as Record<string, unknown>) : source;
    for (const key of ['reset_time', 'resetTime', 'reset_at']) {
      const raw = error[key];
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        // 10^12 以上按毫秒，以下按秒（两形态都防误判）。
        return raw > 1e12 ? raw : raw * 1000;
      }
      if (typeof raw === 'string' && raw.length > 0) {
        const asDate = Date.parse(raw);
        if (!Number.isNaN(asDate)) return asDate;
      }
    }
    const retryAfterMs = error['retry_after_ms'] ?? error['retryAfterMs'];
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      return Date.now() + retryAfterMs;
    }
  } catch {
    // 非 JSON 错误体：无重置时刻可提取。
  }
  return undefined;
}

export interface HttpSeatAgentOptions {
  /** seat-agent 服务基址（如 `http://seat-agent.jupiter.svc:8790`），不带尾斜杠。 */
  baseUrl: string;
  /** 服务间认证 Bearer 令牌（Secret 注入）；绝不写日志、不进错误消息。 */
  token: string;
  /** fetch 实现；缺省全局 fetch，单测注入 mock 覆盖各结果类。 */
  fetchImpl?: typeof fetch;
}

/** 2xx 到达但无 sink 的接线错误：属调用方装配破坏，不被 upstream_error 兜底吞掉，显式上抛。 */
export class SinkRequiredError extends Error {
  constructor() {
    super('HttpSeatAgent dispatch requires a content sink for 2xx upstream responses');
    this.name = 'SinkRequiredError';
  }
}

export class HttpSeatAgent implements SeatAgentClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpSeatAgentOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async dispatch(req: SeatDispatchRequest): Promise<SeatDispatchResult> {
    // 入口已 abort：不发任何网络调用（与 FakeSeatAgent 同款短路守卫）。
    if (req.signal?.aborted) {
      return CLIENT_CANCELLED_RESULT;
    }

    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort(new Error('client cancelled'));
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const upstream = await this.fetchImpl(
        `${req.targetBaseUrl ?? this.baseUrl}/v1/identities/${encodeURIComponent(req.identityId)}/rounds`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({
            correlation_id: req.correlationId,
            attempt_id: req.attemptId,
            // 粘滞续会话用原上游会话号；新会话回落调度侧摘要（确定性派生，见类头注释）。
            session_key: req.upstreamSessionId ?? req.sessionKey,
            model: req.model,
            messages: req.messages,
            ...(req.stream !== undefined ? { stream: req.stream } : {}),
            // tasks 3.4（additive）：仅 Anthropic messages 流式注入；chat 不传，body 不变。
            ...(req.streamOptions !== undefined
              ? { stream_options: { include_usage: req.streamOptions.includeUsage === true } }
              : {}),
          }),
          signal: controller.signal,
        }
      );

      if (!upstream.ok) {
        const rawText = await upstream.text().catch(() => undefined);
        const message = truncateMessage(rawText);
        // 429 的服务端重置时刻（评审修复）：缺省走各处置分支默认兜底推算。
        const resetTimeMs =
          upstream.status === 429
            ? extractResetTimeMs(upstream.headers.get('retry-after'), rawText)
            : undefined;
        return {
          ok: false,
          outcome: 'upstream_error',
          errorClass: extractErrorCode(rawText),
          httpStatus: upstream.status,
          ...(message !== undefined ? { message } : {}),
          // 429 与 5xx 视为暂态（重试有意义）；4xx 配置/输入类问题不可重试。
          retryable: upstream.status === 429 || upstream.status >= 500,
          ...(resetTimeMs !== undefined ? { upstreamResetTimeMs: resetTimeMs } : {}),
        };
      }

      const sink = req.sink;
      const upstreamSessionId = upstream.headers.get('x-agy-session');
      const contentType = upstream.headers.get('content-type');
      // 响应头出口：调用方此刻写回程响应头。sink 缺省属调用方接线错误（真实客户端的
      // 2xx 必须有内容出口），显式抛错暴露，不做静默吞内容降级。
      if (sink === undefined) {
        await upstream.body?.cancel();
        throw new SinkRequiredError();
      }
      sink.onHeaders({
        status: upstream.status,
        contentType,
        upstreamSessionId: upstreamSessionId ?? null,
      });

      const body = upstream.body;
      if (body !== null && body !== undefined) {
        for await (const chunk of body) {
          // 回合中客户端断开：signal abort 已触发 controller，下一轮迭代抛 AbortError，
          // 落到下方 client_cancelled 分支；写往已断开的 sink 由调用方侧自防护。
          sink.write(chunk as Uint8Array);
        }
      }
      sink.end();
      return {
        ok: true,
        attemptRef: req.attemptId,
        upstreamSessionId: upstreamSessionId ?? null,
      };
    } catch (error) {
      // 客户端取消（signal abort → controller.abort）：端口契约的 client_cancelled 终态。
      if (req.signal?.aborted) {
        return CLIENT_CANCELLED_RESULT;
      }
      // 接线错误（2xx 无 sink）不进 upstream_error 兜底：显式上抛让装配破坏立即可见。
      if (error instanceof SinkRequiredError) {
        throw error;
      }
      // 其余异常（连接拒绝、字节流中断等）按 upstream_error 兜底，错误文本截断留痕。
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        outcome: 'upstream_error',
        errorClass: 'seat_agent_unreachable',
        ...(detail !== '' ? { message: truncateMessage(detail) } : {}),
        retryable: true,
      };
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** 尽力而为的取消：网络失败与已结束引用（404）一律吞掉，不向调用方抛错。 */
  async cancel(attemptRef: string, targetBaseUrl?: string): Promise<void> {
    try {
      await this.fetchImpl(`${targetBaseUrl ?? this.baseUrl}/v1/rounds/${encodeURIComponent(attemptRef)}/cancel`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
      });
    } catch {
      // no-op：cancel 是尽力清理（类头注释），失败不影响回合收尾。
    }
  }
}

/** 供排障与测试断言：从响应头提取的上游会话标识键名（与 agy 侧约定一致）。 */
export const UPSTREAM_SESSION_HEADER = 'x-agy-session';

// 类型面收口：RoundContentSink 在本文件的唯一用途是 dispatch 的 sink 形参（re-export 供路由层引用）。
export type { RoundContentSink };
