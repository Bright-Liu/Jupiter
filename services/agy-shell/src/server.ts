/**
 * HTTP server exposing the vendored ACP pool as an OpenAI-compatible service.
 * Routes: GET /healthz, GET /v1/models, POST /v1/chat/completions,
 * POST /internal/rounds/:roundId/cancel（Task 3）。
 *
 * 回合生命周期（tasks.md 1.3）：每个 chat 请求登记为一个回合（roundId = attempt-id 头
 * 或生成的 `att_<uuid>`），关联 ID 头经 contracts schema 校验（非法 400）；超时 / 显式取消 /
 * 客户端断开 / 上游断流统一收敛到 finishRound 的 end 事件（server.roundEvents 供测试与
 * Task 6 LedgerSink 注入）。流式响应首帧（role 帧）缓冲不冲刷，内容帧到来才提交 200，
 * 让内容到达前的超时 / 取消 / 断流仍能以真实状态码（504/502）收尾。
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { attemptIdSchema, correlationIdSchema } from '@jupiter/contracts';
import { AgyModelCatalog } from './vendor/catalog.js';
import { LoopbackMcpBridge } from './vendor/mcp-bridge.js';
import { AgyWorkerPool } from './vendor/worker-pool.js';
import { ChannelBreaker, BreakerError, classifyUpstreamRejection } from './breaker.js';
import { mapUpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import {
  RoundRegistry,
  type RoundEndEvent,
  type RoundEventListener,
  type RegisteredRound,
} from './round-registry.js';
import { normalizeUsage, type NormalizedUsage } from './usage.js';
import type { ShellConfig } from './shell-config.js';
import {
  buildGenerateOptions,
  collectTurn,
  deriveSessionKey,
  streamTurnAsSse,
  buildAssistantMessage,
  type ChatCompletionRequest,
  type SessionStore,
  type TurnResult,
} from './openai-translate.js';

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface ShellServer {
  port: number;
  close(): Promise<void>;
  breaker: ChannelBreaker;
  usageLedger: Array<{ at: number; sessionKey: string; usage: Record<string, number> | undefined }>;
  /** 在途回合注册表（/healthz 观测面与运维诊断消费）。 */
  rounds: RoundRegistry;
  /** 回合事件监听器数组：库式使用方（测试、Task 6 LedgerSink）push 注册。 */
  roundEvents: RoundEventListener[];
}

/** 关联头校验结果：absent=未携带（服务端生成）；invalid=携带但非法（含多值头）→ 400。 */
type CorrelationHeaderCheck = { state: 'absent' | 'invalid' } | { state: 'valid'; value: string };

function validateCorrelationHeader(
  raw: string | string[] | undefined,
  schema: { safeParse(value: string): { success: boolean } },
): CorrelationHeaderCheck {
  if (raw === undefined) return { state: 'absent' };
  if (typeof raw !== 'string' || !schema.safeParse(raw).success) return { state: 'invalid' };
  return { state: 'valid', value: raw };
}

/** 解析 SSE data 帧体；非 JSON 帧返回 undefined。 */
function parseSseData(sse: string): Record<string, unknown> | undefined {
  if (!sse.startsWith('data: ') || sse === 'data: [DONE]\n\n') return undefined;
  try {
    const parsed = JSON.parse(sse.slice('data: '.length)) as unknown;
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export async function startShellServer(cfg: ShellConfig): Promise<ShellServer> {
  const log = createLogger();
  const catalog = new AgyModelCatalog({
    cacheDir: undefined,
    getMaxContextWindow: () => cfg.agy.maxContextWindow,
  });
  const mcpBridge = new LoopbackMcpBridge();
  const pool = new AgyWorkerPool({
    getConfig: () => cfg.agy,
    mcpBridge,
    catalog,
  });
  const breaker = new ChannelBreaker(cfg.breaker);
  const sessions: SessionStore = new Map();
  const usageLedger: ShellServer['usageLedger'] = [];
  const registry = new RoundRegistry();
  const roundEvents: RoundEventListener[] = [];

  const openAiError = (res: http.ServerResponse, status: number, code: string, message: string): void => {
    const body = JSON.stringify({ error: { message, type: status < 500 ? 'invalid_request_error' : 'service_error', code } });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };

  const handleChat = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    // 关联 ID 头校验（contracts 契约）：给了但非法（含多值头）→ 400；未给 → 服务端生成。
    const correlationCheck = validateCorrelationHeader(req.headers['x-jupiter-correlation-id'], correlationIdSchema);
    if (correlationCheck.state === 'invalid') {
      openAiError(res, 400, 'invalid_request', 'x-jupiter-correlation-id header is invalid');
      return;
    }
    const attemptCheck = validateCorrelationHeader(req.headers['x-jupiter-attempt-id'], attemptIdSchema);
    if (attemptCheck.state === 'invalid') {
      openAiError(res, 400, 'invalid_request', 'x-jupiter-attempt-id header is invalid');
      return;
    }
    const correlationId = correlationCheck.state === 'valid' ? correlationCheck.value : `req_${randomUUID()}`;
    const attemptId = attemptCheck.state === 'valid' ? attemptCheck.value : `att_${randomUUID()}`;
    const roundId = attemptId;
    const roundHeaders = {
      'x-jupiter-correlation-id': correlationId,
      'x-jupiter-attempt-id': attemptId,
      'x-jupiter-round-id': roundId,
    };

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).byteLength;
      if (size > MAX_BODY_BYTES) {
        openAiError(res, 413, 'request_too_large', `request body exceeds ${MAX_BODY_BYTES} bytes`);
        return;
      }
      chunks.push(c as Buffer);
    }
    let parsed: ChatCompletionRequest;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatCompletionRequest;
    } catch {
      openAiError(res, 400, 'invalid_json', 'request body is not valid JSON');
      return;
    }
    if (!parsed || typeof parsed.model !== 'string' || !Array.isArray(parsed.messages)) {
      openAiError(res, 400, 'invalid_request', 'model and messages are required');
      return;
    }

    try {
      breaker.check();
    } catch (err) {
      const be = err as BreakerError;
      openAiError(res, 503, be.kind, be.message);
      return;
    }

    // 回合登记：abort 控制器 + 超时定时器 + 断开挂钩。此后的所有终止路径统一 finishRound。
    const abort = new AbortController();
    const round: RegisteredRound = registry.register({ roundId, correlationId, attemptId, abort });
    // 台账归一用量（Task 5）：成功路径在 finishRound 前填充；声明在 close 挂钩之前，
    // 防止请求体读取阶段断开触发 finishRound 时撞暂态死区。
    let turnUsage: NormalizedUsage | undefined;
    res.on('error', () => {
      // 客户端断开后的底层 socket 错误：回合终止路径已覆盖，无需上抛。
    });
    res.on('close', () => {
      if (res.writableEnded) return;
      round.reason = 'client_disconnected';
      abort.abort(new Error('client disconnected'));
      finishRound();
    });

    let timeoutTimer: NodeJS.Timeout | undefined;
    if (cfg.roundTimeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        round.reason = 'timeout';
        abort.abort(new Error(`round timed out after ${cfg.roundTimeoutMs}ms`));
      }, cfg.roundTimeoutMs);
      timeoutTimer.unref?.();
    }
    const clearRoundTimeout = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };

    /** 回合终态收敛：清定时器 + 幂等发 end 事件（每回合恰好一次）。 */
    const finishRound = (): void => {
      clearRoundTimeout();
      if (!registry.finish(roundId)) return;
      const event: RoundEndEvent = {
        kind: 'end',
        correlationId: round.correlationId,
        attemptId: round.attemptId,
        reason: round.reason ?? 'completed',
        totalMs: Date.now() - round.startedAt,
        ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
      };
      for (const listener of roundEvents) {
        try {
          listener(event);
        } catch {
          // 监听器异常不拖垮回合收尾。
        }
      }
      // 用量摘要进日志：成功带台账六字段，成功但缺用量带原因；键均为用量计数约定，
      // 不属脱敏范围，也不含 usage_update 水位字段（used/size）。
      log.info('round_end', {
        round_id: roundId,
        reason: event.reason,
        total_ms: event.totalMs,
        ...(turnUsage?.normalized !== undefined
          ? { usage: turnUsage.normalized }
          : turnUsage !== undefined
            ? { usage_missing: turnUsage.reason ?? 'unknown' }
            : {}),
      });
    };

    const sessionKey = deriveSessionKey(parsed, req.headers['x-agy-session'] as string | undefined);
    const options = buildGenerateOptions(parsed, sessionKey, sessions, abort.signal);
    const result: TurnResult = { assistantBlocks: [] };

    /** 回合失败响应：本地终止决策（超时/取消）优先，其余按 mapUpstreamError 分类映射；
     *  未分类（other，含断流传输崩溃）保持 POC 断流语义 502 upstream_error。 */
    const respondTurnError = (err: unknown): void => {
      const message = err instanceof Error ? err.message : String(err);
      if (!abort.signal.aborted && result.finishKind === undefined && result.errorCode === undefined) {
        breaker.recordRejection(message);
      }
      let status = 502;
      let code = 'upstream_error';
      let text = message;
      if (round.reason === 'timeout') {
        status = 504;
        code = 'round_timeout';
        text = `round timed out after ${cfg.roundTimeoutMs}ms`;
      } else if (round.reason !== 'cancelled' && round.reason !== 'client_disconnected') {
        const mapped = mapUpstreamError(err);
        if (mapped.upstreamClass !== 'other') {
          status = mapped.httpStatus;
          code = mapped.code;
        }
      }
      if (res.destroyed) return;
      if (!res.headersSent) {
        for (const [name, value] of Object.entries(roundHeaders)) res.setHeader(name, value);
        openAiError(res, status, code, text);
        return;
      }
      // 流式已冲刷内容：以 upstream_error 错误帧收尾（OpenAI 兼容 SSE 终止形态）。
      try {
        res.write(`data: ${JSON.stringify({ error: { message: text, type: 'upstream_error', code } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } catch {
        // 连接已断，无可写目标。
      }
    };

    try {
      if (parsed.stream === true) {
        // 流式：首帧（streamTurnAsSse 恒先产出 role 帧）与错误类帧缓冲，不提交 200；
        // 首个内容帧到来才 writeHead，保留错误终止时改写真实状态码的能力。
        let headSent = false;
        let sawRoleFrame = false;
        let bufferedRoleFrame: string | undefined;
        const openStreamHead = (): void => {
          if (headSent) return;
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            ...roundHeaders,
          });
          headSent = true;
          if (bufferedRoleFrame !== undefined) {
            res.write(bufferedRoleFrame);
            bufferedRoleFrame = undefined;
          }
        };
        for await (const sse of streamTurnAsSse(pool, options, parsed, result)) {
          if (!headSent) {
            if (!sawRoleFrame) {
              sawRoleFrame = true;
              bufferedRoleFrame = sse;
              continue;
            }
            if (parseSseData(sse)?.error !== undefined || sse === 'data: [DONE]\n\n') continue;
          }
          openStreamHead();
          res.write(sse);
        }
        if (result.errorCode !== undefined) {
          // 上游断流（pool 结束无 finish 帧）：错误帧场景收敛到统一失败路径。
          round.reason ??= 'upstream_error';
          finishRound();
          respondTurnError(new Error(result.errorMessage ?? result.errorCode));
          return;
        }
        if (!res.headersSent) {
          // 无任何内容帧即正常结束（理论分支）：按流式空回复提交 200。
          openStreamHead();
        }
        // 成功回合入账（Task 5）：按回合原始用量归一台账口径；上游缺 usage 时得到
        // status:'missing' 标记与原因，不填零冒充计量。
        turnUsage = normalizeUsage(result.rawUsage, { quotatype: cfg.quotatype });
        result.normalizedUsage = turnUsage;
        res.end();
        finishRound();
      } else {
        await collectTurn(pool, options, result);
        if (result.errorCode !== undefined) {
          round.reason ??= 'upstream_error';
          finishRound();
          respondTurnError(new Error(result.errorMessage ?? result.errorCode));
          return;
        }
        // 成功回合入账（Task 5）：与流式路径同口径，归一结果进 end 事件与日志；
        // 对外 completion 的 usage 保持 OpenAI 展示口径不变。
        turnUsage = normalizeUsage(result.rawUsage, { quotatype: cfg.quotatype });
        result.normalizedUsage = turnUsage;
        const completion = {
          id: `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: parsed.model,
          choices: [
            {
              index: 0,
              message: buildAssistantMessage(result.assistantBlocks),
              finish_reason: result.finishKind ?? 'stop',
            },
          ],
          ...(result.usage ? { usage: result.usage } : {}),
        };
        for (const [name, value] of Object.entries(roundHeaders)) res.setHeader(name, value);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(completion));
        finishRound();
      }
    } catch (err) {
      // 本地终止（超时/取消/断开）已写 round.reason；其余异常一律归为上游错误。
      round.reason ??= 'upstream_error';
      finishRound();
      respondTurnError(err);
      return;
    }

    // Bookkeeping after a settled turn (success path only).
    if (result.replayState !== undefined) {
      const entry = sessions.get(sessionKey) ?? {};
      entry.replayState = result.replayState;
      sessions.set(sessionKey, entry);
    }
    usageLedger.push({ at: Date.now(), sessionKey, usage: result.usage as Record<string, number> | undefined });
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/healthz') {
        const body = JSON.stringify({ ok: true, breaker: breaker.snapshot(), turns: usageLedger.length });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }
      // Task 3 显式取消：internal 路由无 Bearer 之外的额外校验，暴露面由 127.0.0.1 监听收口。
      const cancelMatch = /^\/internal\/rounds\/([^/]+)\/cancel$/.exec(url.pathname);
      if (cancelMatch !== null && req.method === 'POST') {
        const targetRoundId = cancelMatch[1] ?? '';
        const target = registry.get(decodeURIComponent(targetRoundId));
        if (target === undefined) {
          openAiError(res, 404, 'not_found', `no in-flight round ${targetRoundId}`);
          return;
        }
        target.reason = 'cancelled';
        target.abort.abort(new Error('turn cancelled by client request'));
        const body = JSON.stringify({ cancelled: true });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }
      if (cfg.authToken !== undefined) {
        const auth = req.headers.authorization ?? '';
        if (auth !== `Bearer ${cfg.authToken}`) {
          openAiError(res, 401, 'invalid_token', 'missing or invalid Authorization bearer token');
          return;
        }
      }
      if (url.pathname === '/v1/models' && req.method === 'GET') {
        try {
          await pool.ensureCatalogLoaded();
        } catch (err) {
          openAiError(res, 502, 'catalog_unavailable', err instanceof Error ? err.message : String(err));
          return;
        }
        const snapshot = catalog.snapshot;
        const models = (snapshot?.entries ?? []).map((e) => ({
          object: 'model',
          id: e.id,
          name: e.name,
          context_window: e.contextWindow,
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: models }));
        return;
      }
      if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
        await handleChat(req, res);
        return;
      }
      openAiError(res, 404, 'not_found', `no route for ${req.method} ${url.pathname}`);
    })().catch((err) => {
      if (!res.headersSent) {
        openAiError(res, 500, 'internal_error', err instanceof Error ? err.message : String(err));
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, '127.0.0.1', () => resolve());
  });

  return {
    port: (server.address() as AddressInfo).port,
    breaker,
    usageLedger,
    rounds: registry,
    roundEvents,
    close: async () => {
      server.close();
      await pool.dispose();
      await mcpBridge.close();
    },
  };
}

export { classifyUpstreamRejection };
