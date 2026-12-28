import type { CanonicalPaygRequest, CanonicalPaygResponse, OfficialApiProvider, PaygStreamChunk, ProviderCallContext, ProviderResultClass } from './provider-types.js';
import { PaygProviderError } from './provider-types.js';
import { buildGenerateContentBody, resolveMappedModel } from './request-translate.js';
import { GeminiStreamTranslator, translateGenerateContentResponse } from './response-translate.js';

/**
 * Gemini Developer API 适配器（add-payg-fallback-guard tasks 2.3/2.5，design 3.1/3.2/8.1）。
 *
 * 端点（design 3.1 表）：
 * - 非流式：POST https://generativelanguage.googleapis.com/v1beta/models/{mappedModel}:generateContent
 * - 流式：  POST https://generativelanguage.googleapis.com/v1beta/models/{mappedModel}:streamGenerateContent?alt=sse
 *
 * 红线（design 3.2/8.1，本类逐条落实）：
 * - 鉴权用请求头 `x-goog-api-key`，MUST NOT 把 key 放 URL query（避免 key 进 URL 与日志）；
 * - 禁用一切内置重试：每次 generate/stream 只做一次 fetch，绝无第二次（单次与可追溯不变量）；
 * - 超时与取消：ctx.signal 与 ctx.timeoutMs 组合（AbortSignal.any），abort → provider_timeout；
 * - 重定向策略 redirect:'error'（design 3.2 二选一的第一项）：任何 3xx 都让 fetch 直接失败
 *   落 provider_error，因此不再做 response.url 主机后缀白名单——重定向根本不会被跟随，
 *   不存在「跟随到非 googleapis 主机」的路径（二选一已定，注释即说明）。
 * - 错误收敛（任务 2.5）：状态码 → 有界 resultClass；message 只含状态码与分类；上游 body
 *   只提取 error.message 字段、经保守净化（AIza/ya29/Bearer/?key= 形态抹除）并截断后作为
 *   detail 携带，绝不透传上游响应体原文，绝不进调用方响应体。
 *
 * SSE 解析（官方实际格式，任务 2.3）：alt=sse 每帧一个 `data: {JSON}` 事件，是完整的
 * GenerateContentResponse；无 [DONE] 哨兵，流以连接关闭结束——「流结束」由本 AsyncIterable
 * 耗尽表达，调用方在分片耗尽后自行收尾（回程补 [DONE] 是编排器的事）。
 *
 * 丢弃字段回调（onDebugDroppedFields）：请求翻译丢弃的字段路径（如多模态 part）经回调交给
 * 调用方记 debug 日志（不记正文）；回调抛错只吞掉（debug 通道故障不拖垮付费调用）。
 */

/** 官方域名缺省值；host 可注入便于测试（fake host + 注入 fetch，绝不触网）。 */
export const GEMINI_DEV_DEFAULT_HOST = 'generativelanguage.googleapis.com';

export interface GeminiDevProviderOptions {
  /** GEMINI_API_KEY 真值（Secret 注入）；只进 x-goog-api-key 头，绝不进 URL、错误与日志。 */
  apiKey: string;
  /** fetch 实现；缺省全局 fetch，测试注入 fake（默认全局 fetch 不被测试触发）。 */
  fetchImpl?: typeof fetch;
  /** API 主机（不带协议与斜杠）；缺省官方域名，测试注入 fake host。 */
  host?: string;
  /** 请求翻译丢弃字段的 debug 回调（调用方记日志）；缺省不接。 */
  onDebugDroppedFields?: (event: { correlationId: string; attemptId: string; droppedFields: readonly string[] }) => void;
}

/** 上游 error.message 净化后的截断上限：够排障，不足以携带大段错误体。 */
const UPSTREAM_DETAIL_MAX_CHARS = 200;

/** 判断错误是否为 AbortSignal 触发（fetch/body 读取被 abort 时 name 均为 AbortError）。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * 上游 HTTP 状态码 → 有界 resultClass（任务 2.5）：
 * 400→invalid_request；401/403→provider_auth_error；429→provider_rate_limited；
 * 408→provider_timeout；5xx→provider_error；其余 4xx→provider_error
 * （402 计费/404 模型不存在等非常见 4xx 属「上游侧异常」，映射 400 会对调用方谎报
 * 请求非法，映射 502 语义更诚实；重放同请求不会自愈的分类不进 invalid_request）。
 */
function classifyHttpResultClass(status: number): ProviderResultClass {
  if (status === 400) return 'invalid_request';
  if (status === 401 || status === 403) return 'provider_auth_error';
  if (status === 429) return 'provider_rate_limited';
  if (status === 408) return 'provider_timeout';
  return 'provider_error';
}

/**
 * 保守净化（与 observability/redact 的纪律一致但本模块自持，不 import redact——redact.ts
 * 的扩充归任务 5.4 另一代理）：抹掉 key/令牌形态再截断，保证 detail 绝不携带凭据。
 * 净化先于截断：完整形态的密钥在全文范围内先被替换，截断只作用于已净化文本。
 */
function sanitizeUpstreamErrorDetail(text: string): string {
  const oneLine = text.replace(/[\r\n]+/g, ' ');
  const scrubbed = oneLine
    .replace(/AIza[0-9A-Za-z_-]{30,}/g, '[REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._-]*/g, '[REDACTED]')
    .replace(/[?&]key=[^&\s"']+/g, '[REDACTED]')
    .replace(/[Bb]earer\s+[A-Za-z0-9._-]+/g, '[REDACTED]');
  return scrubbed.length > UPSTREAM_DETAIL_MAX_CHARS
    ? `${scrubbed.slice(0, UPSTREAM_DETAIL_MAX_CHARS)}…[truncated]`
    : scrubbed;
}

/**
 * 从上游错误 body 提取 error.message 字段并净化（design 8.1：上游错误体只在构造错误时
 * 提取该字段）。非 JSON body、无 error.message、净化后为空 → 一律不携带 detail。
 */
function extractUpstreamErrorDetail(rawBody: string | undefined): string | undefined {
  if (rawBody === undefined || rawBody.length === 0) return undefined;
  let message: unknown;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const error = (parsed as { error?: unknown }).error;
    if (typeof error !== 'object' || error === null || Array.isArray(error)) return undefined;
    message = (error as { message?: unknown }).message;
  } catch {
    return undefined; // 非 JSON 错误体不取任何片段（宁可少留信息不留隐患）。
  }
  if (typeof message !== 'string' || message.length === 0) return undefined;
  const sanitized = sanitizeUpstreamErrorDetail(message);
  return sanitized.length > 0 ? sanitized : undefined;
}

/**
 * SSE 分帧器：跨 write 缓冲到空行，兼容 \r\n，注释/心跳行忽略，多行 data: 按规范拼接。
 * 上游流自然结束时冲刷 decoder 残余；不完整尾段丢弃（不产半帧 JSON）。
 */
class SseFrameParser {
  private readonly decoder = new TextDecoder();
  private buffer = '';

  push(chunk: Uint8Array): string[] {
    this.buffer = (this.buffer + this.decoder.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
    return this.drain();
  }

  finish(): string[] {
    this.buffer += this.decoder.decode();
    const events = this.drain();
    // EOF 兜底：SSE 允许最后一个事件以连接关闭结束（无尾随空行）。余量按单事件提取；
    // 残缺的半行 JSON 会在帧级 JSON.parse 处被丢弃，不会产出半帧。
    if (this.buffer.length > 0) {
      const payload = extractDataPayload(this.buffer);
      this.buffer = '';
      if (payload !== null) events.push(payload);
    }
    return events;
  }

  private drain(): string[] {
    const payloads: string[] = [];
    for (;;) {
      const boundary = this.buffer.indexOf('\n\n');
      if (boundary === -1) break;
      const rawEvent = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const payload = extractDataPayload(rawEvent);
      if (payload !== null) payloads.push(payload);
    }
    return payloads;
  }
}

/** 单个 SSE 事件的 data: 载荷；无 data 行（注释/心跳/空事件）返回 null，多行 data: 按规范拼接。 */
function extractDataPayload(rawEvent: string): string | null {
  const dataLines = rawEvent.split('\n').filter((line) => line.startsWith('data:'));
  if (dataLines.length === 0) return null;
  return dataLines
    .map((line) => (line.startsWith('data: ') ? line.slice('data: '.length) : line.slice('data:'.length)))
    .join('\n');
}

export class GeminiDevProvider implements OfficialApiProvider {
  private readonly apiKey: string;
  private readonly host: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onDebugDroppedFields?: GeminiDevProviderOptions['onDebugDroppedFields'];

  constructor(options: GeminiDevProviderOptions) {
    if (options.apiKey.length === 0) {
      // 装配纪律（tasks 2.7）：无凭据不装配 provider，编排器走 fail-closed 分支而非空跑。
      throw new Error('GeminiDevProvider requires a non-empty apiKey');
    }
    this.apiKey = options.apiKey;
    this.host = options.host ?? GEMINI_DEV_DEFAULT_HOST;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onDebugDroppedFields = options.onDebugDroppedFields;
  }

  async generate(req: CanonicalPaygRequest, ctx: ProviderCallContext): Promise<CanonicalPaygResponse> {
    const mappedModel = resolveMappedModel(req.modelMap, req.modelPattern, req.requestedModel);
    const { body, droppedFields } = buildGenerateContentBody(req);
    this.reportDroppedFields(droppedFields, ctx);
    const url = `https://${this.host}/v1beta/models/${encodeURIComponent(mappedModel)}:generateContent`;
    const response = await this.fetchOnce(url, body, ctx);
    if (!response.ok) {
      throw await this.toProviderError(response);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (isAbortError(error)) {
        throw new PaygProviderError('provider_timeout', 'payg upstream response aborted before completion');
      }
      throw new PaygProviderError('provider_error', 'upstream returned a malformed JSON body', response.status);
    }
    return translateGenerateContentResponse(payload);
  }

  async *stream(req: CanonicalPaygRequest, ctx: ProviderCallContext): AsyncGenerator<PaygStreamChunk> {
    const mappedModel = resolveMappedModel(req.modelMap, req.modelPattern, req.requestedModel);
    const { body, droppedFields } = buildGenerateContentBody(req);
    this.reportDroppedFields(droppedFields, ctx);
    const url = `https://${this.host}/v1beta/models/${encodeURIComponent(mappedModel)}:streamGenerateContent?alt=sse`;
    const response = await this.fetchOnce(url, body, ctx);
    if (!response.ok) {
      throw await this.toProviderError(response);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      // alt=sse 恒回 SSE；2xx 但非 SSE 属上游契约异常，按 provider_error 收敛（不猜内容）。
      await response.body?.cancel().catch(() => undefined);
      throw new PaygProviderError('provider_error', 'upstream stream response is not an event stream', response.status);
    }
    const upstreamBody = response.body;
    if (upstreamBody === null) {
      throw new PaygProviderError('provider_error', 'upstream stream response has no body', response.status);
    }
    const parser = new SseFrameParser();
    const translator = new GeminiStreamTranslator();
    try {
      for await (const chunk of upstreamBody) {
        for (const data of parser.push(chunk as Uint8Array)) {
          yield* this.translateFrameData(data, translator);
        }
      }
      for (const data of parser.finish()) {
        yield* this.translateFrameData(data, translator);
      }
    } catch (error) {
      // 类型化错误（流中错误帧等）原样上抛，不被下面的 mid-flight 兜底重包装。
      if (error instanceof PaygProviderError) throw error;
      if (isAbortError(error)) {
        throw new PaygProviderError('provider_timeout', 'payg upstream stream aborted before completion');
      }
      throw new PaygProviderError('provider_error', 'upstream stream failed mid-flight', response.status);
    } finally {
      // 消费方提前退出（for-await break）时释放上游连接；已自然耗尽时 cancel 是 no-op。
      await upstreamBody.cancel().catch(() => undefined);
    }
  }

  /** 单帧 data 载荷 → 分片；畸形 JSON 帧忽略；上游错误帧（{error:{…}}）收敛为 provider_error。 */
  private *translateFrameData(data: string, translator: GeminiStreamTranslator): Generator<PaygStreamChunk> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return; // 畸形帧忽略，不向调用方透传上游垃圾帧（与 responses-translate 同纪律）。
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const error = (parsed as { error?: unknown }).error;
      if (error !== undefined && error !== null) {
        // 流中错误帧：只认分类，不透传上游错误文本（body 原文绝不经此处外泄）。
        throw new PaygProviderError('provider_error', 'upstream stream reported an error frame');
      }
    }
    yield* translator.translateFrame(parsed);
  }

  /** 恰一次 fetch（红线：无内置重试，失败即终态）。 */
  private async fetchOnce(url: string, body: Record<string, unknown>, ctx: ProviderCallContext): Promise<Response> {
    // 入口已 abort：不发任何网络调用（与 HttpSeatAgent 同款短路守卫）。取消与超时同归
    // provider_timeout（provider 视角：调用未在其信号预算内完成；客户端取消是编排器关切）。
    if (ctx.signal?.aborted) {
      throw new PaygProviderError('provider_timeout', 'payg upstream call aborted before start');
    }
    const timeoutSignal = AbortSignal.timeout(ctx.timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutSignal]) : timeoutSignal;
    try {
      return await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // 鉴权走请求头（design 8.1）；key 绝不进 URL query。
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify(body),
        // 重定向即失败（design 3.2 二选一）：3xx 由 fetch 抛 TypeError 落 provider_error。
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        throw new PaygProviderError('provider_timeout', `payg upstream call did not complete within its signal budget (${ctx.timeoutMs}ms)`);
      }
      // 连接拒绝、DNS 失败、redirect:'error' 抛出等：全部收敛 provider_error，message 不含 URL。
      throw new PaygProviderError('provider_error', 'payg upstream call failed before a response arrived');
    }
  }

  /** 非 2xx 响应 → 类型化错误：分类 + 状态码 message + 净化后的 error.message detail。 */
  private async toProviderError(response: Response): Promise<PaygProviderError> {
    const status = response.status;
    const rawBody = await response.text().catch(() => undefined);
    // body 只在此提取 error.message 字段；读完即弃，绝不存成员、绝不进日志与响应。
    const detail = extractUpstreamErrorDetail(rawBody);
    const resultClass = classifyHttpResultClass(status);
    return new PaygProviderError(resultClass, `gemini dev api error: http ${status} (${resultClass})`, status, detail);
  }

  /** 丢弃字段交调用方记 debug 日志；回调抛错吞掉（debug 通道故障不拖垮付费调用）。 */
  private reportDroppedFields(droppedFields: string[], ctx: ProviderCallContext): void {
    if (droppedFields.length === 0 || this.onDebugDroppedFields === undefined) return;
    try {
      this.onDebugDroppedFields({
        correlationId: ctx.correlationId,
        attemptId: ctx.attemptId,
        droppedFields,
      });
    } catch {
      // 静默：debug 回调故障不影响付费调用主链路。
    }
  }
}
