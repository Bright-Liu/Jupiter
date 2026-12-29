/**
 * 执行编排：取消、断流与有限重试（assistant-adapter Task 8）。
 *
 * 来源（task-8-brief.md 与 task-8-rulings.md 裁决）：
 * - 流程：parseChatRequest → resolveSessionKey（只进关联日志，不进上游请求体）
 *   → selector.select → buildStreamAssistPayload → callStreamAssist →
 *   consumeUpstream 逐事件转 OpenAI 帧；
 * - chatId（chatcmpl-<12hex>）与 created 每逻辑请求生成一次，重试不换（裁决 9）；
 * - 流式：sseHeader 首帧 → 逐 text/thought 事件转 delta 帧 → finish chunk
 *   （finish_reason='stop'）→ doneFrame；session 事件只记日志级变量，不产出帧；
 * - 非流式：收集全部 text/thought 后产出一个整段 chunk（thought 进
 *   delta.reasoning_content）+ finish chunk + end（裁决 1）；
 * - 输出开始前的上游故障按裁决 2 决定重试：5xx、连接类（upstream_unavailable
 *   且非取消）、upstream_body 重试，4xx 与 invalid_request 不重试；重试前
 *   release 旧租约（failed）再重新 select（裁决 3）；
 * - 外部取消：signal 直通 callStreamAssist，上游读取以 upstream_cancelled
 *   收场；编排产 end（无 chunk/error）、release('cancelled')、台账记
 *   cancelled（裁决 4）；事件循环里也检查 signal，保证取消及时被发现；
 * - 输出开始后出错：不重试、不二次 select；已收到内容随消费即时产出，
 *   随后一个 error 事件再 end；台账记 failed（裁决 5）；
 * - 台账与指标解耦：每次尝试结束（无论成败取消）各调一次 onLedger 与
 *   metrics.observeAttempt（裁决 8）；回调抛错被吞掉，不影响事件流完整性；
 * - 台账触达口径（2026-12-29 评审修复）：upstreamDispatched 只在收到上游响应
 *   （含非 2xx）后置 true，未触达上游的失败台账 query_count 记 0；SSE 畸形
 *   事件计数经 parseTrace 回带进 draft.malformedCount，供回合收尾日志告警；
 * - parse/resolveSessionKey/无租约 select
 *   失败不产生尝试，只出 error + end，不记台账；
 * - 内部未知异常包装为 kind='internal' 走失败路径，绝不吞成成功。
 *
 * 工具调用模拟接线（add-adapter-tool-simulation design D3/D4/D7/D8）：
 * - 仅 req.toolContext 非 null（模拟生效、tools 出现、tool_choice 非 none）时，
 *   text 事件喂入流式状态机：安全 content 照常出帧，块校验成功后每调用一帧
 *   delta.tool_calls（arguments 为完整 JSON 字符串片段），结束帧 finish_reason
 *   按是否产出调用取 'tool_calls' 或 'stop'；thought 帧直接走 reasoning_content，
 *   绝不进状态机（思考通道讨论工具 JSON 不构成调用）；
 * - 恢复路径：畸形/未闭合/未知工具等校验失败的块把原文（含围栏）作为普通
 *   content 下发，不产生 tool_calls，并记 parse_recovered 结构化事件；
 * - 流式中途上游断流：沿用「输出开始后错误以 SSE error 帧结束、不重试」语义，
 *   错误收尾前尽量把状态机缓冲块文本 flush 为 content；
 * - 非流式用同一台机器整段喂入后聚合，产出 message.tool_calls（经
 *   respondNonStream 按 index 合并）与 finish_reason:'tool_calls'；
 * - 结构化事件经可选 onToolEvent 端口（design D8），回调抛错吞掉不进事件流；
 *   请求侧协议校验 400（toolReason 存在）记 request_rejected 事件。
 */

import { randomBytes } from 'node:crypto';

import type { AdapterConfig } from '../config.js';
import { AdapterError } from '../errors.js';
import type { IdentityLease, IdentitySelector } from '../identity/types.js';
import {
  buildStreamAssistPayload,
  parseChatRequest,
  type ChatRequest,
} from '../protocol/openai-request.js';
import {
  chunkToSse,
  doneFrame,
  makeChatChunk,
  sseHeader,
  type OpenAiChunkDelta,
  type OpenAiMessageToolCall,
} from '../protocol/openai-response.js';
import { toolCountBucket } from '../protocol/tool-simulation/encode.js';
import type {
  ToolEventSink,
  ToolSimulationEvent,
  ToolSimulationOutcome,
  ToolSimulationPhase,
} from '../protocol/tool-simulation/events.js';
import {
  validateToolCallPayload,
} from '../protocol/tool-simulation/parse.js';
import { toolNameRef } from '../protocol/tool-simulation/tool-result.js';
import {
  ToolCallStreamMachine,
  type StreamMachineEvent,
} from '../protocol/tool-simulation/stream-machine.js';
import { resolveSessionKey } from '../session/session-key.js';
import {
  callStreamAssist,
  UpstreamStatusError,
  type FetchLike,
} from '../upstream/client.js';
import type { CredentialProvider } from '../upstream/credentials.js';
import { consumeUpstream, type AssistParseTrace } from '../upstream/sse-parse.js';

/** 单次尝试台账草稿（brief 定义）；lease 字段由执行编排从 IdentityLease 投影。 */
export interface AttemptLedgerDraft {
  attemptId: string;
  attemptNo: number;
  status: 'success' | 'failed' | 'cancelled';
  errorClass: string | null;
  switchedIdentity: boolean;
  firstChunkMs: number | null;
  totalMs: number;
  /**
   * 本尝试是否真正触达了上游（callStreamAssist 收到上游响应，含非 2xx）。
   * false=凭证缺失/连接被拒/刷新 fail-closed 等从未发出上游请求的失败，
   * 台账 usage.query_count 记 0，GE 消耗口径不虚计（contracts channel1Usage）。
   */
  upstreamDispatched: boolean;
  /** SSE 解析层安静跳过的畸形事件数（回合收尾日志可见性，>0 附 warning）。 */
  malformedCount: number;
  lease: { identityId: string; scope: string; internalSessionId: string };
}

/**
 * onLedger 端口入参：尝试草稿加请求级关联字段。
 * 台账事件组装（buildChannel1Event 的 callerId/correlationId/model）与关联日志共用这份入参，
 * correlationId 与对外错误体的 request_id、响应头 x-request-id 同值。
 */
export type AttemptLedgerEvent = AttemptLedgerDraft & {
  callerId: string;
  model: string;
  correlationId: string;
};

/** 尝试指标端口：每次尝试结束（无论成败取消）调用一次。 */
export interface AttemptMetrics {
  observeAttempt(d: AttemptLedgerDraft & { callerId: string; model: string }): void;
  /**
   * 多模态图片逐张计数（add-multimodal-image-input tasks 3.5/design D7）：
   * labels 全部有界枚举；通道一探针批准前只产 rejected 序列（图像拒绝路径调用），
   * accepted 待探针批准后接入。可选端口：旧指标实现未实现时拒绝路径跳过计数。
   */
  countImage?(input: { format: string; sizeBucket: string; result: 'accepted' | 'rejected'; reason: string }): void;
}

/** 执行编排依赖注入集合。 */
export interface ExecuteDeps {
  fetchImpl: FetchLike;
  provider: CredentialProvider;
  selector: IdentitySelector;
  config: AdapterConfig;
  onLedger: (event: AttemptLedgerEvent) => void;
  metrics: AttemptMetrics;
  /** 工具模拟结构化事件端口（design D8，可选）：app 装配接到既有 deps.log.info。 */
  onToolEvent?: ToolEventSink;
}

/** 执行编排输入。 */
export interface ExecuteInput {
  callerId: string;
  model: string;
  body: unknown;
  correlationId: string;
  signal: AbortSignal;
}

/** 执行编排产出事件：data 为已序列化 SSE 帧，end 后生成器终止。 */
export type ExecutorEvent =
  | { type: 'chunk'; data: string }
  | { type: 'error'; error: AdapterError }
  | { type: 'end' };

/** 非 AdapterError 兜底包装：内部异常不吞成成功，也不漏出原始对象。 */
function toAdapterError(err: unknown): AdapterError {
  if (err instanceof AdapterError) return err;
  const text = err instanceof Error ? err.message : String(err);
  return new AdapterError({
    kind: 'internal',
    detail: `executor unexpected error: ${text}`,
    cause: err,
  });
}

/** 单次尝试的结束方式；failed 是否重试由输出前窗口与 maxRetries 判定。 */
type AttemptOutcome =
  | { kind: 'success' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: AdapterError };

/** GE session 事件的日志级记录形态：本阶段仅保留最近一次取值。 */
export interface SessionTrace {
  /** 上游 sessionInfo.session 最近一次取值；未收到为 null。 */
  lastSession: string | null;
}

/**
 * 工具模拟结构化事件发射器（design D8）：固定字段集合，工具名只记 SHA-256
 * 前 12 位，白名单命中才附明文。回调抛错吞掉（与 onLedger 同纪律），
 * 绝不让可观测性故障放大进事件流。
 * 导出供 app.ts 在路由层 parse 拒绝路径复用（同一字段口径，避免双份实现）。
 */
export function createToolEventEmitter(options: {
  correlationId: string;
  callerId: string;
  model: string;
  sink: ToolEventSink | undefined;
  nameAllowlist: readonly string[];
}): {
  setDeclaredToolCount(count: number): void;
  emit(phase: ToolSimulationPhase, outcome: ToolSimulationOutcome, detail?: { callCount?: number; toolNames?: string[] }): void;
} {
  const { correlationId, callerId, model, sink, nameAllowlist } = options;
  let declaredToolCount = 0;
  return {
    setDeclaredToolCount(count: number): void {
      declaredToolCount = count;
    },
    emit(
      phase: ToolSimulationPhase,
      outcome: ToolSimulationOutcome,
      detail?: { callCount?: number; toolNames?: string[] },
    ): void {
      if (sink === undefined) return;
      const names = detail?.toolNames ?? [];
      const plaintext = names.find((name) => nameAllowlist.includes(name));
      const event: ToolSimulationEvent = {
        msg: 'tool_simulation',
        correlationId,
        callerId,
        model,
        phase,
        outcome,
        toolCountBucket: toolCountBucket(declaredToolCount),
        callCount: detail?.callCount ?? 0,
        toolRefs: names.map(toolNameRef),
        ...(plaintext !== undefined ? { toolName: plaintext } : {}),
      };
      try {
        sink(event);
      } catch {
        // 可观测性故障不进事件流（与 onLedger/metrics 同纪律）。
      }
    },
  };
}

/**
 * 输出开始前的重试判定（裁决 2）：upstream_status 且原始状态 >=500、
 * upstream_unavailable 且非取消（credential_missing 除外，它补不出凭证）、
 * upstream_body 三类重试；4xx（含 429、401、403）、
 * invalid_request、upstream_cancelled、identity/internal 类一律不重试。
 * upstream_status 优先取 UpstreamStatusError 携带的原始状态，避免 httpStatus
 * 字段的缺省回退（如 404 → 502）误判成可重试。
 */
function isRetryableFailure(error: AdapterError): boolean {
  if (error.kind === 'upstream_status') {
    const status = error instanceof UpstreamStatusError ? error.upstreamStatus : error.httpStatus;
    return status >= 500;
  }
  if (error.kind === 'upstream_unavailable') {
    // retryable 是子类表达「重试也无济于事」的口子：credential_missing 把它
    // 覆盖为 false，重试补不出凭证，只会多选身份并把身份多标一次 failed。
    return error.errorClass !== 'upstream_cancelled' && error.retryable;
  }
  return error.kind === 'upstream_body';
}

/**
 * 执行一次逻辑请求：产出 OpenAI 兼容 SSE 帧序列。
 * 取消、重试与断流语义见模块头注释；end 事件后生成器终止。
 */
export async function* executeAssist(
  deps: ExecuteDeps,
  input: ExecuteInput,
): AsyncGenerator<ExecutorEvent> {
  // 0. 工具模拟事件发射器（design D8）：声明数在解析成功后回填；
  // 请求侧拒绝发生在回填前，toolCountBucket 恒 '0'。
  const toolEvents = createToolEventEmitter({
    correlationId: input.correlationId,
    callerId: input.callerId,
    model: input.model,
    sink: deps.onToolEvent,
    nameAllowlist: deps.config.toolSimulation?.nameLogAllowlist ?? [],
  });

  // 1. 请求解析：invalid_request 不产生尝试，error + end 收场。
  //    工具协议校验类 400（toolReason 存在）补记 request_rejected 事件（design D7）。
  let req: ChatRequest;
  try {
    req = parseChatRequest(input.body, deps.config, { callerId: input.callerId });
  } catch (err) {
    const error = toAdapterError(err);
    if (error.toolReason !== undefined) {
      toolEvents.emit('request_rejected', error.toolReason as ToolSimulationOutcome);
    }
    yield { type: 'error', error };
    yield { type: 'end' };
    return;
  }

  // 模拟生效（协议段已编码）记 request_encoded 事件；哈希口径只含声明工具名。
  if (req.toolContext !== null) {
    toolEvents.setDeclaredToolCount(req.toolContext.tools.length);
    toolEvents.emit('request_encoded', 'ok', {
      toolNames: req.toolContext.tools.map((tool) => tool.name),
    });
  }

  // 2. 会话键：进关联日志（本阶段挂在与 payload 同级的局部变量上），不进上游请求体。
  let sessionKey: string;
  try {
    sessionKey = resolveSessionKey({
      callerId: input.callerId,
      explicitSessionId: req.explicitSessionId,
      systemPrompt: req.systemPrompt,
      firstUserMessage: req.firstUserMessage,
    }).sessionKey;
  } catch (err) {
    yield { type: 'error', error: toAdapterError(err) };
    yield { type: 'end' };
    return;
  }

  // chatId 与 created 每逻辑请求生成一次，重试不换（裁决 9）。
  const chatId = `chatcmpl-${randomBytes(6).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const payload = buildStreamAssistPayload(req, deps.config);

  let prevLease: IdentityLease | undefined;
  let attemptNo = 0;

  for (;;) {
    attemptNo += 1;
    const attemptStartMs = performance.now();

    // 3. 身份租约：select 失败无租约可记，error + end 收场（不记台账）。
    let lease: IdentityLease;
    try {
      lease = await deps.selector.select({
        callerId: input.callerId,
        sessionKey,
        model: input.model,
      });
    } catch (err) {
      yield { type: 'error', error: toAdapterError(err) };
      yield { type: 'end' };
      return;
    }

    // switchedIdentity：重试后身份与上一次尝试不同才为 true（裁决口径：
    // 执行编排不主动换身份，仅如实记录 re-select 的结果）。
    const switchedIdentity =
      prevLease !== undefined && lease.identityId !== prevLease.identityId;

    // 每尝试独立的触达标记与解析计数（SSE 畸形事件数经 trace 从解析层带回）。
    let upstreamDispatched = false;
    const parseTrace: AssistParseTrace = { malformedCount: 0 };

    // 台账/指标收口：每次尝试结束各调一次（裁决 8）。
    const leaseView = {
      identityId: lease.identityId,
      scope: lease.scope,
      internalSessionId: lease.internalSessionId,
    };
    const emitLedger = (
      status: AttemptLedgerDraft['status'],
      errorClass: string | null,
      firstChunkMs: number | null,
      totalMs: number,
    ): void => {
      const draft: AttemptLedgerDraft = {
        attemptId: lease.attemptId,
        attemptNo,
        status,
        errorClass,
        switchedIdentity,
        firstChunkMs,
        totalMs,
        upstreamDispatched,
        malformedCount: parseTrace.malformedCount,
        lease: leaseView,
      };
      const event: AttemptLedgerEvent = {
        ...draft,
        callerId: input.callerId,
        model: input.model,
        correlationId: input.correlationId,
      };
      // 台账与指标是依赖端口：回调内抛错不得逃逸进生成器，否则失败路径会
      // 吞掉 error/end、成功路径会丢 end，把可观测性故障放大成断裂流。
      // 两个回调各自独立保护，互不牵连；catch 保持静默。
      try {
        deps.onLedger(event);
      } catch {
        // 3.x 日志层接入后此处应记录依赖故障指标。
      }
      try {
        deps.metrics.observeAttempt(event);
      } catch {
        // 3.x 日志层接入后此处应记录依赖故障指标。
      }
    };

    // select 期间已取消：不发起上游调用，直接按取消收场。
    if (input.signal.aborted) {
      await deps.selector.release(lease, 'cancelled');
      // 台账 ms 字段取整：performance.now() 差值是浮点，integer 列直插会 22P02。
      emitLedger('cancelled', null, null, Math.round(performance.now() - attemptStartMs));
      yield { type: 'end' };
      return;
    }

    // 4. 单次尝试：call → consume → 转帧。异常统一在 catch 分类。
    // 流式首帧惰性产出：首个内容事件（或收尾）时才发 header，使「输出开始前」
    // 的重试窗口内没有已下发帧被污染；一旦 header 下发即视为输出已开始。
    let headerSent = false;
    let firstChunkMs: number | null = null;
    const sessionTrace: SessionTrace = { lastSession: null };
    let outcome: AttemptOutcome = { kind: 'success' };

    // 工具模拟状态机：每尝试新建（重试从头消费），仅模拟生效请求创建。
    const toolContext = req.toolContext;
    const machine = toolContext !== null ? new ToolCallStreamMachine() : null;
    const declaredNames = toolContext?.declaredNames;
    let nextToolCallIndex = 0;
    let toolCallsEmitted = 0;
    const emittedCallNames: string[] = [];

    try {
      const resp = await callStreamAssist(
        { fetchImpl: deps.fetchImpl, provider: deps.provider, config: deps.config },
        payload,
        input.signal,
        // 上游响应到达（含非 2xx）才算触达：此后的失败也按 query_count=1 记账。
        () => {
          upstreamDispatched = true;
        },
      );

      if (req.stream) {
        // 流式：首帧 role → 逐事件 delta 帧 → finish → done。
        // 模拟生效时 text 事件先喂状态机：安全 content 即时出帧，块缓冲期间
        // 不放行任何字节（design D3），首个 text/thought 事件仍即发 role 首帧。
        const emitMachineEvent = function* (mEv: StreamMachineEvent): Generator<ExecutorEvent> {
          if (mEv.type === 'content') {
            yield {
              type: 'chunk',
              data: chunkToSse(makeChatChunk(chatId, created, input.model, { content: mEv.text })),
            };
            return;
          }
          if (mEv.type === 'unclosed_block') {
            toolEvents.emit('parse_recovered', 'unclosed_fence');
            yield {
              type: 'chunk',
              data: chunkToSse(makeChatChunk(chatId, created, input.model, { content: mEv.raw })),
            };
            return;
          }
          const validated = validateToolCallPayload(mEv.payload, declaredNames ?? new Set());
          if (!validated.ok) {
            toolEvents.emit('parse_recovered', validated.reason, {
              ...(validated.toolName !== undefined ? { toolNames: [validated.toolName] } : {}),
            });
            yield {
              type: 'chunk',
              data: chunkToSse(makeChatChunk(chatId, created, input.model, { content: mEv.raw })),
            };
            return;
          }
          for (const call of validated.calls) {
            const delta: OpenAiChunkDelta = {
              tool_calls: [
                {
                  index: nextToolCallIndex,
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                },
              ],
            };
            nextToolCallIndex += 1;
            toolCallsEmitted += 1;
            emittedCallNames.push(call.name);
            yield {
              type: 'chunk',
              data: chunkToSse(makeChatChunk(chatId, created, input.model, delta)),
            };
          }
        };

        try {
          for await (const ev of consumeUpstream(resp, parseTrace)) {
            if (input.signal.aborted) break;
            if (ev.kind === 'session') {
              sessionTrace.lastSession = ev.session ?? null;
              continue;
            }
            if (!headerSent) {
              yield { type: 'chunk', data: sseHeader(chatId, created, input.model) };
              headerSent = true;
            }
            if (firstChunkMs === null) firstChunkMs = Math.round(performance.now() - attemptStartMs);
            if (ev.kind === 'thought') {
              // thought 帧不进状态机：思考通道讨论工具 JSON 不构成实际调用（design D3）。
              yield {
                type: 'chunk',
                data: chunkToSse(makeChatChunk(chatId, created, input.model, { reasoning_content: ev.text ?? '' })),
              };
              continue;
            }
            if (machine === null) {
              yield {
                type: 'chunk',
                data: chunkToSse(makeChatChunk(chatId, created, input.model, { content: ev.text ?? '' })),
              };
              continue;
            }
            for (const mEv of machine.push(ev.text ?? '')) {
              yield* emitMachineEvent(mEv);
            }
          }
        } catch (err) {
          // 输出开始后上游断流：错误收尾前尽量把缓冲块文本作为 content flush
          // （design D7），不伪造 tool_calls；随后按既有语义抛出分类。
          if (machine !== null && headerSent) {
            try {
              for (const mEv of machine.flush()) {
                yield* emitMachineEvent(mEv);
              }
            } catch {
              // flush 失败不掩盖原始错误。
            }
          }
          throw err;
        }
        if (!input.signal.aborted) {
          if (machine !== null) {
            for (const mEv of machine.flush()) {
              yield* emitMachineEvent(mEv);
            }
          }
          if (!headerSent) {
            yield { type: 'chunk', data: sseHeader(chatId, created, input.model) };
            headerSent = true;
          }
          // 结束帧：产出过调用时 finish_reason 为 tool_calls（design D4）。
          if (toolCallsEmitted > 0) {
            toolEvents.emit('calls_emitted', 'ok', {
              callCount: toolCallsEmitted,
              toolNames: emittedCallNames,
            });
          }
          yield {
            type: 'chunk',
            data: chunkToSse(
              makeChatChunk(chatId, created, input.model, {}, toolCallsEmitted > 0 ? 'tool_calls' : 'stop'),
            ),
          };
          yield { type: 'chunk', data: doneFrame() };
        } else {
          outcome = { kind: 'cancelled' };
        }
      } else {
        // 非流式：收集全部事件后产出一个整段 chunk + finish chunk（裁决 1）。
        // firstChunkMs 按裁决 6 以首个 text/thought 事件计时，与产出时机无关。
        // 模拟生效时 text 全文喂入同一台状态机，与流式共用解析核心（design D4）。
        let text = '';
        let thought = '';
        const calls: OpenAiChunkDelta['tool_calls'] = [];
        const collectMachineEvent = (mEv: StreamMachineEvent): void => {
          if (mEv.type === 'content') {
            text += mEv.text;
            return;
          }
          if (mEv.type === 'unclosed_block') {
            toolEvents.emit('parse_recovered', 'unclosed_fence');
            text += mEv.raw;
            return;
          }
          const validated = validateToolCallPayload(mEv.payload, declaredNames ?? new Set());
          if (!validated.ok) {
            toolEvents.emit('parse_recovered', validated.reason, {
              ...(validated.toolName !== undefined ? { toolNames: [validated.toolName] } : {}),
            });
            text += mEv.raw;
            return;
          }
          for (const call of validated.calls) {
            calls.push({
              index: nextToolCallIndex,
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            });
            nextToolCallIndex += 1;
            emittedCallNames.push(call.name);
            toolCallsEmitted += 1;
          }
        };
        for await (const ev of consumeUpstream(resp, parseTrace)) {
          if (input.signal.aborted) break;
          if (ev.kind === 'session') {
            sessionTrace.lastSession = ev.session ?? null;
            continue;
          }
          if (firstChunkMs === null) firstChunkMs = Math.round(performance.now() - attemptStartMs);
          if (ev.kind === 'text') {
            if (machine === null) {
              text += ev.text ?? '';
            } else {
              for (const mEv of machine.push(ev.text ?? '')) collectMachineEvent(mEv);
            }
          } else {
            thought += ev.text ?? '';
          }
        }
        if (!input.signal.aborted) {
          if (machine !== null) {
            for (const mEv of machine.flush()) collectMachineEvent(mEv);
          }
          if (calls.length > 0) {
            // design D4：有调用时 message.content 为 null（content 不出帧）、
            // tool_calls 按 index 逐帧、finish_reason 为 tool_calls；thought 保留。
            if (thought.length > 0) {
              yield {
                type: 'chunk',
                data: chunkToSse(makeChatChunk(chatId, created, input.model, { reasoning_content: thought })),
              };
            }
            for (const call of calls) {
              yield {
                type: 'chunk',
                data: chunkToSse(makeChatChunk(chatId, created, input.model, { tool_calls: [call] })),
              };
            }
            toolEvents.emit('calls_emitted', 'ok', {
              callCount: toolCallsEmitted,
              toolNames: emittedCallNames,
            });
            yield {
              type: 'chunk',
              data: chunkToSse(makeChatChunk(chatId, created, input.model, {}, 'tool_calls')),
            };
          } else {
            // 裁决 1：非流式只产出整段 chunk + finish chunk，不带 role 首帧。
            const delta: OpenAiChunkDelta = { content: text };
            if (thought.length > 0) delta.reasoning_content = thought;
            yield {
              type: 'chunk',
              data: chunkToSse(makeChatChunk(chatId, created, input.model, delta)),
            };
            yield {
              type: 'chunk',
              data: chunkToSse(makeChatChunk(chatId, created, input.model, {}, 'stop')),
            };
          }
        } else {
          outcome = { kind: 'cancelled' };
        }
      }
    } catch (err) {
      const error = toAdapterError(err);
      // 外部取消以 upstream_cancelled 呈现（裁决 4）。
      if (error.errorClass === 'upstream_cancelled') {
        outcome = { kind: 'cancelled' };
      } else if (headerSent && error.kind === 'upstream_body') {
        // 输出开始后上游半途断流：Task 4 的读流失败兜底为 upstream_body，
        // 但语义是连接中断——归一为 upstream_unavailable（retryable=true），
        // 供调用方决定整请求重试；原始错误挂 cause 供排查（裁决 5）。
        outcome = {
          kind: 'failed',
          error: new AdapterError({
            kind: 'upstream_unavailable',
            detail: error.detail,
            cause: err,
          }),
        };
      } else {
        outcome = { kind: 'failed', error };
      }
    }

    // 5. 尝试收场：release → 台账/指标 → 生成器事件。
    const totalMs = Math.round(performance.now() - attemptStartMs);

    if (outcome.kind === 'cancelled') {
      await deps.selector.release(lease, 'cancelled');
      emitLedger('cancelled', null, firstChunkMs, totalMs);
      yield { type: 'end' };
      return;
    }

    if (outcome.kind === 'failed') {
      // 重试判定（裁决 2）：仅输出开始前（header 未下发）且未超 maxRetries
      // （额外尝试次数）。重试前 release 旧租约（failed）再重新 select。
      const canRetry =
        !headerSent
        && attemptNo <= deps.config.maxRetries
        && isRetryableFailure(outcome.error);
      if (canRetry) {
        await deps.selector.release(lease, 'failed');
        emitLedger('failed', outcome.error.errorClass, firstChunkMs, totalMs);
        prevLease = lease;
        continue;
      }
      // 失败收场：不重试也不二次 select，error 事件 + end。
      await deps.selector.release(lease, 'failed');
      emitLedger('failed', outcome.error.errorClass, firstChunkMs, totalMs);
      yield { type: 'error', error: outcome.error };
      yield { type: 'end' };
      return;
    }

    await deps.selector.release(lease, 'success');
    emitLedger('success', null, firstChunkMs, totalMs);
    yield { type: 'end' };
    return;
  }
}
