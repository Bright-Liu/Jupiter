/**
 * assistant-adapter 的 Fastify 应用装配（spec 3.2 / design.md D6 准入复用）。
 *
 * 装配顺序是 spec 铁律（openspec change add-assistant-adapter tasks 3.2），本文件用
 * 分段注释钉住，顺序不得重排：
 *
 *   关联 ID → 鉴权（含 IP）→ 模型授权 → RPM → 并发 → 上游
 *
 * - 关联 ID：全局 onRequest 钩子挂共享包 correlationHook（采纳合法 X-Request-Id，
 *   否则生成 req_<uuid>，并写入 x-request-id / x-oneapi-request-id 双响应头）；
 * - 错误响应：setErrorHandler 挂共享包 errorHandler（AppError → 稳定错误码 +
 *   request_id 的 OpenAI 兼容错误体；Fastify 框架自身错误同样收敛于此）；
 * - 准入链：/v1/chat/completions 的 preHandler 用共享包 createAdmissionHook 组装。
 *   其内部顺序（callerAuth 鉴权含来源 IP → modelAuthGuard 模型授权 → RPM → 并发租约）
 *   由共享包实现保证，adapter 侧不重排、不复刻任何一步；
 * - 租约释放：attachLeaseReleaseHooks 把并发租约的 onResponse/onError/onRequestAbort
 *   幂等释放挂到实例级（对无租约的请求是一次 O(1) 空检查）；
 * - 上游段：路由处理器驱动 executeAssist 生成器到自然结束，产出 OpenAI 兼容的
 *   流式（SSE）或非流式（JSON）响应。
 *
 * 只读端点（spec 3.3，第 6–8 段，全部挂在准入链段之后、不经过准入链）：
 * - /v1/models：GET，复用共享 createCallerAuthHook 鉴权（无凭证 401，与 chat 路由
 *   同码），响应 = caller 授权 patterns ∩ config.modelMap 键集的 OpenAI 兼容模型列表；
 *   不挂 RPM/并发限额（spec 未要求）；
 * - /health/live、/health/ready：共享 registerHealthRoutes，探针 = PG SELECT 1 +
 *   Redis PING，各 1s 超时（超时在共享包内施加）；ready 任一依赖故障 503，live 恒 200；
 *   注册位置在 correlationHook/errorHandler 之后，响应头含关联 ID；
 * - /metrics：deps.metricsRegistry（生产与 executor 尝试指标共用同一注册表）的
 *   prom-client exposition，另加 onResponse 钩子按准入拒绝累加
 *   jupiter_request_rejections_total（登记口径见 observability.ts）；
 * - 逐请求访问日志：deps.log 存在时挂 onResponse 钩子，每请求一行（关联 ID、
 *   caller_id、状态码、被拒时的稳定错误码），让没有台账行的被拒请求也能按
 *   request_id 追溯（字段与取舍见 observability.ts 的 registerRequestLog）。
 *
 * 对外错误码纪律：准入链的 401/403/429/503 错误码由共享包产生（均在 contracts
 * AVAILABLE_ERROR_CODES 内）；上游处理错误（AdapterError）的对外码缺省恒
 * internal_error，唯一受控例外是 model_not_allowed（tasks 4.2：对外码即为
 * 契约码，见 src/errors.ts）；本文件不引入其他任何新对外码。
 *
 * 依赖注入（AdapterAppDeps）：pool/redis/config/identitySelector 由调用方提供；
 * executor 字段透传 executeAssist 依赖中不属于装配职责的部分
 * （fetchImpl/provider/onLedger/metrics），不改变 executeAssist 既有签名；
 * metricsRegistry 缺省时内部新建注册表（/metrics 仍可用，便于测试隔离）；
 * log 缺省时不记访问日志。
 */

import type { OutgoingHttpHeaders } from 'node:http';

import type { Pool } from 'pg';

import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import {
  ConcurrencyLimiter,
  RpmLimiter,
  attachLeaseReleaseHooks,
  correlationHook,
  createAdmissionHook,
  createCallerAuthHook,
  errorHandler,
  matchModelPattern,
  registerHealthRoutes,
  type AdmissionRedis,
  type CredentialHealth,
} from '@jupiter/admission';
import { Registry } from 'prom-client';

import { PgAdmissionStore } from '../admission/pg-store.js';
import type { AdapterConfig } from '../config.js';
import { resolveToolSimulationMode } from '../config.js';
import {
  AdapterError,
  responseStatusFor,
  toErrorBody,
  type AdapterErrorBody,
} from '../errors.js';
import {
  createToolEventEmitter,
  executeAssist,
  type ExecuteDeps,
  type ExecuteInput,
  type ExecutorEvent,
} from '../executor/assist-executor.js';
import { imageFormatBucketOf, imageSizeBucketOf } from '@jupiter/contracts';
import type { IdentitySelector } from '../identity/types.js';
import type { AttemptMetrics } from '../executor/assist-executor.js';
import { parseChatRequest, type ChatRequest } from '../protocol/openai-request.js';
import {
  assembleNonStreamResponse,
  type OpenAiChunk,
  type OpenAiMessageToolCall,
} from '../protocol/openai-response.js';
import {
  DROPPED_PARAMS_HEADER,
  TOOL_CALLING_HEADER,
  registerMetricsEndpoint,
  registerRequestLog,
  type RequestLog,
} from './observability.js';

/** buildAdapterApp 的依赖注入集合。 */
export interface AdapterAppDeps {
  /** control-plane PostgreSQL 连接池（PgAdmissionStore 的只读查询用）。 */
  pool: Pool;
  /** 准入共享 Redis 客户端（须已注册 rpmConsume/concurrencyAcquire/concurrencyRenew 脚本命令）。 */
  redis: AdmissionRedis;
  /** 服务运行配置（modelMap、maxRetries、trustedProxyCidrs 等被装配段与执行段消费）。 */
  config: AdapterConfig;
  /** 身份选择端口（executeAssist 每次尝试 select/release）。 */
  identitySelector: IdentitySelector;
  /**
   * executeAssist 依赖中不属于本文件装配职责的部分，原样透传；
   * selector 与 config 由上面独立字段供给，不在此重复。
   * onToolEvent（工具模拟结构化事件端口）可选：缺省不记事件。
   */
  executor: Pick<ExecuteDeps, 'fetchImpl' | 'provider' | 'onLedger' | 'metrics' | 'onToolEvent'>;
  /**
   * /metrics 暴露的 prom-client 注册表。生产装配把 executor 尝试指标
   * （createAttemptMetrics）与该注册表接同一个实例，使 /metrics 同时含
   * 尝试指标与拒绝计数；缺省时内部新建（测试隔离用）。
   */
  metricsRegistry?: Registry;
  /**
   * /metrics 渲染前的台账 writer 计数同步回调（tasks 2.6，生产接线
   * createLedgerWriterMetrics 的闭包）；缺省不同步（测试隔离用）。
   */
  metricsSync?: () => void;
  /**
   * /health/ready 附加的非密凭据状态快照（add-ge-credential-refresh tasks 2.6）：
   * 生产接线 StaticFallbackCredentialProvider.status；缺省不输出 credential 字段
   * （响应体保持共享包原形状，既有断言不受影响）。
   */
  credentialStatus?: () => CredentialHealth | null;
  /**
   * 逐请求访问日志出口（registerRequestLog）。缺省不记（测试隔离用）；
   * 生产装配注入一行一个 JSON 对象的出口，字段见 observability.ts。
   */
  log?: RequestLog;
}

/** 流式响应头：写首帧时与 correlationHook 已写入的关联 ID 头合并下发。 */
const SSE_HEADERS: OutgoingHttpHeaders = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
};

/** chunkToSse/doneFrame 的序列化形态前缀与结束载荷（openai-response.ts）。 */
const SSE_DATA_PREFIX = 'data: ';
const SSE_DONE_PAYLOAD = '[DONE]';

/**
 * 构造 AdapterError 的对外错误体：缺省对外码 internal_error（受控例外
 * model_not_allowed 输出契约码，见 src/errors.ts），补 request_id 关联。
 */
function adapterErrorBody(error: AdapterError, correlationId: string): AdapterErrorBody {
  const body = toErrorBody(error);
  body.error.request_id = correlationId;
  return body;
}

/** 未劫持路径的 AdapterError 响应：HTTP 状态按 kind 映射，关联 ID 头已由 correlationHook 写入。 */
function respondAdapterError(reply: FastifyReply, correlationId: string, error: AdapterError): void {
  void reply.status(responseStatusFor(error)).send(adapterErrorBody(error, correlationId));
}

/**
 * 图像拒绝逐张计数（add-multimodal-image-input tasks 3.5/design D7）。labels 取
 * 请求侧可得保守值：data URI 头声明的白名单 MIME（白名单外/远程 URL 归 other），
 * 大小桶按 base64 长度估算解码字节；全程不解析也不记录图像内容本身。
 */
function countRejectedImages(
  metrics: AttemptMetrics,
  body: unknown,
): void {
  if (metrics.countImage === undefined) return;
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (item === null || typeof item !== 'object') continue;
      const part = item as Record<string, unknown>;
      if (part['type'] !== 'image_url' && part['type'] !== 'input_image') continue;
      const source =
        typeof part['image_url'] === 'string'
          ? part['image_url']
          : typeof part['image_url'] === 'object' && part['image_url'] !== null
            ? (part['image_url'] as { url?: unknown }).url
            : undefined;
      let format = 'other';
      let decodedEstimate = 0;
      if (typeof source === 'string' && source.startsWith('data:')) {
        const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(source);
        if (match !== null) {
          format = imageFormatBucketOf(match[1]!.toLowerCase());
          decodedEstimate = Math.floor((match[2]!.length * 3) / 4);
        }
      }
      try {
        metrics.countImage({
          format,
          sizeBucket: imageSizeBucketOf(decodedEstimate),
          result: 'rejected',
          reason: 'channel1_unsupported',
        });
      } catch {
        // 指标实现未升级或标签非法：拒绝响应不受影响。
      }
    }
  }
}

/**
 * 非流式响应：完整消费生成器，把执行器的 SSE 帧聚合为单个 chat.completion JSON。
 * 聚合规则对齐裁决 1（整段 chunk + finish chunk，无 role 首帧）：文本取
 * delta.content/reasoning_content，元数据取帧内 id/created/model。
 *
 * 工具调用（add-adapter-tool-simulation design D4）：delta.tool_calls 按 index
 * 合并（arguments 字符串拼接，id/name 以首片段为准），产出过 tool_calls 帧时
 * message.tool_calls 为标准数组、message.content 为 null、finish_reason 为
 * tool_calls（由 assembleNonStreamResponse 按调用存在性判定）。
 */
async function respondNonStream(
  reply: FastifyReply,
  correlationId: string,
  generator: AsyncGenerator<ExecutorEvent>,
): Promise<void> {
  let chatId: string | undefined;
  let created: number | undefined;
  let model: string | undefined;
  let text = '';
  let thought = '';
  const toolCallsByIndex = new Map<number, OpenAiMessageToolCall>();
  let error: AdapterError | undefined;

  for await (const event of generator) {
    if (event.type === 'error') {
      // 记录后继续消费到 end：生成器必须走到自然终止（加固项 b 的路由层纪律）。
      error = event.error;
      continue;
    }
    if (event.type !== 'chunk') continue; // end：生成器自然终止，循环随即结束
    const payload = event.data.startsWith(SSE_DATA_PREFIX)
      ? event.data.slice(SSE_DATA_PREFIX.length).trim()
      : event.data.trim();
    if (payload === SSE_DONE_PAYLOAD) continue;
    let chunk: OpenAiChunk;
    try {
      chunk = JSON.parse(payload) as OpenAiChunk;
    } catch (err) {
      // 帧本应永远由 chunkToSse 序列化；解析失败说明内部序列化被破坏，按 internal
      // 归类后继续消费（不因单个坏帧放弃生成器收尾）。
      error = new AdapterError({ kind: 'internal', detail: 'malformed executor chunk frame', cause: err });
      continue;
    }
    const delta = chunk.choices[0]?.delta;
    if (delta?.role !== undefined) continue; // 首帧 role 不进聚合（防御：非流式路径不产出）
    if (delta?.content !== undefined) text += delta.content;
    if (delta?.reasoning_content !== undefined) thought += delta.reasoning_content;
    if (delta?.tool_calls !== undefined) {
      for (const toolCall of delta.tool_calls) {
        const existing = toolCallsByIndex.get(toolCall.index);
        if (existing === undefined) {
          toolCallsByIndex.set(toolCall.index, {
            id: toolCall.id,
            type: 'function',
            function: { name: toolCall.function.name, arguments: toolCall.function.arguments },
          });
        } else {
          // OpenAI 流式语义：同一 index 的后续片段拼接 arguments；本实现当前
          // 每调用只发一个完整片段，拼接规则保证对分段下发同样正确。
          existing.function.arguments += toolCall.function.arguments;
        }
      }
    }
    chatId ??= chunk.id;
    created ??= chunk.created;
    model ??= chunk.model;
  }

  if (error !== undefined) {
    respondAdapterError(reply, correlationId, error);
    return;
  }
  if (chatId === undefined || created === undefined || model === undefined) {
    // 无帧且无错误：生成器在输出前被取消（客户端断开），连接已不存在。
    // 劫持后显式收尾，不伪造成功响应，也避免 Fastify 以 undefined 返回值告警。
    reply.hijack();
    reply.raw.end();
    return;
  }
  const toolCalls = [...toolCallsByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, toolCall]) => toolCall);
  void reply.send(assembleNonStreamResponse(chatId, created, model, text, thought, toolCalls));
}

/**
 * 流式响应：完整消费生成器，把执行器已序列化的 SSE 帧直写响应流。
 * 劫持是惰性的：第一个 chunk 前失败仍可走 Fastify 的正常错误响应（可设 HTTP 状态）；
 * 一旦首帧写出，后续错误只能以 SSE 数据帧承载（已生成内容保留，spec「输出开始后断流」）。
 */
async function respondStream(
  reply: FastifyReply,
  correlationId: string,
  generator: AsyncGenerator<ExecutorEvent>,
): Promise<void> {
  let headersSent = false;

  for await (const event of generator) {
    if (event.type === 'chunk') {
      if (!headersSent) {
        // 劫持后响应流归本函数管理；写入错误（客户端已断开）只吞掉，
        // 生成器仍消费到自然结束（加固项 b）。
        reply.hijack();
        reply.raw.on('error', () => {});
        // getHeaders 含 correlationHook 写入的 x-request-id / x-oneapi-request-id，
        // 手写状态行时必须一并带上（spec：流式响应结束时携带统一关联响应头）。
        reply.raw.writeHead(200, { ...reply.getHeaders(), ...SSE_HEADERS } as OutgoingHttpHeaders);
        headersSent = true;
      }
      if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(event.data);
      continue;
    }
    if (event.type !== 'error') continue; // end：生成器自然终止，循环随即结束
    if (!headersSent) {
      // 未输出任何帧就失败：走 HTTP 错误响应（缺省对外码 internal_error、受控例外
      // model_not_allowed 输出契约码，状态按 kind 映射）。
      respondAdapterError(reply, correlationId, event.error);
      continue;
    }
    // 输出已开始：错误作为最后一个 SSE 数据帧下发。
    if (!reply.raw.writableEnded && !reply.raw.destroyed) {
      reply.raw.write(`data: ${JSON.stringify(adapterErrorBody(event.error, correlationId))}\n\n`);
    }
  }

  if (headersSent) {
    if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    return;
  }
  // 无帧且无错误：生成器在输出前被取消（客户端断开），连接已不存在，显式收尾。
  reply.hijack();
  reply.raw.end();
}

/** 路由处理器（上游段）：解析请求 → 断开信号接线 → 驱动 executeAssist 到自然结束。 */
async function handleChatCompletions(
  deps: AdapterAppDeps,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const correlationId = request.correlationId;

  // 防御性身份守卫：准入链保证 caller 存在（缺失时并发步已按 internal_error fail closed）；
  // 此处缺失只会是装配被破坏，按既有 internal_error 对外语义失败，不引入新对外码。
  const caller = request.caller;
  if (caller === undefined) {
    respondAdapterError(
      reply,
      correlationId,
      new AdapterError({ kind: 'internal', detail: 'caller identity missing in route handler' })
    );
    return;
  }

  // 上游段第 1 步：请求解析（结构非法 → 既有 invalid_request 路径：AdapterError →
  // 对外码 internal_error 的 OpenAI 兼容错误体，HTTP 状态 400；模型白名单未命中
  // → 受控 model_not_allowed 403，见 src/errors.ts 与 openai-request.ts）。
  // 解析结果只用于本处理器的路由决策（stream/model/工具模式头）；executeAssist 仍接收
  // 原始 body 并自行解析（同一入参与 callerId，两处结论一致）。callerId 供工具模拟灰度判定。
  let req: ChatRequest;
  try {
    req = parseChatRequest(request.body, deps.config, { callerId: caller.callerId });
  } catch (err) {
    const error = err instanceof AdapterError
      ? err
      : new AdapterError({ kind: 'invalid_request', detail: String(err), cause: err });
    // 图像拒绝逐张计数（add-multimodal-image-input tasks 3.5/design D7）：labels 取
    // 请求侧可得保守值——data URI 头 MIME（白名单外归 other）与 base64 估算解码桶；
    // 远程 URL 不抓取，format=other、size_bucket=lt_100k 不可知时按 other/large 兜底
    // 一律 result=rejected、reason=channel1_unsupported。计数失败不影响拒绝响应。
    if (error.outboundCode === 'image_input_unsupported') {
      countRejectedImages(deps.executor.metrics, request.body);
    }
    // 工具协议校验类 400 记 request_rejected 结构化事件（design D7）。
    // model 在工具校验前必已通过校验，从请求体防御性回读；失败场景仅影响日志字段。
    if (error.toolReason !== undefined) {
      const bodyModel = (request.body as { model?: unknown } | null)?.model;
      const toolEvents = createToolEventEmitter({
        correlationId,
        callerId: caller.callerId,
        model: typeof bodyModel === 'string' ? bodyModel : 'unknown',
        sink: deps.executor.onToolEvent,
        nameAllowlist: deps.config.toolSimulation?.nameLogAllowlist ?? [],
      });
      toolEvents.emit('request_rejected', error.toolReason as Parameters<typeof toolEvents.emit>[1]);
    }
    respondAdapterError(reply, correlationId, error);
    return;
  }
  // 丢弃模式：被丢弃的不支持参数写进响应头。流式路径写首帧时会把已设的响应头一并下发，
  // 访问日志也从同一个头读取。调用方据此知道请求被改写过，不静默。
  if (req.droppedParams.length > 0) {
    reply.header(DROPPED_PARAMS_HEADER, req.droppedParams.join(','));
  }
  // 工具调用模式头（design D9）：本请求对 caller 的模拟结论，simulated|disabled。
  // 与丢弃头同机制：流式随首帧 writeHead 的 reply.getHeaders() 一并下发。
  reply.header(TOOL_CALLING_HEADER, req.toolMode === 'simulated' ? 'simulated' : 'disabled');

  // 客户端断开 → 取消上游与生成器。三条互补信号收敛到同一个 AbortController：
  // - reply.raw 'close' 且响应未写完：跨版本可靠的断开信号（与共享包 admissionHook
  //   同款判定；pipeline.ts 实证了请求侧信号在 body 被消费完后不再可靠）；
  // - request.raw 'aborted'：请求流提前终止（正常完成不触发）；
  // - request.raw 'error'：请求流错误（真实 socket 级故障覆盖此路径）。
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const onReplyClosed = (): void => {
    if (!reply.raw.writableEnded) abort();
  };
  reply.raw.on('close', onReplyClosed);
  request.raw.on('aborted', abort);
  request.raw.on('error', abort);

  const input: ExecuteInput = {
    callerId: caller.callerId,
    model: req.model,
    body: request.body,
    correlationId,
    signal: controller.signal,
  };
  const generator = executeAssist(
    { ...deps.executor, selector: deps.identitySelector, config: deps.config },
    input
  );

  // 加固项 b 的路由层纪律：以 for await 把生成器完整驱动到自然结束，不提前
  // break/return 逃逸；finally 摘除请求侧监听器，保证取消/错误路径下 attempt
  // 收尾（selector.release、台账）与并发租约释放（实例级生命周期钩子）都走到。
  try {
    if (req.stream) {
      await respondStream(reply, correlationId, generator);
    } else {
      await respondNonStream(reply, correlationId, generator);
    }
  } finally {
    request.raw.off('aborted', abort);
    request.raw.off('error', abort);
  }
}

/** /v1/models 响应里 model 对象的 owned_by 常量（本服务统一署名）。 */
const MODELS_OWNED_BY = 'jupiter';

/** /v1/models 响应里 model 对象的 created 值来源：进程加载时刻（进程内恒定）。 */
const MODELS_CREATED_UNIX_SECONDS = Math.floor(Date.now() / 1000);

/**
 * /v1/models 路由处理器（只读端点，spec「按已授权模型提供 /v1/models」）：
 * 响应 = caller 授权 patterns ∩ config.modelMap 键集，OpenAI 兼容 model list 形状
 * （{ object: 'list', data: [{ id, object: 'model', created, owned_by }] }）。
 * 交集判定复用共享包 matchModelPattern（精确名或 `foo-*` 前缀 glob，与对话路由
 * 的模型授权同一套语义，绝不自造匹配规则）；键按字典序排序保证响应稳定。
 * created 取装配时刻（进程内恒定）；本服务无每模型元数据源，不虚构更精确的值。
 * 不挂 RPM/并发限额（spec 未要求，准入链只服务对话路由）。
 */
function handleListModels(
  deps: AdapterAppDeps,
  request: FastifyRequest,
  reply: FastifyReply
): void {
  // 防御性身份守卫：preHandler 是共享 createCallerAuthHook，成功路径必有身份；
  // 缺失只会是装配被破坏，按既有 internal_error 对外语义失败，不引入新对外码。
  const caller = request.caller;
  if (caller === undefined) {
    respondAdapterError(
      reply,
      request.correlationId,
      new AdapterError({ kind: 'internal', detail: 'caller identity missing in route handler' })
    );
    return;
  }
  const patterns = request.callerModelPatterns ?? [];
  // 能力声明（design D9）：模拟对该 caller 生效时 simulated，否则 unsupported。
  // simulated 语义是「提示词文本模拟」而非 GE 原生函数调用（README 与探针报告写明）；
  // 探针 no-go 部署不打开开关，字段恒 unsupported。
  const toolCalling = resolveToolSimulationMode(deps.config, caller.callerId);
  const data = Object.keys(deps.config.modelMap)
    .filter((model) => matchModelPattern(model, patterns))
    .sort()
    .map((model) => ({
      id: model,
      object: 'model',
      created: MODELS_CREATED_UNIX_SECONDS,
      owned_by: MODELS_OWNED_BY,
      capabilities: {
        tool_calling: toolCalling,
        // modalities 声明（add-multimodal-image-input tasks 3.3）：视觉白名单内
        // ['text','image']，其余 ['text']；output 恒 ['text']（本 change 只做输入理解）。
        input_modalities: (deps.config.visionModels ?? []).includes(model)
          ? ['text', 'image']
          : ['text'],
        output_modalities: ['text'],
      },
    }));
  void reply.send({ object: 'list', data });
}

/**
 * 组装 assistant-adapter 的 Fastify 应用。
 * 装配顺序见模块头注释；本函数只装配，不启动监听（进程入口属 Task 8）。
 */
export function buildAdapterApp(deps: AdapterAppDeps): FastifyInstance {
  // 入站超时（tasks 4.3）：慢/僵死连接回收，值来自 config（ADAPTER_HTTP_*_TIMEOUT_MS）。
  // Node 语义注记（验证测试按 server 属性断言锁定）：
  // - connectionTimeout = server.timeout：socket 级不活动回收（首字节前的慢连接、
  //   僵死 socket；任一方向有字节流动即刷新）；
  // - requestTimeout = server.requestTimeout：只覆盖「收完整个请求」，不覆盖响应
  //   发送与上游调用——SSE 流式响应不会被它误杀，上游 fetch 超时仍由
  //   GE_UPSTREAM_TIMEOUT_MS 负责（client.ts 独立 AbortSignal）；
  // - keepAliveTimeout：请求间空闲 keep-alive 回收，与连接级预算同值。
  // headersTimeout 在 Fastify v5 不再是首选项：listen 前直接设到底层 Node server，
  // 与连接级预算同值（收完整请求头的时限）。
  const app = Fastify({
    connectionTimeout: deps.config.httpConnectionTimeoutMs,
    requestTimeout: deps.config.httpRequestTimeoutMs,
    keepAliveTimeout: deps.config.httpConnectionTimeoutMs,
    // 请求体硬上限（add-multimodal-image-input tasks 3.3）：缺省 8 MiB，
    // 多图请求在 JSON 解析前不被框架 413；超限 413 request_too_large。
    bodyLimit: deps.config.bodyLimitBytes ?? 8_388_608,
  });
  app.server.headersTimeout = deps.config.httpConnectionTimeoutMs;

  // ── 第 1 段：关联 ID（onRequest 全局钩子，含错误路径的双响应头兜底）──
  app.addHook('onRequest', correlationHook);
  // ── 第 2 段：错误响应（共享包 errorHandler：AppError 稳定错误码 + request_id）──
  app.setErrorHandler(errorHandler);

  // 准入依赖：PG 只读仓库（同一套 seat-router 管理面表）与共享 Redis 限流器。
  const store = new PgAdmissionStore(deps.pool);
  const concurrency = new ConcurrencyLimiter({ redis: deps.redis });
  // 接入方鉴权钩子：对话路由准入链的第 1 步与 /v1/models 的 preHandler 共用
  // 同一实例（同码、同来源 IP 校验），保证两个入口的鉴权语义永不漂移。
  const callerAuth = createCallerAuthHook({
    keys: store,
    callers: store,
    trustedProxyCidrs: deps.config.trustedProxyCidrs,
  });

  // ── 第 3 段：准入链 preHandler（共享包内部顺序：鉴权含 IP → 模型授权 → RPM → 并发，
  //    顺序由 createAdmissionHook 实现保证，adapter 侧不重排）──
  const admission = createAdmissionHook({
    callerAuth,
    rpmLimiter: new RpmLimiter({ redis: deps.redis }),
    concurrency,
  });
  // ── 第 4 段：并发租约生命周期释放（onResponse/onError/onRequestAbort 幂等释放）──
  attachLeaseReleaseHooks(app, concurrency);

  // ── 第 5 段（上游段）：对话路由；preHandler 之后 handler 驱动 executeAssist ──
  app.post('/v1/chat/completions', { preHandler: admission }, (request, reply) =>
    handleChatCompletions(deps, request, reply)
  );

  // ── 第 6 段（只读端点）：/v1/models；鉴权复用第 3 段的 callerAuth，不经准入链 ──
  app.get('/v1/models', { preHandler: callerAuth }, (request, reply) =>
    handleListModels(deps, request, reply)
  );

  // ── 第 7 段（只读端点）：健康检查（匿名）；探针注入真实依赖，1s 超时在共享包内施加。
  //    注册位置在 correlationHook/errorHandler 之后，ready 响应头同样含关联 ID。──
  registerHealthRoutes(app, {
    credentialStatus: deps.credentialStatus,
    checkPostgres: async () => {
      await deps.pool.query('SELECT 1');
    },
    checkRedis: async () => {
      await deps.redis.ping();
    },
  });

  // ── 第 8 段（只读端点）：/metrics（匿名）+ 准入拒绝计数 onResponse 钩子 ──
  // metricsSync（tasks 2.6）：渲染前把台账 writer 计数差值同步进注册表。
  registerMetricsEndpoint(app, deps.metricsRegistry ?? new Registry(), deps.metricsSync);

  // ── 第 9 段：逐请求访问日志（onResponse 钩子，带 caller_id 与关联 ID；健康探针不记）──
  if (deps.log !== undefined) registerRequestLog(app, deps.log);

  return app;
}
