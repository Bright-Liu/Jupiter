import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OutgoingHttpHeaders } from 'node:http';
import { randomUUID } from 'node:crypto';

import type { CallerRecord } from '@jupiter/admission';

import { AppError } from '../errors.js';
import { resolveSessionKey } from '../scheduling/session-resolver.js';
import { SchedulingUnavailableError } from '../scheduling/scheduling-errors.js';
import {
  DEFAULT_CLASSIFICATION_RULES,
  type Handle403Classification,
} from '../scheduling/fault-handler.js';
import { classifyUpstreamError, type ClassificationRules } from '../scheduling/upstream-error-classifier.js';
import type { PolicyRepository } from '../scheduling/policy-repository.js';
import {
  DispatchService,
  type DispatchOutcome,
  type DispatchRoundRequest,
  type UpstreamFaultDisposition,
} from '../scheduling/dispatch-service.js';
import type { RoundContentHeaders, RoundContentSink } from '../scheduling/seat-agent.js';
import type {
  FallbackCallerGrant,
  FallbackGenerationParams,
  FallbackOrchestratorInput,
  FallbackRunResult,
} from '../payg/fallback-orchestrator.js';
import type { PaygTriggerClass } from '../payg/grant-evaluation.js';

/**
 * `/v1/chat/completions` 真实分发处理器（add-seat-dispatch tasks.md 2.1）。
 *
 * 处理链：准入链（caller auth → model auth → RPM → 并发租约）已由 preHandler 完成，
 * 本处理器只负责：请求面守卫 → 会话键归一 → 断连信号接线 → DispatchService 派发
 * （内容经 sink 直通回程）→ 终态映射。caller 并发租约由实例级生命周期钩子释放
 * （admission/pipeline.ts），本处理器不碰租约。
 *
 * 终态映射（specs/seat-dispatch「推理路由真实分发与内容回程」「上游失败的分类回程」）：
 * - completed：sink 已直通上游内容（200 + 上游 content-type + 关联响应头），收尾返回。
 * - 无可用身份（SchedulingUnavailableError）：503 `model_dispatch_unavailable` +
 *   Retry-After（全池最早冷却截止剩余秒）。
 * - cancelled：客户端已断开；sink 已开始则截断收尾，否则静默收尾（连接已不存在）。
 * - timeout：504 `model_dispatch_timeout`；sink 已开始则截断（流已开无法改状态码）。
 * - upstream_error：502 `model_dispatch_upstream_error`；seat-agent 400（调用方输入
 *   问题）透传为 400；身份级 429/403 处置已在 DispatchService 收尾时经
 *   onUpstreamError 完成，调用方一律拿到上游失败的结构化错误。
 *
 * 回程头关联：correlationHook 已写入 x-request-id / x-oneapi-request-id（reply.header），
 * sink 写响应头时经 getHeaders() 一并下发（specs/seat-dispatch 关联标识要求）。
 * 未开始 sink 的错误路径走 Fastify 正常错误响应，关联头由错误处理器保持。
 *
 * PAYG 兜底接线（add-payg-fallback-guard tasks 3.6，design 5.1/5.2）：deps.fallback
 * 已装配时，三处失败现场（SchedulingUnavailableError 且流未开始且未取消、timeout 且
 * 流未开始、upstream_error 429/403 且流未开始）在既有错误映射之前调用编排器一次；
 * handled=true 表示响应已被编排器经同一 sink 写出（200 JSON/SSE 或流中截断），直接
 * 收尾返回。declined/未装配/其余分支保持既有终态映射逐字不变——默认部署（PAYG 关闭）
 * 不装配编排器，本处理器行为与接线前逐字节一致。
 */

/** chat completions 请求体的本处理器读取面（其余字段原样透传，不在路由层展开）。 */
interface ChatCompletionsBody {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  /** PAYG 兜底生成参数白名单（design 5.4 四项 + tools），形态合法才进编排器。 */
  temperature?: unknown;
  max_tokens?: unknown;
  top_p?: unknown;
  stop?: unknown;
  tools?: unknown;
}

/** 派发处理器依赖的调度最小结构面（DispatchService 结构性满足；测试注入桩同构）。 */
export interface ChatDispatchPort {
  dispatchRound(req: DispatchRoundRequest): Promise<DispatchOutcome>;
}

/**
 * PAYG 兜底端口（add-payg-fallback-guard tasks 3.6）：FallbackOrchestrator 结构性满足。
 * input 类型直接取自编排器（类型面单向依赖：编排器不 import 本文件，无类型循环）；
 * deps.fallback 缺省时兜底分支整体不进，既有错误映射逐字不变（默认零付费流量红线）。
 */
export interface ChatFallbackPort {
  run(input: FallbackOrchestratorInput): Promise<FallbackRunResult>;
}

/** 派发处理器依赖：调度端口、本地回合超时与可选 PAYG 兜底端口。 */
export interface ChatDispatchDeps {
  dispatch: ChatDispatchPort;
  /** 本地回合超时（毫秒）；超时路径 cancel agent 并按 504 收尾。 */
  roundTimeoutMs: number;
  /**
   * PAYG 兜底编排器（add-payg-fallback-guard）；缺省（未启用 PAYG 或未装配）时
   * 派发失败保持既有终态映射，绝不触发付费调用。
   */
  fallback?: ChatFallbackPort;
}

/** 响应体内容守卫：messages 必须是非空数组（明显垃圾不进调度与上游，400 拒绝）。 */
function guardMessages(body: ChatCompletionsBody): readonly unknown[] {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AppError('messages must be a non-empty array', {
      code: 'invalid_request',
      statusCode: 400,
    });
  }
  return messages;
}

/** content 字段提取纯文本：string 原样；content parts 数组拼接 type='text' 的 text 段。 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'object' && item !== null) {
        const type = (item as { type?: unknown }).type;
        const text = (item as { text?: unknown }).text;
        if (type === 'text' && typeof text === 'string' && text.trim() !== '') parts.push(text.trim());
      }
    }
    return parts.join('\n');
  }
  return '';
}

/**
 * 会话指纹（design §6.2 两段路径）：[系统提示词文本, 首条 user 消息文本]。
 * chat completions 每轮重放全量历史，两段在同一会话内恒定，指纹稳定。两段皆缺时
 * resolveSessionKey 抛 SchedulingInputError（→400）。
 */
export function extractPromptFingerprint(messages: readonly unknown[]): string[] {
  const parts: string[] = [];
  for (const item of messages) {
    if (typeof item !== 'object' || item === null) continue;
    const role = (item as { role?: unknown }).role;
    if (role !== 'system' && role !== 'user') continue;
    const text = contentText((item as { content?: unknown }).content);
    if (text === '') continue;
    parts.push(text);
    if (role === 'user') break;
  }
  return parts;
}

/** sink 依赖的 reply 读取面（生产 FastifyReply 结构性满足；测试注入桩同构）。 */
export interface DispatchReply {
  hijack(): void;
  getHeaders(): Record<string, number | string | string[] | undefined>;
  raw: {
    writeHead(status: number, headers: OutgoingHttpHeaders): unknown;
    write(chunk: Uint8Array | string): unknown;
    end(): unknown;
    readonly writableEnded: boolean;
    readonly destroyed: boolean;
    on(event: string, listener: () => void): unknown;
    off(event: string, listener: () => void): unknown;
  };
}

/**
 * 回程 sink：上游响应头/字节到 Fastify 原始响应的直通通道。
 * 首次 onHeaders 劫持响应（此后 Fastify 不再接管），写头带上 correlationHook 已设的
 * 关联响应头；write/end 全部带 writableEnded/destroyed 防护（取消/超时截断安全）。
 *
 * 写出上限（评审修复）：慢客户端消费慢于上游产出时，字节积压在 Node 写缓冲只有
 * 回合超时（90s）兜底；累计写出超上限即回调 onExceeded（处理器 abort 回合截流），
 * 后续 write 变 no-op，内存有界。
 */
export class ReplyContentSink implements RoundContentSink {
  /** 累计写出上限（字节）：32 MiB 量级，超限截流（见类注释）。 */
  static readonly MAX_WRITTEN_BYTES = 32 * 1024 * 1024;

  private started = false;
  private writtenBytes = 0;
  private exceeded = false;

  /**
   * 写出超限回调（可选）：处理器接 controller.abort——回合按取消路径收尾
   * （已发头即截断流），不再继续往慢客户端写。
   */
  constructor(
    private readonly reply: DispatchReply,
    private readonly onExceeded?: () => void,
  ) {}

  /** 响应头是否已写出（调用方据此区分「可走结构化错误」与「只能截断流」）。 */
  get headersSent(): boolean {
    return this.started;
  }

  /** 累计写出是否已超上限（超限后 write no-op；观测/日志用）。 */
  get writeExceeded(): boolean {
    return this.exceeded;
  }

  onHeaders(info: RoundContentHeaders): void {
    this.started = true;
    this.reply.hijack();
    this.reply.raw.on('error', () => {});
    this.reply.raw.writeHead(info.status, {
      ...this.reply.getHeaders(),
      'content-type': info.contentType ?? 'application/json',
    } as OutgoingHttpHeaders);
  }

  write(chunk: Uint8Array): void {
    if (this.exceeded) return; // 超限后丢弃：回合已被 abort 截流，字节不再进写缓冲
    if (!this.reply.raw.writableEnded && !this.reply.raw.destroyed) {
      this.reply.raw.write(Buffer.from(chunk));
      this.writtenBytes += chunk.byteLength;
      if (this.writtenBytes > ReplyContentSink.MAX_WRITTEN_BYTES) {
        this.exceeded = true;
        this.onExceeded?.();
      }
    }
  }

  /** 自然结束或截断收尾；幂等（已结束/未开始都是 no-op）。 */
  end(): void {
    if (this.started && !this.reply.raw.writableEnded && !this.reply.raw.destroyed) {
      this.reply.raw.end();
    }
  }
}

/**
 * PAYG 兜底生成参数白名单提取（design 5.4：temperature/max_tokens/top_p/stop 四项 +
 * tools）。形态合法才带上（非法或缺省即丢弃，交给 Gemini 侧缺省值），其余请求体
 * 字段一律不进编排器，绝不透传未知参数到付费上游产生意外计费特性。
 */
export function extractFallbackGeneration(body: ChatCompletionsBody): FallbackGenerationParams {
  const generation: FallbackGenerationParams = {};
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    generation.temperature = body.temperature;
  }
  if (typeof body.max_tokens === 'number' && Number.isInteger(body.max_tokens) && body.max_tokens > 0) {
    generation.maxTokens = body.max_tokens;
  }
  if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) {
    generation.topP = body.top_p;
  }
  if (typeof body.stop === 'string' && body.stop.length > 0) {
    generation.stop = body.stop;
  } else if (Array.isArray(body.stop)) {
    const stops = body.stop.filter((item): item is string => typeof item === 'string' && item.length > 0);
    if (stops.length > 0) generation.stop = stops;
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    generation.tools = body.tools;
  }
  return generation;
}

/**
 * 从准入 caller 记录读取兜底授权三字段（add-payg-fallback-guard tasks 3.6）。
 *
 * seat-router CallerRepository 返回的行带 fallback_enabled/allowed_fallback_families/
 * fallback_policy_id（迁移 20261228000004）；shared/admission 的 CallerRecord 类型面
 * 尚未包含这三列（跨包类型收敛归台账/准入波次），这里按自有属性防御读取：
 * 字段缺失/形态不符一律按「未授权」缺省（fail closed），宁可少兜底不可误兜底。
 */
export function readFallbackGrant(caller: CallerRecord): FallbackCallerGrant {
  const extended = caller as CallerRecord & {
    fallbackEnabled?: unknown;
    allowedFallbackFamilies?: unknown;
    fallbackPolicyId?: unknown;
  };
  return {
    fallbackEnabled: extended.fallbackEnabled === true,
    allowedFallbackFamilies: Array.isArray(extended.allowedFallbackFamilies)
      ? extended.allowedFallbackFamilies.filter((item): item is string => typeof item === 'string')
      : [],
    fallbackPolicyId:
      typeof extended.fallbackPolicyId === 'string' && extended.fallbackPolicyId.length > 0
        ? extended.fallbackPolicyId
        : null,
  };
}

/**
 * 创建 chat completions 处理器（真实分发版）。
 */
export function createChatCompletionsHandler(
  deps: ChatDispatchDeps
): (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | void> {
  return async function handleChatCompletions(request, reply) {
    const correlationId = request.correlationId;
    // 防御性身份守卫（adapter 同款）：准入链保证 caller 存在，缺失即装配被破坏。
    const caller = request.caller;
    if (caller === undefined) {
      throw new AppError('caller identity missing in route handler', { code: 'internal_error' });
    }

    const body = (request.body ?? {}) as ChatCompletionsBody;
    const messages = guardMessages(body);
    const stream = body.stream === true;
    const model = typeof body.model === 'string' ? body.model : '';

    // 会话键归一：指纹两段皆缺（如纯工具消息首帧）→ SchedulingInputError → 400。
    const session = resolveSessionKey({
      callerId: caller.callerId,
      promptFingerprint: extractPromptFingerprint(messages),
    });

    // 断连信号（adapter 同款三信号收敛一个 controller）：reply.raw close 且未写完、
    // request.raw aborted/error。派发中的 abort 由 agent 端口以 client_cancelled 终态。
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    const onReplyClosed = (): void => {
      if (!reply.raw.writableEnded) abort();
    };
    reply.raw.on('close', onReplyClosed);
    request.raw.on('aborted', abort);
    request.raw.on('error', abort);

    const sink = new ReplyContentSink(reply, () => {
      // 写出超上限（慢客户端 + 大回程）：abort 回合让派发按取消路径收尾（已发头即
      // 截断流），并留结构化 warn 供排障（评审修复：内存只在 90s 回合超时兜底下堆积）。
      request.log.warn(
        { correlation_id: request.correlationId, model },
        'chat reply write budget exceeded; aborting round to bound memory',
      );
      controller.abort();
    });
    // PAYG 兜底（add-payg-fallback-guard tasks 3.6）：每次 handler 调用最多触发一次
    // （局部布尔防重入，design 5.3）；三处触发点见下——其余分支（completed/cancelled、
    // 400 透传、其他 upstream 状态码、headersSent 之后）绝不触发。
    let fallbackAttempted = false;
    const tryFallback = async (triggerClass: PaygTriggerClass): Promise<boolean> => {
      if (deps.fallback === undefined || fallbackAttempted || sink.headersSent) return false;
      fallbackAttempted = true;
      const result = await deps.fallback.run({
        callerId: caller.callerId,
        ...(request.admittedModel !== undefined ? { admittedModel: request.admittedModel } : {}),
        grant: readFallbackGrant(caller),
        model,
        triggerClass,
        correlationId,
        attemptId,
        messages,
        stream,
        generation: extractFallbackGeneration(body),
        signal: controller.signal,
        sink,
      });
      return result.handled;
    };

    const attemptId = `att_${randomUUID()}`;
    let outcome: DispatchOutcome;
    try {
      outcome = await deps.dispatch.dispatchRound({
        callerId: caller.callerId,
        model,
        correlationId,
        session,
        attemptId,
        signal: controller.signal,
        timeoutMs: deps.roundTimeoutMs,
        messages,
        stream,
        sink,
      });
    } catch (error) {
      if (error instanceof SchedulingUnavailableError) {
        // 触发点 1（pool_exhausted）：无候选/全占用/熔断的 503 现场；流已开始或客户端
        // 已取消不触发（design 5.1）。handled=false 保持既有 503 映射逐字不变。
        if (!controller.signal.aborted && (await tryFallback('pool_exhausted'))) {
          return reply;
        }
        throw new AppError('no available seat identity for this model', {
          code: 'model_dispatch_unavailable',
          retryAfter: error.retryAfterSeconds,
        });
      }
      throw error;
    } finally {
      request.raw.off('aborted', abort);
      request.raw.off('error', abort);
      reply.raw.off('close', onReplyClosed);
    }

    if (outcome.status === 'completed') {
      // sink 直通路径：上游自然结束已 end；此处兜底幂等收尾后返回（响应已劫持）。
      if (!sink.headersSent) {
        // completed 必然经过 sink（端口语义）；未开始属上游实现异常，按上游失败处理。
        throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
      }
      sink.end();
      return reply;
    }
    if (outcome.status === 'cancelled') {
      // 客户端已断开：未开始头则静默收尾（连接不存在）；已开始则截断流。
      if (!sink.headersSent) {
        reply.hijack();
        reply.raw.end();
        return reply;
      }
      sink.end();
      return reply;
    }
    if (outcome.status === 'timeout') {
      if (sink.headersSent) {
        sink.end();
        return reply;
      }
      // 触发点 2（upstream_timeout）：本地/上游超时的 504 现场且流未开始。
      if (await tryFallback('upstream_timeout')) {
        return reply;
      }
      throw new AppError('model dispatch round timed out', { code: 'model_dispatch_timeout' });
    }
    if (outcome.status === 'upstream_error') {
      if (sink.headersSent) {
        sink.end();
        return reply;
      }
      // seat-agent 400 是调用方输入问题（校验在 seat-agent 侧），透传 400 语义。
      // 400 不触发兜底（换付费上游同样会被拒且放大成本，design 5.1）。
      if (outcome.httpStatus === 400) {
        throw new AppError('upstream rejected the request payload', {
          code: 'invalid_request',
          statusCode: 400,
        });
      }
      // 触发点 3（upstream_429 / upstream_403）：身份级限流/条款拒绝且流未开始；
      // 其余状态码（5xx 等）不是兜底触发类别，绝不进入编排器。
      if (outcome.httpStatus === 429 || outcome.httpStatus === 403) {
        if (await tryFallback(outcome.httpStatus === 429 ? 'upstream_429' : 'upstream_403')) {
          return reply;
        }
      }
      throw new AppError('model dispatch upstream error', { code: 'model_dispatch_upstream_error' });
    }
    // 'unavailable' 只在类型面存在（DispatchService 一律以异常表达），防御性收尾。
    if (!sink.headersSent) reply.hijack();
    sink.end();
    return reply;
  };
}

// ---- 上游故障处置装配（tasks.md 2.2：FaultHandler/classifier 接入运行链路） ----

/** 六组分类规则的形状守卫：键齐且每组是字符串数组才采信策略值，否则回默认表。 */
function isClassificationRules(value: unknown): value is ClassificationRules {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const keys: readonly (keyof ClassificationRules)[] = [
    'quota429Patterns',
    'rateLimit429Patterns',
    'tos403Patterns',
    'auth403Patterns',
    'modelDeny403Patterns',
    'humanVerification403Patterns',
  ];
  return keys.every(
    (key) => Array.isArray(record[key]) && record[key].every((item) => typeof item === 'string')
  );
}

/** 403 可处置类别（unknown 无处置语义；server_5xx 属红线外不处置）。 */
const ACTIONABLE_403_KINDS: readonly Handle403Classification[] = [
  'tos_403',
  'auth_403',
  'model_deny_403',
  'human_verification_403',
];

/** 处置器的最小结构面（FaultHandler 结构性满足；测试注入桩同构）。 */
export interface FaultDispositionHandler {
  handle429(
    identityId: string,
    classification: 'quota_429' | 'rate_limit_429' | 'unknown',
    ctx?: { resetTime?: Date | null; correlationId?: string; nowMs?: number }
  ): Promise<'exhausted' | 'rate_limited' | 'recorded'>;
  handle403(
    identityId: string,
    classification: 'tos_403' | 'auth_403' | 'model_deny_403' | 'human_verification_403' | 'server_5xx',
    ctx?: { correlationId?: string; actor?: string; nowMs?: number; model?: string }
  ): Promise<
    | 'frozen_channel'
    | 'auth_pending'
    | 'auth_isolated'
    | 'model_blocked'
    | 'hv_isolated'
    | 'pool_breaked'
    | 'ignored'
  >;
}

/** 处置装配依赖：处置器与调度策略仓库（分类规则来源）。 */
export interface FaultDispositionDeps {
  handler: FaultDispositionHandler;
  policy: Pick<PolicyRepository, 'get'>;
}

/**
 * 创建上游故障处置回调（注入 DispatchService.onUpstreamError）。
 *
 * 分类规则来源（upstream-error-classifier 约定）：scheduling_policy JSON 的
 * `classification` 键；键缺失或形状不符回代码内默认表。策略读取失败同样回默认表
 * （处置不因配置读失败瘫痪），读失败细节交由 PG 层既有日志。
 *
 * 处置范围：仅 429/403（其余状态码——含 5xx——不是身份问题，不处置；spec 红线
 * 「Google 5xx MUST NOT 被当作用户额度耗尽」）。429 三类全走 handle429（unknown 只
 * 记事件）；403 仅四类可处置类别走 handle403，unknown 静默跳过（无处置语义）。
 * resetTime 已接线（评审修复）：HttpSeatAgent 防御式提取 Retry-After 头/错误体
 * reset_time 字段，上游明确时优先于默认兜底推算；上游未提供仍按各分支默认。
 */
export function createUpstreamFaultDisposition(deps: FaultDispositionDeps): UpstreamFaultDisposition {
  return async function disposeUpstreamFault(input): Promise<void> {
    const { identityId, httpStatus, errorClass, message, model, correlationId, upstreamResetTimeMs } = input;
    if (httpStatus !== 429 && httpStatus !== 403) return;

    let rules = DEFAULT_CLASSIFICATION_RULES;
    try {
      const record = await deps.policy.get();
      const classification = record?.policyData['classification'];
      if (isClassificationRules(classification)) rules = classification;
    } catch {
      // 策略读取失败：回默认表继续处置（fail-safe 到代码内常量，不中断回合收尾）。
    }

    const { kind } = classifyUpstreamError({ httpStatus, errorClass, message, rules });
    if (httpStatus === 429) {
      // 分类器对 429 只产出 quota/rate_limit/unknown 三类（类型面收口在此显式收敛）。
      if (kind === 'quota_429' || kind === 'rate_limit_429' || kind === 'unknown') {
        // resetTime 接线（评审修复）：上游明确重置时刻优先于默认兜底推算，身份不再
        // 被多冻（quota 默认 7 天、rate_limit 默认退避阶梯）。上游未提供时保持旧行为。
        await deps.handler.handle429(identityId, kind, {
          correlationId,
          ...(upstreamResetTimeMs !== undefined ? { resetTime: new Date(upstreamResetTimeMs) } : {}),
        });
      }
      return;
    }
    if ((ACTIONABLE_403_KINDS as readonly string[]).includes(kind)) {
      await deps.handler.handle403(identityId, kind as Handle403Classification, {
        correlationId,
        model,
      });
      return;
    }
    // 403 unknown：无处置语义（「未知类别只记录不误判」——记录归 dispatch_finished 事件）。
  };
}
