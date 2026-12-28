/**
 * HTTP server exposing the vendored ACP pool as an OpenAI-compatible service.
 * Routes: GET /healthz, GET /v1/models, POST /v1/chat/completions,
 * POST /internal/rounds/:roundId/cancel（Task 3）, GET /internal/metrics（Task 6）。
 *
 * 回合生命周期（tasks.md 1.3）：每个 chat 请求登记为一个回合（roundId = attempt-id 头
 * 或生成的 `att_<uuid>`），关联 ID 头经 contracts schema 校验（非法 400）；超时 / 显式取消 /
 * 客户端断开 / 上游断流统一收敛到 finishRound 的 end 事件（server.roundEvents 供测试与
 * Task 6 LedgerSink 注入）。流式响应首帧（role 帧）缓冲不冲刷，内容帧到来才提交 200，
 * 让内容到达前的超时 / 取消 / 断流仍能以真实状态码（504/502）收尾。
 *
 * 观测面（tasks.md 2.3 / Task 6）：回合登记发 start、终态收敛发 end 事件给 server.sinks
 * （默认日志 sink persisted:false，测试可再注入内存 sink）；运行指标在 finishRound 与
 * cancel 路由计数/观测，GET /internal/metrics 输出快照；/healthz 携带身份、在途回合数、
 * 最近活动时刻、用量缺失计数与台账未落库标记；harden-agy-runtime #18 起 ok 反映熔断
 * （HTTP 恒 200），#20 起图像输入仅接受白名单 data URI（其余 400 image_input_unsupported），
 * #22 起挂起工具回合有独立 TTL，#24 起轨迹库按保留期清理。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { attemptIdSchema, correlationIdSchema } from '@jupiter/contracts';
import { LedgerEventWriter } from '@jupiter/ledger-client';
import { AgyModelCatalog } from './vendor/catalog.js';
import { LoopbackMcpBridge } from './vendor/mcp-bridge.js';
import { AgyWorkerPool } from './vendor/worker-pool.js';
import { ChannelBreaker, BreakerError, classifyUpstreamRejection } from './breaker.js';
import { mapUpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import {
  createHttpSink,
  createLogSink,
  type AgyRuntimeEvent,
  type LedgerSink,
} from './ledger-sink.js';
import { createMetrics, type Metrics } from './metrics.js';
import {
  createLedgerWriterMetricsSync,
  type LedgerWriterMetricsSource,
} from './ledger-writer-metrics.js';
import {
  RoundRegistry,
  type RoundEndEvent,
  type RoundEndReason,
  type RoundEventListener,
  type RegisteredRound,
} from './round-registry.js';
import { normalizeUsage, type NormalizedUsage } from './usage.js';
import type { ShellConfig } from './shell-config.js';
import { cleanupExpiredTrajectoryFiles } from './vendor/trajectory-retention.js';
import type { ImageBytesLoader } from './vendor/session-sync.js';
import {
  buildGenerateOptions,
  collectTurn,
  deriveSessionKey,
  streamTurnAsSse,
  buildAssistantMessage,
  validateImageInputs,
  buildRequestModalityCounts,
  type ChatCompletionRequest,
  type ImageByteStore,
  type SessionStore,
  type TurnResult,
} from './openai-translate.js';
import { rewriteRemoteImagesInline } from './image-fetch.js';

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
  /** 运行指标（Task 6）：/internal/metrics 输出快照，测试直接读计数。 */
  metrics: Metrics;
  /** 台账 sink 数组（Task 6）：默认含日志 sink（persisted:false），使用方可 push 注入。 */
  sinks: LedgerSink[];
  /** 台账 HTTP writer（tasks 2.5）：LEDGER_ENABLED 且 LEDGER_URL 已配置时非 null；close 时有界排空。 */
  ledgerWriter: LedgerEventWriter | null;
  /**
   * /internal/metrics 渲染前的 writer 计数同步闭包（tasks 2.6）；
   * writer 未装配（降级路径）时为 null，快照不含 writer 指标。
   */
  syncLedgerWriterMetrics: (() => void) | null;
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

/**
 * 台账 errorClass 口径（Task 6 审查裁决 3）：成功回合为 null；超时取本地码 round_timeout；
 * 取消与客户端断开是本地终止（与 respondTurnError 的本地优先分支一致），取终止名而非
 * 上游分类；其余失败与 HTTP 错误映射同口径，取 mapUpstreamError().upstreamClass
 * （rate_limit/tos_violation/auth/other，本地熔断为 identity_cooldown/channel_frozen）。
 */
function ledgerErrorClass(reason: RoundEndReason, err?: unknown): string | null {
  if (reason === 'completed') return null;
  if (reason === 'timeout') return 'round_timeout';
  if (reason === 'cancelled') return 'cancelled';
  if (reason === 'client_disconnected') return 'client_disconnected';
  return mapUpstreamError(err ?? new Error('upstream error')).upstreamClass;
}

export async function startShellServer(cfg: ShellConfig): Promise<ShellServer> {
  const log = createLogger();
  // #17 模型目录缓存身份隔离：identityRoot 存在时派生每身份缓存目录
  // `<identityRoot>/cache/model-catalog/`，消除同 Pod 多身份共享 ~/.dsh/cache 串目录
  // （design D5：不用 checkAgyStateDirectory——其落盘路径与 --gemini-dir 的真实关系
  // 未经真机验证）。目录创建失败只降级（catalog 写缓存本就是尽力而为），服务照常启动。
  let catalogCacheDir: string | undefined;
  if (cfg.identityRoot !== undefined) {
    catalogCacheDir = path.join(cfg.identityRoot, 'cache', 'model-catalog');
    try {
      fs.mkdirSync(catalogCacheDir, { recursive: true });
    } catch (err) {
      log.warn('model_catalog_cache_dir_unavailable', {
        dir: catalogCacheDir,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const catalog = new AgyModelCatalog({
    ...(catalogCacheDir !== undefined ? { cacheDir: catalogCacheDir } : {}),
    getMaxContextWindow: () => cfg.agy.maxContextWindow,
  });
  const mcpBridge = new LoopbackMcpBridge();
  // #20 图像字节装载：openai-translate 合成的附件引用按 attachmentId 解析 base64；
  // #22 TTL 到期回调接线为 MCP 超时指标 +1。
  const imageBytesById: ImageByteStore = new Map();
  const loadImage: ImageBytesLoader = async (ref) => imageBytesById.get(ref.attachmentId);
  const pool = new AgyWorkerPool({
    getConfig: () => cfg.agy,
    mcpBridge,
    catalog,
    loadImage,
    onToolPendingTimeout: () => {
      metrics.counter('jupiter_agy_mcp_timeouts_total');
    },
  });
  const breaker = new ChannelBreaker(cfg.breaker);
  const sessions: SessionStore = new Map();
  const usageLedger: ShellServer['usageLedger'] = [];
  const registry = new RoundRegistry();
  const roundEvents: RoundEventListener[] = [];
  // Task 6 观测面：默认日志 sink（persisted:false）+ 进程内指标；测试可再 push 内存 sink。
  const metrics = createMetrics();
  const sinks: LedgerSink[] = [createLogSink(log)];
  // 台账 HTTP 上报（tasks 2.5 / design.md D7）：enabled 且 URL 已配置时在日志 sink
  // 之后追加 HTTP sink（fan-out：日志 sink 保留为降级与本地排查面）。URL 缺省或
  // LEDGER_ENABLED=false 时不建 writer、不加 sink，服务照常启动（降级路径）。
  // writer 回调只输出脱敏事实（kind/字段路径/错误摘要），令牌与事件内容不入日志。
  const ledgerCallContext = { callerId: cfg.callerId, scope: cfg.scope, pod: cfg.pod, slot: cfg.slot };
  const ledgerWriter =
    cfg.ledger.enabled && cfg.ledger.url !== null
      ? new LedgerEventWriter({
          endpoint: cfg.ledger.url,
          ...(cfg.ledger.token !== null ? { token: cfg.ledger.token } : {}),
          enabled: true,
          onError: (error) => {
            log.warn('ledger_writer_error', {
              reason: error instanceof Error ? error.message : String(error),
            });
          },
          onDeadLetter: (info) => {
            log.warn('ledger_dead_letter', { kind: info.kind, field_paths: info.field_paths });
          },
          onDropped: (kind) => {
            log.warn('ledger_event_dropped', { kind });
          },
        })
      : null;
  if (ledgerWriter !== null) {
    sinks.push(createHttpSink(ledgerWriter, ledgerCallContext));
  }
  // writer 指标同步（tasks 2.6）：/internal/metrics 渲染前把队列/丢弃/死信/
  // 发送/关停计数差值映射进进程内快照（writer 未装配时为 null，快照不含这些名）。
  const syncLedgerWriterMetrics: (() => void) | null =
    ledgerWriter !== null
      ? createLedgerWriterMetricsSync(metrics, ledgerWriter as LedgerWriterMetricsSource)
      : null;
  // 台账身份维度：生产配置必给；直构 ShellConfig 的测试路径回退占位（非空串即可）。
  const identityId = cfg.identityId ?? 'unknown';
  // 最近回合完成时刻（ISO），/healthz last_activity_at 消费；无回合完成为 null。
  let lastActivityAt: string | null = null;

  const openAiError = (res: http.ServerResponse, status: number, code: string, message: string): void => {
    const body = JSON.stringify({ error: { message, type: status < 500 ? 'invalid_request_error' : 'service_error', code } });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  };

  const handleChat = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    // 台账 received_at：请求到达时刻（body 解析与熔断检查之前），Task 6 start/end 事件共用。
    const receivedAtIso = new Date().toISOString();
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

    // 图像输入校验与门控（harden #20 + add-multimodal-image-input tasks 2.2/2.5）：
    // ①总开关关→一律 400；②三级限制（数量/单图/总量）；③含图且模型不在视觉白名单
    // → 400（reason model_vision_unsupported），不创建 ACP 回合。均先于 breaker.check，
    // 保证请求形态类拒绝不消耗熔断窗口。
    if (!cfg.image.inputEnabled) {
      const hasImage = parsed.messages.some(
        (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'),
      );
      if (hasImage) {
        openAiError(res, 400, 'image_input_unsupported', 'image part #1: image input is disabled on this deployment');
        return;
      }
    }
    const imageError = validateImageInputs(parsed, {
      maxCount: cfg.image.maxCount,
      maxBytes: cfg.image.maxBytes,
      totalMaxEncodedBytes: cfg.image.totalMaxEncodedBytes,
    });
    if (imageError !== null) {
      openAiError(res, 400, 'image_input_unsupported', imageError.message);
      return;
    }
    if (cfg.image.visionModels.length > 0) {
      const hasImage = parsed.messages.some(
        (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'),
      );
      if (hasImage && !cfg.image.visionModels.includes(parsed.model)) {
        openAiError(
          res,
          400,
          'image_input_unsupported',
          `image part #1: model_vision_unsupported (model is not in the vision allowlist)`,
        );
        return;
      }
    }
    // allowlist-proxy 激活接线（tasks 2.4/D4 步骤 6）：远端模式抓取成功即原位改写为
    // data URI，让下方 sync 校验与翻译只有一种图像来源；抓取失败按 400 稳定 reason
    // 拒绝。deny（缺省）与 passthrough（待探针）下不改写——远端 URL 由校验拒绝。
    if (cfg.image.remoteUrlMode === 'allowlist-proxy') {
      const rewrite = await rewriteRemoteImagesInline(parsed.messages, {
        maxBytes: cfg.image.maxBytes,
        connectTimeoutMs: cfg.image.fetchConnectTimeoutMs,
        totalTimeoutMs: cfg.image.fetchTotalTimeoutMs,
        maxRedirectHops: cfg.image.fetchMaxRedirectHops,
        allowedHosts: cfg.image.remoteAllowedHosts,
      });
      if (!rewrite.ok) {
        openAiError(
          res,
          400,
          'image_input_unsupported',
          `image part #${rewrite.index + 1}: remote image fetch failed (${rewrite.reason})`,
        );
        return;
      }
    }
    // modality_counts（tasks 2.6）：校验全过后按请求构造一次，end 事件与指标共用。
    // 台账只吃聚合桶（契约 ModalityCounts），perImage 仅供指标逐张计数。
    const stats = buildRequestModalityCounts(parsed);
    const requestModalityCounts =
      stats === undefined ? undefined : { images: stats.images, image_format_buckets: stats.image_format_buckets, image_size_buckets: stats.image_size_buckets };

    try {
      breaker.check();
    } catch (err) {
      const be = err as BreakerError;
      openAiError(res, 503, be.kind, be.message);
      return;
    }

    // 会话键在登记前派生：start 台账事件需要 sessionKey（与 buildGenerateOptions 同源）。
    const sessionKey = deriveSessionKey(parsed, req.headers['x-agy-session'] as string | undefined);

    // 回合登记：abort 控制器 + 超时定时器 + 断开挂钩。此后的所有终止路径统一 finishRound。
    const abort = new AbortController();
    const round: RegisteredRound = registry.register({ roundId, correlationId, attemptId, abort });

    // Task 6 台账 start 事件：finishedAt 占位与 startedAt 同值（终态时刻以 end 事件为准）；
    // usageSource 只在 end 事件上语义生效，start 事件无 usage，占位 'final'。
    const ledgerStart: AgyRuntimeEvent = {
      kind: 'start',
      channel: 'channel2',
      correlationId: round.correlationId,
      attemptId: round.attemptId,
      identityId,
      model: parsed.model,
      sessionKey,
      receivedAt: receivedAtIso,
      startedAt: new Date(round.startedAt).toISOString(),
      finishedAt: new Date(round.startedAt).toISOString(),
      usageSource: 'final',
    };
    for (const sink of sinks) {
      try {
        sink.write(ledgerStart);
      } catch {
        // sink 异常不拖垮回合登记。
      }
    }

    // 台账归一用量（Task 5）：成功路径在 finishRound 前填充；声明在 close 挂钩之前，
    // 防止请求体读取阶段断开触发 finishRound 时撞暂态死区。
    let turnUsage: NormalizedUsage | undefined;
    // 首个内容分片时刻（毫秒，流式路径记录；非流式与未出内容即失败的回合为 null）。
    let firstChunkMs: number | null = null;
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

    /**
     * 回合终态收敛：清定时器 + 幂等发 end 事件（每回合恰好一次）。
     * err：上游失败路径传入原始错误，供台账 errorClass 与 respondTurnError 同源映射。
     */
    const finishRound = (err?: unknown): void => {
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
      // Task 6 观测：请求耗时直方图（caller/channel 维度）与用量缺失计数。
      metrics.observe('jupiter_request_duration_ms', { caller_id: cfg.callerId, channel: 'channel2' }, event.totalMs);
      let usageMissingReason: string | undefined;
      if (turnUsage?.status === 'missing') {
        usageMissingReason = turnUsage.reason ?? 'unknown';
        metrics.counter('jupiter_agy_usage_missing_total');
      }
      // 多模态逐张计数（add-multimodal-image-input tasks 2.6，design D7）：
      // label 全部来自有界枚举（channel/format/size_bucket/result/reason），
      // 拒绝路径的计数由校验分支自行以 result=rejected + reason 记录。
      if (stats !== undefined) {
        for (const image of stats.perImage) {
          metrics.counter('jupiter_multimodal_images_total', {
            channel: 'channel2',
            format: image.format,
            size_bucket: image.sizeBucket,
            result: 'accepted',
            reason: 'none',
          });
        }
      }
      // Task 6 台账 end 事件：usage 原样传（含 raw），sink 写入边界统一剥离；
      // usageSource 按 OpenAI finish 形态判定——tool_calls 收尾（ACP 挂起）为 vendor
      // 中间步估算，标 'intermediate'，stop/length/error 终局标 'final'（审查裁决 2）。
      const finishedAtIso = new Date().toISOString();
      lastActivityAt = finishedAtIso;
      const ledgerEnd: AgyRuntimeEvent = {
        kind: 'end',
        channel: 'channel2',
        correlationId: round.correlationId,
        attemptId: round.attemptId,
        identityId,
        model: parsed.model,
        sessionKey,
        status: event.reason === 'completed' ? 'success' : 'failed',
        errorClass: ledgerErrorClass(event.reason, err),
        firstChunkMs,
        totalMs: event.totalMs,
        ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
        ...(requestModalityCounts !== undefined ? { modalityCounts: requestModalityCounts } : {}),
        receivedAt: receivedAtIso,
        startedAt: new Date(round.startedAt).toISOString(),
        finishedAt: finishedAtIso,
        ...(usageMissingReason !== undefined ? { usageMissingReason } : {}),
        usageSource: result.finishKind === 'tool_calls' ? 'intermediate' : 'final',
      };
      for (const sink of sinks) {
        try {
          sink.write(ledgerEnd);
        } catch {
          // sink 异常不拖垮回合收尾。
        }
      }
      // 用量摘要进日志：成功带台账六字段，成功但缺用量带原因；键均为用量计数约定，
      // 不属脱敏范围，也不含 usage_update 水位字段（used/size）。
      log.info('round_end', {
        correlation_id: round.correlationId,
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

    const options = buildGenerateOptions(parsed, sessionKey, sessions, abort.signal, imageBytesById);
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
          if (firstChunkMs === null) firstChunkMs = Date.now() - round.startedAt;
          res.write(sse);
        }
        if (result.errorCode !== undefined) {
          // 上游断流（pool 结束无 finish 帧）：错误帧场景收敛到统一失败路径。
          round.reason ??= 'upstream_error';
          const upstreamErr = new Error(result.errorMessage ?? result.errorCode);
          finishRound(upstreamErr);
          respondTurnError(upstreamErr);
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
          const upstreamErr = new Error(result.errorMessage ?? result.errorCode);
          finishRound(upstreamErr);
          respondTurnError(upstreamErr);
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
      finishRound(err);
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
        // Task 6 观测面 + harden-agy-runtime #18：ok 反映熔断状态（冻结或冷却未到期为
        // false），HTTP 恒 200——熔断是单身份上游能力问题，不是进程死亡，不得让 k8s
        // 摘流/重启误伤其余身份（design D1）。seat-agent 周期消费 ok/degraded_reason；
        // 旧版 seat-agent 不读这些字段，行为不变（ShellHealth.ok 本就可选）。
        const usageMissingTotal = metrics.snapshot().find((m) => m.name === 'jupiter_agy_usage_missing_total')?.value ?? 0;
        const breakerSnapshot = breaker.snapshot();
        const now = Date.now();
        const ok = !breakerSnapshot.frozen && now >= breakerSnapshot.cooldownUntil;
        const degradedReason = breakerSnapshot.frozen
          ? 'channel_frozen'
          : now < breakerSnapshot.cooldownUntil
            ? 'identity_cooldown'
            : undefined;
        const body = JSON.stringify({
          ok,
          status: ok ? 'ok' : 'degraded',
          ...(degradedReason !== undefined ? { degraded_reason: degradedReason } : {}),
          breaker: breakerSnapshot,
          turns: usageLedger.length,
          identity_id: cfg.identityId ?? null,
          active_rounds: registry.snapshot().length,
          last_activity_at: lastActivityAt,
          usage_missing_total: usageMissingTotal,
          persisted: false,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
        return;
      }
      // Task 6 运行指标：internal 路由无 Bearer 之外的额外校验，暴露面由 127.0.0.1 监听收口。
      if (url.pathname === '/internal/metrics' && req.method === 'GET') {
        // tasks 2.6：渲染前同步台账 writer 计数（差值幂等，重复抓取不重复累计）。
        syncLedgerWriterMetrics?.();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(metrics.snapshot()));
        return;
      }
      // Task 3 显式取消：internal 路由无 Bearer 之外的额外校验，暴露面由 127.0.0.1 监听收口。
      // 仅限回环监听；若未来监听非回环必须先补 Bearer 或等价鉴权。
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
        metrics.counter('jupiter_agy_round_cancels_total');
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
        // modalities 声明（add-multimodal-image-input tasks 2.5）：视觉白名单内模型
        // ['text','image']，其余 ['text']；output 恒 ['text']（本 change 只做输入理解）。
        const models = (snapshot?.entries ?? []).map((e) => ({
          object: 'model',
          id: e.id,
          name: e.name,
          context_window: e.contextWindow,
          input_modalities: cfg.image.visionModels.includes(e.id) ? ['text', 'image'] : ['text'],
          output_modalities: ['text'],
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

  // #24 轨迹保留清理：启动后清扫一次，此后每 24h 周期执行（unref，不阻塞退出）。
  // 目录解析与轨迹库读取同源（vendor/trajectory-retention.ts → resolveConversationsDir），
  // 清理的就是读取的目录。ENABLED=false 时不调度任何清理任务。
  let retentionTimer: NodeJS.Timeout | undefined;
  if (cfg.trajectoryCleanupEnabled) {
    const runRetentionCleanup = (): void => {
      try {
        const result = cleanupExpiredTrajectoryFiles({
          retentionDays: cfg.trajectoryRetentionDays,
          dryRun: cfg.trajectoryCleanupDryRun,
        });
        // 指标按实际删除文件数累计；dry-run 只记录待删清单（不计数、不删除）。
        for (let i = 0; i < result.deletedFiles; i++) {
          metrics.counter('jupiter_agy_trajectory_files_deleted_total');
        }
        if (result.matchedFiles > 0) {
          log.info('trajectory_retention_cleanup', {
            dir: result.dir,
            matched_files: result.matchedFiles,
            matched_bytes: result.matchedBytes,
            deleted_files: result.deletedFiles,
            deleted_bytes: result.deletedBytes,
            dry_run: cfg.trajectoryCleanupDryRun,
          });
        }
      } catch (err) {
        // 清理是尽力而为的维护任务，异常不拖垮服务。
        log.warn('trajectory_retention_cleanup_failed', {
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    };
    runRetentionCleanup();
    retentionTimer = setInterval(runRetentionCleanup, 24 * 60 * 60 * 1000);
    retentionTimer.unref?.();
  }

  return {
    port: (server.address() as AddressInfo).port,
    breaker,
    usageLedger,
    rounds: registry,
    roundEvents,
    metrics,
    sinks,
    ledgerWriter,
    syncLedgerWriterMetrics,
    close: async () => {
      if (retentionTimer !== undefined) {
        clearInterval(retentionTimer);
        retentionTimer = undefined;
      }
      // 先停收新请求（回合事件都已收敛进 sink/队列），再让 writer 有界排空
      // （closeDrainTimeoutMs 兜底），最后关 worker 与 MCP 桥。
      server.close();
      if (ledgerWriter !== null) {
        await ledgerWriter.close();
      }
      await pool.dispose();
      await mcpBridge.close();
    },
  };
}

export { classifyUpstreamRejection };
